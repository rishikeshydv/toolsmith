"""Turns Python type hints into JSON Schema without running any code.

Hints are read as syntax trees (`ast` nodes), so importing a file never
executes it. Typing constructs are matched by their last name, so
`typing.List[int]` and `List[int]` read the same; a user-defined class that
happens to be called `List` would be misread, which is an accepted limit.
"""

import ast
import contextlib
import contextvars
import math
import re
from collections.abc import Callable
from collections.abc import Iterator
from typing import Any

_SCALARS: dict[str, dict[str, Any]] = {
    'int': {'type': 'integer'},
    'float': {'type': 'number'},
    'str': {'type': 'string'},
    # Bytes travel as base64 text; the caller encodes, the tool decodes.
    'bytes': {'type': 'string', 'contentEncoding': 'base64'},
    'bytearray': {'type': 'string', 'contentEncoding': 'base64'},
    'bool': {'type': 'boolean'},
    'Any': {},
    'object': {},
    'date': {'type': 'string', 'format': 'date'},
    'datetime': {'type': 'string', 'format': 'date-time'},
    'Path': {'type': 'string'},
    'PurePath': {'type': 'string'},
}
_SEQUENCES = frozenset({
    'list', 'List', 'Sequence', 'MutableSequence', 'Iterable', 'Collection',
    'set', 'Set', 'frozenset', 'FrozenSet', 'AbstractSet', 'MutableSet',
})
_MAPPINGS = frozenset({'dict', 'Dict', 'Mapping', 'MutableMapping'})
_NULL: dict[str, Any] = {'type': 'null'}


# Turns a class name used as a type hint into a JSON Schema, or None if the
# name is not a class that can be read. Set per file while a file is read.
Resolver = Callable[[ast.expr], dict[str, Any] | None]
_RESOLVER: contextvars.ContextVar[Resolver | None] = contextvars.ContextVar(
    'typehints_resolver', default=None)


@contextlib.contextmanager
def use_resolver(resolver: Resolver | None) -> Iterator[None]:
    """Makes class names resolvable while type hints are converted.

    Args:
        resolver: Reads a class name used as a type hint, or None for none.

    Yields:
        Nothing; the previous resolver is restored on exit.
    """
    token = _RESOLVER.set(resolver)
    try:
        yield
    finally:
        _RESOLVER.reset(token)


_MAX_SAFE_INT = 2 ** 53
_SURROGATES = re.compile('[\ud800-\udfff]')


class UnsupportedTypeError(Exception):
    """A type hint that cannot be expressed as JSON Schema."""


def json_safe(value: object) -> bool:  # pylint: disable=too-many-return-statements
    """Tells whether a value survives a trip through JSON unchanged.

    Infinity and NaN have no JSON form, integers beyond 2**53 lose precision
    in most JSON readers, and an unpaired surrogate cannot be stored.

    Args:
        value: A value read from source code.

    Returns:
        True if it can be sent as JSON exactly as written.
    """
    if isinstance(value, bool) or value is None:
        return True
    if isinstance(value, int):
        return abs(value) <= _MAX_SAFE_INT
    if isinstance(value, float):
        return math.isfinite(value)
    if isinstance(value, str):
        return _SURROGATES.search(value) is None
    if isinstance(value, (list, tuple)):
        return all(json_safe(v) for v in value)
    if isinstance(value, dict):
        return all(
            isinstance(k, str) and json_safe(k) and json_safe(v)
            for k, v in value.items())
    return False


def _name_of(node: ast.expr) -> str | None:
    """Returns the last name in `Name` or `a.b.Name`, else None."""
    if isinstance(node, ast.Name):
        return node.id
    if isinstance(node, ast.Attribute):
        return node.attr
    return None


def _subscript_args(node: ast.Subscript) -> list[ast.expr]:
    inner = node.slice
    return list(inner.elts) if isinstance(inner, ast.Tuple) else [inner]


def _union(members: list[ast.expr], _depth: int = 0) -> dict[str, Any]:
    options: list[dict[str, Any]] = []
    for member in members:
        schema = to_json_schema(member, _depth)
        # Flatten nested unions so `A | B | None` is one anyOf.
        options.extend(schema.get('anyOf', [schema]))
    return {'anyOf': options}


def _flatten_bitor(node: ast.BinOp) -> list[ast.expr]:
    members: list[ast.expr] = []
    for side in (node.left, node.right):
        if isinstance(side, ast.BinOp) and isinstance(side.op, ast.BitOr):
            members.extend(_flatten_bitor(side))
        else:
            members.append(side)
    return members


_MAX_HINT_DEPTH = 60


