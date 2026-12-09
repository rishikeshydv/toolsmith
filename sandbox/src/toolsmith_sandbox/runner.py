"""Runs one tool call in a confined process and reports what happened."""

import dataclasses
import json
import os
import pathlib
import shutil
import signal
import subprocess
import sys
import tempfile
import threading
import time
from collections.abc import Mapping
from typing import Any

from toolsmith_sandbox import isolation

HARNESS_NAME = '__toolsmith_harness__.py'
MAX_OUTPUT_BYTES = 64 * 1024
MAX_RESULT_BYTES = 1024 * 1024
MAX_TIMEOUT_SECONDS = 30.0

_RESERVED_PREFIX = '__toolsmith'


class InvalidRequestError(Exception):
    """The request itself is wrong (bad path, unknown function, ...)."""


@dataclasses.dataclass(frozen=True)
class RunRequest:
    """One tool call to run.

    Attributes:
        files: The server's source files: relative path to text.
        file: Path of the file holding the function, a key of `files`.
        function: Name of the function to call.
        arguments: Keyword arguments, already validated by the caller.
        timeout_seconds: Wall-clock limit for the whole call.
        memory_bytes: Memory limit (enforced on Linux).
    """

    files: Mapping[str, str]
    file: str
    function: str
    arguments: Mapping[str, Any]
    timeout_seconds: float = 10.0
    memory_bytes: int = 512 * 1024 * 1024


@dataclasses.dataclass(frozen=True)
class RunResult:
    """What a call did.

    Attributes:
        ok: True if the function returned a value.
        result: The returned JSON value (when `ok`).
        error: `type`, `message` and `traceback` (when not `ok`).
        stdout: What the tool printed, capped.
        stderr: What the tool wrote to stderr, capped.
        truncated: True if stdout or stderr was cut.
        duration_ms: Wall-clock time of the call.
        backend: Which isolation ran it.
    """

    ok: bool
    result: Any
    error: dict[str, str] | None
    stdout: str
    stderr: str
    truncated: bool
    duration_ms: int
    backend: str


def _safe_relative(path: str) -> str:
    """Checks a file path stays inside the scratch folder."""
    parts = pathlib.PurePosixPath(path).parts
    # PurePosixPath quietly tidies "./x.py" and "a//b.py", so also require
    # that the path is already in its plain form.
    if (not path or path.startswith('/') or '\\' in path or '\0' in path
            or '/'.join(parts) != path
            or any(p in ('', '.', '..') for p in parts)
            or not path.endswith('.py')
            or parts[0].startswith(_RESERVED_PREFIX)):
        raise InvalidRequestError(f'unsafe or unsupported file path: {path!r}')
    return path


def _drain(stream: Any, limit: int, sink: list[bytes], flag: list[bool]) -> None:
    """Reads a pipe to the end, keeping at most `limit` bytes."""
    kept = 0
    while True:
        chunk = stream.read(8192)
        if not chunk:
            return
        room = limit - kept
        if room > 0:
            sink.append(chunk[:room])
            kept += min(room, len(chunk))
        if len(chunk) > room:
            flag[0] = True  # keep reading so the tool is never blocked


def _decode(chunks: list[bytes]) -> str:
    return b''.join(chunks).decode('utf-8', errors='replace')


def _kill(process: subprocess.Popen[bytes]) -> None:
    try:
        os.killpg(process.pid, signal.SIGKILL)
    except (ProcessLookupError, PermissionError):
        process.kill()


