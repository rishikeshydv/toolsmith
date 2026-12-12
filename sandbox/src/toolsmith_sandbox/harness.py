"""Runs one tool call. This file executes INSIDE the sandbox.

It uses only the standard library, because the sandbox gives the process
nothing else. It is copied into the private scratch folder and started as
`python -I -S -B harness.py`. It reads `request.json`, calls the function,
and writes `result.json`. Anything the tool prints goes to stdout/stderr,
which the caller captures separately.

Nothing here is a security boundary: the tool shares this process and could
change what is written to `result.json`. The boundary is the operating-system
sandbox around the whole process.
"""

import asyncio
import importlib.util
import inspect
import json
import os
import resource
import sys
import traceback

_REQUEST = 'request.json'
_RESULT = 'result.json'
_MAX_TRACEBACK = 4000


def _limit(name: str, value: int) -> None:
    """Lowers a resource limit, both soft and hard, so it cannot be raised."""
    kind = getattr(resource, name, None)
    if kind is None:
        return
    try:
        resource.setrlimit(kind, (value, value))
    except (ValueError, OSError):
        # Some systems refuse a particular limit; the outer wall-clock
        # timeout and the sandbox still apply.
        pass


def _apply_limits(limits: dict[str, int]) -> None:
    _limit('RLIMIT_CPU', limits['cpu_seconds'])
    _limit('RLIMIT_FSIZE', limits['file_bytes'])
    _limit('RLIMIT_CORE', 0)
    _limit('RLIMIT_NOFILE', 64)
    if sys.platform.startswith('linux'):
        # Address-space limits are not enforced on macOS.
        _limit('RLIMIT_AS', limits['memory_bytes'])


def _write(payload: dict[str, object]) -> None:
    text = json.dumps(payload, allow_nan=False)
    with open(_RESULT, 'w', encoding='utf-8') as f:
        f.write(text)


def _failure(error: BaseException, workdir: str) -> dict[str, object]:
    trace = ''.join(traceback.format_exception(error))
    trace = trace.replace(workdir, '<tool>')
    return {
        'ok': False,
        'error': {
            'type': type(error).__name__,
            'message': str(error)[:2000],
            'traceback': trace[-_MAX_TRACEBACK:],
        },
    }


def _call(function: object, arguments: dict[str, object]) -> object:
    """Calls the function, passing positional-only parameters by position."""
    assert callable(function)
    signature = inspect.signature(function)
    positional: list[object] = []
    keywords: dict[str, object] = {}
    for name, parameter in signature.parameters.items():
        if name not in arguments:
            continue
        if parameter.kind is inspect.Parameter.POSITIONAL_ONLY:
            positional.append(arguments[name])
        else:
            keywords[name] = arguments[name]
    value = function(*positional, **keywords)
    if inspect.isawaitable(value):
        value = asyncio.run(_await(value))
    return value


async def _await(awaitable: object) -> object:
    assert inspect.isawaitable(awaitable)
    return await awaitable


def main() -> int:
    """Loads the tool, calls it, and writes the outcome.

    Returns:
        The process exit code: 0 whenever a result was written, even if the
        tool raised (that is reported in the result, not as a crash).
    """
    workdir = os.getcwd()
    with open(_REQUEST, encoding='utf-8') as f:
        request = json.load(f)
    _apply_limits(request['limits'])

    sys.path.insert(0, workdir)
    if request.get('deps_path'):
        # Pinned packages, mounted read-only; the tool's own files win.
        sys.path.insert(1, request['deps_path'])
    try:
        name = request['file'][:-3].replace('/', '.')
        spec = importlib.util.spec_from_file_location(
            name, os.path.join(workdir, request['file']))
        if spec is None or spec.loader is None:
            raise ImportError(f"cannot load {request['file']}")
        module = importlib.util.module_from_spec(spec)
        sys.modules[name] = module
        spec.loader.exec_module(module)
        function = getattr(module, request['function'])
        value = _call(function, request['arguments'])
        try:
            _write({'ok': True, 'result': value})
        except (TypeError, ValueError) as e:
            raise TypeError(
                'the function returned a value that cannot be sent as JSON '
                f'({e})') from e
    except BaseException as e:  # noqa: BLE001 - the tool may raise anything.
        _write(_failure(e, workdir))
    return 0


if __name__ == '__main__':
    sys.exit(main())