def _literal(node: ast.Subscript) -> dict[str, Any]:
    values: list[Any] = []
    for arg in _subscript_args(node):
        if not isinstance(arg, ast.Constant) or isinstance(
                arg.value, (bytes, complex, type(Ellipsis))):
            raise UnsupportedTypeError('a Literal of this kind of value')
        if not json_safe(arg.value):
            # Not echoed back: the value may be enormous or unprintable.
            raise UnsupportedTypeError(
                'a Literal value that JSON cannot carry exactly (infinity, '
                'a huge integer, or an unpaired surrogate)')
        values.append(arg.value)
    return {'enum': values}


def to_json_schema(  # pylint: disable=too-many-return-statements,too-many-branches
        node: ast.expr, _depth: int = 0) -> dict[str, Any]:
    """Converts one type-hint expression to a JSON Schema fragment.

    A flat dispatch over the hint's shape, so it has many early returns.

    Args:
        node: The annotation as a syntax tree node.
        _depth: Internal nesting counter for recursive calls; leave unset.

    Returns:
        A JSON Schema fragment describing values of that type.

    Raises:
        UnsupportedTypeError: The hint has no JSON Schema equivalent, for
          example a user-defined class or `bytes`.
    """
    if _depth > _MAX_HINT_DEPTH:
        raise UnsupportedTypeError('a type hint nested too deeply')
    if isinstance(node, ast.Constant):
        if node.value is None:
            return dict(_NULL)
        if isinstance(node.value, str):  # A quoted forward reference.
            try:
                return to_json_schema(
                    ast.parse(node.value, mode='eval').body, _depth + 1)
            except SyntaxError as e:
                raise UnsupportedTypeError(repr(node.value)) from e
        raise UnsupportedTypeError(ast.unparse(node))

    if isinstance(node, ast.BinOp) and isinstance(node.op, ast.BitOr):
        return _union(_flatten_bitor(node), _depth + 1)

    name = _name_of(node)
    if isinstance(node, (ast.Name, ast.Attribute)) and name is not None:
        if name in _SCALARS:
            return dict(_SCALARS[name])
        if name in _SEQUENCES:
            return {'type': 'array'}
        if name in _MAPPINGS:
            return {'type': 'object'}
        resolver = _RESOLVER.get()
        if resolver is not None:
            resolved = resolver(node)
            if resolved is not None:
                return resolved
        raise UnsupportedTypeError(ast.unparse(node))

    if isinstance(node, ast.Subscript) and name is None:
        name = _name_of(node.value)
    if isinstance(node, ast.Subscript) and name is not None:
        args = _subscript_args(node)
        if name == 'Optional' and len(args) == 1:
            return _union([args[0], ast.Constant(value=None)], _depth + 1)
        if name == 'Union':
            return _union(args, _depth + 1)
        if name == 'Literal':
            return _literal(node)
        if name == 'Annotated' and args:
            return to_json_schema(args[0], _depth + 1)
        if name in _SEQUENCES and len(args) == 1:
            return {'type': 'array',
                    'items': to_json_schema(args[0], _depth + 1)}
        if name in ('tuple', 'Tuple'):
            if not args:  # tuple[()] is the empty tuple.
                return {'type': 'array', 'maxItems': 0}
            if len(args) == 2 and isinstance(args[1], ast.Constant) and (
                    args[1].value is Ellipsis):
                return {'type': 'array',
                        'items': to_json_schema(args[0], _depth + 1)}
            return {
                'type': 'array',
                'prefixItems': [to_json_schema(a, _depth + 1) for a in args],
                'minItems': len(args),
                'maxItems': len(args),
            }
        if name in _MAPPINGS and len(args) == 2:
            key = _name_of(args[0])
            if key not in ('str', 'Any'):
                raise UnsupportedTypeError(ast.unparse(node))
            return {
                'type': 'object',
                'additionalProperties': to_json_schema(args[1], _depth + 1),
            }
    raise UnsupportedTypeError(ast.unparse(node))


def literal_default(node: ast.expr) -> tuple[bool, Any]:
    """Reads a default value if it is a plain JSON-compatible literal.

    Args:
        node: The default-value expression of a parameter.

    Returns:
        A tuple (found, value). `found` is False for anything that is not a
        simple literal, such as a function call.
    """
    try:
        value = ast.literal_eval(node)
    except (ValueError, TypeError, SyntaxError, RecursionError, MemoryError):
        return False, None
    # A literal like 1e999 reads as infinity, and a 30-digit integer loses
    # precision in JSON. Neither is "a plain literal", so no default is kept.
    if not json_safe(value):
        return False, None
    return True, _as_json(value)


def _as_json(value: Any) -> Any:
    """Turns tuples into lists, so a default holds only plain JSON types."""
    if isinstance(value, (list, tuple)):
        return [_as_json(v) for v in value]
    if isinstance(value, dict):
        return {k: _as_json(v) for k, v in value.items()}
    return value