def run(request: RunRequest, backend: isolation.Backend | None = None) -> RunResult:
    """Runs a tool call confined by the operating system.

    The code runs in a fresh process with an empty environment, no network,
    no files except Python's own and a private scratch folder, and CPU, memory
    and time limits. The scratch folder is deleted afterwards.

    Args:
        request: What to run.
        backend: Isolation to use; detected for this machine if omitted.

    Returns:
        What happened, including when the tool raised or timed out.

    Raises:
        InvalidRequestError: The request is malformed (before anything runs).
        isolation.SandboxUnavailableError: This machine cannot confine code.
    """
    chosen = backend or isolation.detect()
    file = _safe_relative(request.file)
    if file not in request.files:
        raise InvalidRequestError(f'{file} is not among the uploaded files')
    for path in request.files:
        _safe_relative(path)
    if not request.function.isidentifier():
        raise InvalidRequestError(f'not a function name: {request.function!r}')
    timeout = min(max(request.timeout_seconds, 0.5), MAX_TIMEOUT_SECONDS)

    workdir = pathlib.Path(tempfile.mkdtemp(prefix='toolsmith-run-')).resolve()
    try:
        os.chmod(workdir, 0o700)
        for path, content in request.files.items():
            target = workdir / path
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_text(content, encoding='utf-8')
        harness_source = pathlib.Path(__file__).with_name('harness.py')
        (workdir / HARNESS_NAME).write_text(
            harness_source.read_text(encoding='utf-8'), encoding='utf-8')
        (workdir / 'request.json').write_text(json.dumps({
            'file': file,
            'function': request.function,
            'arguments': dict(request.arguments),
            'limits': {
                'cpu_seconds': int(timeout) + 1,
                'file_bytes': 10 * 1024 * 1024,
                'memory_bytes': request.memory_bytes,
            },
        }), encoding='utf-8')

        interpreter = os.path.realpath(sys.executable)
        command = chosen.wrap(
            interpreter, os.path.realpath(sys.base_prefix), HARNESS_NAME,
            str(workdir))

        started = time.monotonic()
        process = subprocess.Popen(  # noqa: S603 - argv is built here, not by the caller.
            command.argv,
            cwd=workdir,
            env={},
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            start_new_session=True)
        out: list[bytes] = []
        err: list[bytes] = []
        cut = [False]
        readers = [
            threading.Thread(
                target=_drain,
                args=(process.stdout, MAX_OUTPUT_BYTES, out, cut), daemon=True),
            threading.Thread(
                target=_drain,
                args=(process.stderr, MAX_OUTPUT_BYTES, err, cut), daemon=True),
        ]
        for reader in readers:
            reader.start()
        timed_out = False
        try:
            process.wait(timeout=timeout)
        except subprocess.TimeoutExpired:
            timed_out = True
            _kill(process)
            process.wait()
        # A tool can leave children running; nothing should outlive the call.
        _kill(process)
        for reader in readers:
            reader.join(timeout=2)
        duration_ms = int((time.monotonic() - started) * 1000)

        base = dict(
            stdout=_decode(out), stderr=_decode(err), truncated=cut[0],
            duration_ms=duration_ms, backend=command.backend)
        if timed_out:
            return RunResult(
                ok=False, result=None, error={
                    'type': 'Timeout',
                    'message': f'the tool did not finish within {timeout:g} s',
                    'traceback': ''}, **base)

        result_file = workdir / 'result.json'
        if not result_file.exists() or result_file.stat().st_size > MAX_RESULT_BYTES:
            code = process.returncode
            reason = (f'killed by signal {-code}' if code < 0
                      else f'exited with status {code}')
            return RunResult(
                ok=False, result=None, error={
                    'type': 'NoResult',
                    'message': f'the tool produced no result ({reason})',
                    'traceback': ''}, **base)
        try:
            payload = json.loads(result_file.read_text(encoding='utf-8'))
            if payload['ok']:
                return RunResult(
                    ok=True, result=payload['result'], error=None, **base)
            error = payload['error']
            return RunResult(
                ok=False, result=None, error={
                    'type': str(error['type']),
                    'message': str(error['message']),
                    'traceback': str(error.get('traceback', ''))}, **base)
        except (ValueError, KeyError, TypeError):
            return RunResult(
                ok=False, result=None, error={
                    'type': 'BadResult',
                    'message': 'the tool wrote a result that is not valid',
                    'traceback': ''}, **base)
    finally:
        shutil.rmtree(workdir, ignore_errors=True)
