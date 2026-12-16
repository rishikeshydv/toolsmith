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
import collections.abc
import dataclasses
import enum
import importlib.util
import inspect
import json
import os
import resource
import sys
import traceback
import types
import typing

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
    """Applies CPU, file-size, core, descriptor and memory limits."""
    _limit('RLIMIT_CPU', limits['cpu_seconds'])
    _limit('RLIMIT_FSIZE', limits['file_bytes'])
    _limit('RLIMIT_CORE', 0)
    _limit('RLIMIT_NOFILE', 64)
    if sys.platform.startswith('linux'):
        # Address-space limits are not enforced on macOS.
        _limit('RLIMIT_AS', limits['memory_bytes'])


def _json_default(obj: object) -> object:
    """Turns values that JSON has no form for into plain JSON values.

    Used for what a tool returns: a model, a dataclass or an enum member.
    Anything else (a set, a date) is still an error, as before.
    """
    dump = getattr(obj, 'model_dump', None)
    if callable(dump) and not isinstance(obj, type):
        try:
            return dump(mode='json')
        except TypeError:
            return dump()
    if dataclasses.is_dataclass(obj) and not isinstance(obj, type):
        return dataclasses.asdict(obj)
    if isinstance(obj, enum.Enum):
        return obj.value
    raise TypeError(
        f'Object of type {type(obj).__name__} is not JSON serializable')


def _write(payload: dict[str, object]) -> None:
    """Writes the outcome to `result.json` in the working folder."""
    text = json.dumps(payload, allow_nan=False, default=_json_default)
    with open(_RESULT, 'w', encoding='utf-8') as f:
        f.write(text)


def _failure(error: BaseException, workdir: str) -> dict[str, object]:
    """Builds the result payload for a tool that raised."""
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


_MAX_COERCE_DEPTH = 32
# The type-hint forms that a JSON array or object is built into.
_SEQUENCE_ORIGINS = (
    list, collections.abc.Sequence, collections.abc.MutableSequence,
    collections.abc.Iterable, collections.abc.Collection)
_MAPPING_ORIGINS = (
    dict, collections.abc.Mapping, collections.abc.MutableMapping)


def _hints(target: object) -> dict[str, object]:
    """Reads a function's or class's type hints, one by one if need be.

    If a single hint cannot be resolved (a name imported only for type
    checking), the others are still read, so they still count.
    """
    try:
        return typing.get_type_hints(target)
    except Exception:  # noqa: BLE001  pylint: disable=broad-exception-caught
        # A hint may name anything, so resolving it can raise anything; fall
        # back to reading the hints one by one below.
        pass
    raw = getattr(target, '__annotations__', None)
    if not isinstance(raw, dict):
        return {}
    scope: dict[str, object] = {}
    module = sys.modules.get(getattr(target, '__module__', '') or '')
    if module is not None:
        scope.update(vars(module))
    if isinstance(target, type):
        scope.update(vars(target))
    found: dict[str, object] = {}
    for name, hint in raw.items():
        try:
            # The tool's own code runs in this process anyway.
            # pylint: disable-next=eval-used
            found[name] = eval(hint, scope) if isinstance(hint, str) else hint  # noqa: S307
        except Exception:  # noqa: BLE001  pylint: disable=broad-exception-caught
            continue  # Leave this one hint out.
    return found


def _structured(hint: object) -> bool:
    """Returns True if the hint is a class or a parameterized generic."""
    return isinstance(hint, type) or typing.get_origin(hint) is not None


