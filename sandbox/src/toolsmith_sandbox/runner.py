"""Runs one tool call in a confined process and reports what happened."""

import dataclasses
import json
import os
import pathlib
import shutil
import signal
import stat
import subprocess
import sys
import tempfile
import threading
import time
from collections.abc import Mapping
from typing import IO
from typing import Any

from toolsmith_sandbox import deps as dependencies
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
        requirements: Exact pins (`name==1.2.3`) of packages the tool may
          import; they are installed outside the sandbox and mounted
          read-only.
    """

    files: Mapping[str, str]
    file: str
    function: str
    arguments: Mapping[str, Any]
    timeout_seconds: float = 10.0
    memory_bytes: int = 512 * 1024 * 1024
    requirements: tuple[str, ...] = ()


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


@dataclasses.dataclass(frozen=True)
class _Execution:
    """What the confined process did, before its result file is read."""

    timed_out: bool
    returncode: int
    stdout: str
    stderr: str
    truncated: bool
    duration_ms: int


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
        raise InvalidRequestError(
            f'unsafe or unsupported file path: {path!r}')
    return path


def _read_result(path: pathlib.Path) -> str | None:
    """Reads the result file the tool left, or None if there is no usable one.

    The tool controls this folder, so the file is treated as hostile: it is
    opened without following links (a tool could make it point at any file
    on the machine, which this process, outside the sandbox, could read) and
    must be a plain file of reasonable size (not a pipe or device).

    Args:
        path: Where the harness writes its result.

    Returns:
        The file's text, or None.
    """
    flags = os.O_RDONLY | os.O_NOFOLLOW | getattr(os, 'O_NONBLOCK', 0)
    try:
        fd = os.open(path, flags)
    except OSError:
        return None
    try:
        # Look at what it is before wrapping it: a folder (or a pipe) left in
        # place of the file must be a refusal, never an error in this worker.
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_size > MAX_RESULT_BYTES:
            os.close(fd)
            return None
        handle = os.fdopen(fd, 'rb')
    except OSError:
        os.close(fd)
        return None
    with handle:
        return handle.read(MAX_RESULT_BYTES).decode('utf-8', errors='replace')


def _remove_tree(path: pathlib.Path) -> None:
    """Deletes the scratch folder even if the tool made parts unremovable."""
    # A tool may have removed its own permission on a folder (chmod 000), which
    # stops deletion. Unlock real folders top-down, never following links.
    pending = [str(path)]
    while pending:
        folder = pending.pop()
        try:
            os.chmod(folder, 0o700)
            with os.scandir(folder) as entries:
                pending.extend(
                    e.path for e in entries
                    if e.is_dir(follow_symlinks=False))
        except OSError:
            continue
    shutil.rmtree(path, ignore_errors=True)


def _drain(
        stream: IO[bytes],
        limit: int,
        sink: list[bytes],
        truncated: threading.Event,
) -> None:
    """Reads a pipe to the end, keeping at most `limit` bytes.

    Args:
        stream: The pipe to read.
        limit: How many bytes to keep.
        sink: Receives the kept chunks.
        truncated: Set when bytes beyond `limit` were dropped.
    """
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
            truncated.set()  # keep reading so the tool is never blocked


def _decode(chunks: list[bytes]) -> str:
    """Joins captured chunks into text, replacing invalid bytes."""
    return b''.join(chunks).decode('utf-8', errors='replace')


def _kill(process: subprocess.Popen[bytes]) -> None:
    """Kills the tool's whole process group, or just the process."""
    try:
        os.killpg(process.pid, signal.SIGKILL)
    except (ProcessLookupError, PermissionError):
        process.kill()


def _stage(
        workdir: pathlib.Path,
        request: RunRequest,
        file: str,
        timeout: float,
        deps_folder: pathlib.Path | None,
) -> None:
    """Writes the tool's files, the harness and the request into `workdir`."""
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
        'deps_path': str(deps_folder) if deps_folder else None,
        'arguments': dict(request.arguments),
        'limits': {
            'cpu_seconds': int(timeout) + 1,
            'file_bytes': 10 * 1024 * 1024,
            'memory_bytes': request.memory_bytes,
        },
    }), encoding='utf-8')


