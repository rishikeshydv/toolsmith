"""Runs the analysis in a separate process with CPU and memory limits.

Parsing source code that someone else wrote costs time and memory set by that
person: ten megabytes of tiny statements build trees of several gigabytes. So
the analysis does not run in the service's own process. Each request starts a
child process that sets its own CPU-time and memory limits (the kernel ends it
if it goes over), and the parent stops waiting after a deadline and ends the
child. The service therefore stays alive and answers other requests whatever
a single upload contains, and a request the app has given up on does not keep
burning CPU.
"""

import dataclasses
import multiprocessing
import resource
import subprocess
import threading
import time
from collections.abc import Sequence
from typing import Any

from toolsmith_importer import analyzer

# CPU seconds one analysis may use; the kernel ends the child past this. About
# ten times what the largest real upload (200 big library files) needs.
CPU_SECONDS = 15
# Memory the child may use: the address-space limit where the system enforces
# it (Linux), and a check of the child's resident memory every half second
# where it does not (macOS).
MEMORY_BYTES = 3 * 1024 ** 3
# Wall-clock seconds the parent waits for the child.
WAIT_SECONDS = 20.0
# Analyses that may run at once, and how long a request waits for a place.
MAX_CONCURRENT = 3
SLOT_WAIT_SECONDS = 30.0

_slots = threading.BoundedSemaphore(MAX_CONCURRENT)


class TooHeavyError(Exception):
    """The analysis used too much time or memory and was stopped."""


class BusyError(Exception):
    """Every place is taken and none became free in time."""


@dataclasses.dataclass(frozen=True)
class Outcome:
    """What the child sent back.

    Attributes:
        kind: 'ok', 'source_error' or 'failed'.
        payload: The analysis (as plain data) or the issues.
    """

    kind: str
    payload: Any


def _child(
        connection: Any,
        files: list[tuple[str, str]],
        requirements: list[str],
        cpu_seconds: int,
        memory_bytes: int,
) -> None:
    try:
        resource.setrlimit(resource.RLIMIT_CPU, (cpu_seconds, cpu_seconds))
        try:
            resource.setrlimit(
                resource.RLIMIT_AS, (memory_bytes, memory_bytes))
        except (ValueError, OSError):
            pass  # Not supported here; the CPU limit and deadline remain.
        sources = [analyzer.SourceFile(p, c) for p, c in files]
        result = analyzer.analyze(sources, requirements)
        connection.send(Outcome('ok', {
            'definitions': result.definitions,
            'skipped': [(s.item, s.reason) for s in result.skipped],
            'warnings': result.warnings,
            'runnable': result.runnable,
            'runtime_bound': [
                dataclasses.asdict(b) for b in result.runtime_bound],
            'candidates': [
                dataclasses.asdict(c) for c in result.candidates],
        }))
    except analyzer.SourceError as e:
        connection.send(Outcome('source_error', {
            'message': str(e),
            'issues': [(i.file, i.line, i.column, i.message)
                       for i in e.issues],
        }))
    except MemoryError:
        connection.send(Outcome('failed', 'memory'))
    except Exception:  # pylint: disable=broad-exception-caught
        connection.send(Outcome('failed', 'error'))
    finally:
        connection.close()


def _resident_bytes(pid: int | None) -> int:
    """Returns the resident memory of a process, or 0 if it cannot be read."""
    if pid is None:
        return 0
    try:
        result = subprocess.run(
            ['ps', '-o', 'rss=', '-p', str(pid)],
            capture_output=True, text=True, timeout=2, check=False)
        return int(result.stdout.strip() or 0) * 1024
    except (OSError, ValueError, subprocess.SubprocessError):
        return 0


def run(
        files: Sequence[analyzer.SourceFile],
        requirements: Sequence[str] = (),
) -> Outcome:
    """Analyses the files in a child process.

    Args:
        files: The files to analyse together.
        requirements: The server's pinned requirements.

    Returns:
        What the child produced.

    Raises:
        BusyError: No place became free in time.
        TooHeavyError: The child was stopped for using too much time or
          memory, or died.
    """
    # Released in the finally below; a timed acquire cannot use `with`.
    if not _slots.acquire(  # pylint: disable=consider-using-with
            timeout=SLOT_WAIT_SECONDS):
        raise BusyError(
            f'no analysis place became free within {SLOT_WAIT_SECONDS}s')
    try:
        context = multiprocessing.get_context('spawn')
        parent, child = context.Pipe(duplex=False)
        process = context.Process(
            target=_child,
            args=(child, [(f.path, f.content) for f in files],
                  list(requirements),
                  CPU_SECONDS, MEMORY_BYTES),
            daemon=True)
        process.start()
        child.close()
        deadline = time.monotonic() + WAIT_SECONDS
        next_memory_check = time.monotonic() + 0.5
        try:
            while time.monotonic() < deadline:
                if time.monotonic() >= next_memory_check:
                    next_memory_check = time.monotonic() + 0.5
                    if _resident_bytes(process.pid) > MEMORY_BYTES:
                        raise TooHeavyError(
                            f'the analysis used more than {MEMORY_BYTES} '
                            'bytes of memory')
                if parent.poll(0.1):
                    try:
                        outcome: Outcome = parent.recv()
                    except (EOFError, OSError) as e:
                        raise TooHeavyError(
                            'the analysis ended without a result') from e
                    if outcome.kind == 'failed' and outcome.payload == 'memory':
                        raise TooHeavyError(
                            'the analysis ran out of memory')
                    return outcome
                if not process.is_alive():
                    if parent.poll(0):
                        continue
                    raise TooHeavyError(
                        'the analysis process ended without a result')
            raise TooHeavyError(
                f'the analysis did not finish within {WAIT_SECONDS}s')
        finally:
            if process.is_alive():
                process.kill()
            process.join(timeout=5)
            parent.close()
    finally:
        _slots.release()