def _coerce(hint: object, value: object, depth: int = 0) -> object:
    """Builds the object a type hint asks for from a JSON value.

    A parameter typed with a model, dataclass, NamedTuple, TypedDict or Enum
    arrives as plain JSON; the function expects the real thing. Values with
    no structured hint are returned as they are.
    """
    if depth > _MAX_COERCE_DEPTH or hint is None or value is None:
        return value
    if hint is typing.Any or hint is object:
        return value
    origin = typing.get_origin(hint)
    args = typing.get_args(hint)
    if origin is typing.Annotated:
        return _coerce(args[0], value, depth + 1)
    if origin is typing.Union or origin is types.UnionType:
        # `is not type(None)` is the idiom for "not the None member".
        members = [
            a for a in args
            if a is not type(None)  # pylint: disable=unidiomatic-typecheck
        ]
        if isinstance(value, (dict, list)):
            members.sort(key=lambda a: not _structured(a))
        else:
            # A plain value that names an enum member becomes the member.
            members.sort(key=lambda a: not (
                isinstance(a, type) and issubclass(a, enum.Enum)))
        for member in members:
            try:
                return _coerce(member, value, depth + 1)
            except Exception:  # noqa: BLE001  pylint: disable=broad-exception-caught
                continue  # Try the next member of the union.
        return value
    if origin in _SEQUENCE_ORIGINS and isinstance(value, list):
        # A JSON array becomes a list, which is every one of these.
        return [_coerce(args[0], v, depth + 1) for v in value] if args else (
            list(value))
    if origin in (set, frozenset, collections.abc.Set,
                  collections.abc.MutableSet) and isinstance(value, list):
        items = [_coerce(args[0], v, depth + 1) for v in value] if args else (
            list(value))
        return frozenset(items) if origin is frozenset else set(items)
    if origin is tuple and isinstance(value, list):
        if args and len(args) == 2 and args[1] is Ellipsis:
            return tuple(_coerce(args[0], v, depth + 1) for v in value)
        if args:
            pairs = zip(args, value, strict=False)
            return tuple(_coerce(a, v, depth + 1) for a, v in pairs)
        return tuple(value)
    if origin in _MAPPING_ORIGINS and isinstance(value, dict) and (
            len(args) == 2):
        return {k: _coerce(args[1], v, depth + 1) for k, v in value.items()}
    if not isinstance(hint, type):
        return value
    return _coerce_class(hint, value, depth)


def _coerce_class(hint: type, value: object, depth: int) -> object:
    """Builds an instance of a model, enum, TypedDict or dataclass hint."""
    if not typing.is_typeddict(hint):
        try:
            if isinstance(value, hint):
                return value
        except TypeError:
            return value  # Not a class that can be checked this way.
    validate = getattr(hint, 'model_validate', None)
    if callable(validate):
        return validate(value)
    parse = getattr(hint, 'parse_obj', None)
    if callable(parse):
        return parse(value)
    if issubclass(hint, enum.Enum):
        return hint(value)
    if typing.is_typeddict(hint):
        if not isinstance(value, dict):
            raise TypeError(f'expected an object for {hint.__name__}')
        fields = _hints(hint)
        return {
            k: _coerce(fields.get(k), v, depth + 1) for k, v in value.items()}
    is_tuple = issubclass(hint, tuple) and hasattr(hint, '_fields')
    if dataclasses.is_dataclass(hint) or is_tuple:
        fields = _hints(hint)
        if isinstance(value, list) and is_tuple:
            return hint(*value)
        if not isinstance(value, dict):
            raise TypeError(f'expected an object for {hint.__name__}')
        return hint(**{
            k: _coerce(fields.get(k), v, depth + 1)
            for k, v in value.items()})
    return value


def _call(function: object, arguments: dict[str, object]) -> object:
    """Calls the function, passing positional-only parameters by position."""
    if not callable(function):
        raise TypeError(f'not a callable: {function!r}')
    hints = _hints(function)
    arguments = {
        name: _coerce(hints.get(name), value)
        for name, value in arguments.items()}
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


async def _await(awaitable: collections.abc.Awaitable[object]) -> object:
    """Awaits a value so `asyncio.run` can drive it."""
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
    # Isolation boundary: the tool may raise anything (even SystemExit), and
    # every outcome must still be written to `result.json`.
    except BaseException as e:  # noqa: BLE001  pylint: disable=broad-exception-caught
        _write(_failure(e, workdir))
    return 0


if __name__ == '__main__':
    sys.exit(main())