def _execute(
        command: isolation.Command,
        workdir: pathlib.Path,
        timeout: float,
) -> _Execution:
    """Starts the confined process, waits for it and captures its output.

    Whatever happens, the process group is killed and the process reaped
    before this returns, and the output pipes are closed.

    Args:
        command: The confined command; its descriptors are closed here.
        workdir: The scratch folder, used as the working directory.
        timeout: Wall-clock limit in seconds.

    Returns:
        What the process did.
    """
    started = time.monotonic()
    # argv is built here from fixed pieces, never from caller input.
    try:
        # Killed and reaped in the `finally` below, which a `with` cannot do
        # for a whole process group.
        # pylint: disable-next=consider-using-with
        process = subprocess.Popen(
            command.argv,
            cwd=workdir,
            env={},
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            pass_fds=command.pass_fds,
            start_new_session=True)
    finally:
        for fd in command.pass_fds:
            os.close(fd)
    out: list[bytes] = []
    err: list[bytes] = []
    truncated = threading.Event()
    readers = [
        (threading.Thread(
            target=_drain,
            args=(stream, MAX_OUTPUT_BYTES, sink, truncated),
            daemon=True), stream)
        for stream, sink in ((process.stdout, out), (process.stderr, err))
        if stream is not None
    ]
    timed_out = False
    try:
        for reader, _ in readers:
            reader.start()
        try:
            process.wait(timeout=timeout)
        except subprocess.TimeoutExpired:
            timed_out = True
            _kill(process)
            process.wait()
    finally:
        # A tool can leave children running; nothing should outlive the call.
        # This also covers an interruption while waiting: the process is
        # killed and reaped, never left running or as a zombie.
        _kill(process)
        process.wait()
        for reader, stream in readers:
            reader.join(timeout=2)
            if not reader.is_alive():
                stream.close()  # A reader still blocked owns its pipe.
    return _Execution(
        timed_out=timed_out,
        returncode=process.returncode,
        stdout=_decode(out),
        stderr=_decode(err),
        truncated=truncated.is_set(),
        duration_ms=int((time.monotonic() - started) * 1000))


def _result(
        execution: _Execution,
        backend: str,
        ok: bool,
        result: Any = None,
        error: dict[str, str] | None = None,
) -> RunResult:
    """Combines what the process did with the outcome that was decided."""
    return RunResult(
        ok=ok, result=result, error=error, stdout=execution.stdout,
        stderr=execution.stderr, truncated=execution.truncated,
        duration_ms=execution.duration_ms, backend=backend)


def _failure(
        execution: _Execution,
        backend: str,
        kind: str,
        message: str,
        trace: str = '',
) -> RunResult:
    """Builds a failed `RunResult` with the given error."""
    return _result(
        execution, backend, False,
        error={'type': kind, 'message': message, 'traceback': trace})


def _interpret(
        execution: _Execution,
        workdir: pathlib.Path,
        backend: str,
        timeout: float,
) -> RunResult:
    """Turns the finished process and its result file into a `RunResult`."""
    if execution.timed_out:
        return _failure(
            execution, backend, 'Timeout',
            f'the tool did not finish within {timeout:g} s')

    text = _read_result(workdir / 'result.json')
    if text is None:
        code = execution.returncode
        reason = (f'killed by signal {-code}' if code < 0
                  else f'exited with status {code}')
        return _failure(
            execution, backend, 'NoResult',
            f'the tool produced no result ({reason})')
    try:
        payload = json.loads(text)
        if payload['ok']:
            return _result(execution, backend, True, result=payload['result'])
        error = payload['error']
        return _failure(
            execution, backend, str(error['type']), str(error['message']),
            str(error.get('traceback', '')))
    except (ValueError, KeyError, TypeError):
        return _failure(
            execution, backend, 'BadResult',
            'the tool wrote a result that is not valid')


def run(
        request: RunRequest,
        backend: isolation.Backend | None = None,
) -> RunResult:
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
    chosen = isolation.detect() if backend is None else backend
    file = _safe_relative(request.file)
    if file not in request.files:
        raise InvalidRequestError(f'{file} is not among the uploaded files')
    for path in request.files:
        _safe_relative(path)
    if not request.function.isidentifier():
        raise InvalidRequestError(
            f'not a function name: {request.function!r}')
    timeout = min(max(request.timeout_seconds, 0.5), MAX_TIMEOUT_SECONDS)
    try:
        deps_folder = dependencies.ensure(request.requirements)
    except dependencies.DependencyError as e:
        raise InvalidRequestError(str(e)) from e

    workdir = pathlib.Path(tempfile.mkdtemp(prefix='toolsmith-run-')).resolve()
    try:
        _stage(workdir, request, file, timeout, deps_folder)
        command = chosen.wrap(
            os.path.realpath(sys.executable),
            os.path.realpath(sys.base_prefix), HARNESS_NAME,
            str(workdir), str(deps_folder) if deps_folder else None)
        execution = _execute(command, workdir, timeout)
        return _interpret(execution, workdir, command.backend, timeout)
    finally:
        _remove_tree(workdir)
