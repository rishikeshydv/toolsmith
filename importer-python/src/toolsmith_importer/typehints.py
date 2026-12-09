"""Turns Python type hints into JSON Schema without running any code.

Hints are read as syntax trees (`ast` nodes), so importing a file never
executes it. Typing constructs are matched by their last name, so
`typing.List[int]` and `List[int]` read the same; a user-defined class that
happens to be called `List` would be misread, which is an accepted limit.
"""

import ast
import json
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


class UnsupportedTypeError(Exception):
    """A type hint that cannot be expressed as JSON Schema."""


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


def _union(members: list[ast.expr]) -> dict[str, Any]:
    options: list[dict[str, Any]] = []
    for member in members:
        schema = to_json_schema(member)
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


def _literal(node: ast.Subscript) -> dict[str, Any]:
    values: list[Any] = []
    for arg in _subscript_args(node):
        if not isinstance(arg, ast.Constant) or isinstance(
                arg.value, (bytes, complex, type(Ellipsis))):
            raise UnsupportedTypeError(ast.unparse(node))
        values.append(arg.value)
    return {'enum': values}


def to_json_schema(node: ast.expr) -> dict[str, Any]:
    """Converts one type-hint expression to a JSON Schema fragment.

    Args:
        node: The annotation as a syntax tree node.

    Returns:
        A JSON Schema fragment describing values of that type.

    Raises:
        UnsupportedTypeError: The hint has no JSON Schema equivalent, for
          example a user-defined class or `bytes`.
    """
    if isinstance(node, ast.Constant):
        if node.value is None:
            return dict(_NULL)
        if isinstance(node.value, str):  # A quoted forward reference.
            try:
                return to_json_schema(
                    ast.parse(node.value, mode='eval').body)
            except SyntaxError as e:
                raise UnsupportedTypeError(repr(node.value)) from e
        raise UnsupportedTypeError(ast.unparse(node))

    if isinstance(node, ast.BinOp) and isinstance(node.op, ast.BitOr):
        return _union(_flatten_bitor(node))

    name = _name_of(node)
    if isinstance(node, (ast.Name, ast.Attribute)) and name is not None:
        if name in _SCALARS:
            return dict(_SCALARS[name])
        if name in _SEQUENCES:
            return {'type': 'array'}
        if name in _MAPPINGS:
            return {'type': 'object'}
        raise UnsupportedTypeError(ast.unparse(node))

    if isinstance(node, ast.Subscript) and name is None:
        name = _name_of(node.value)
    if isinstance(node, ast.Subscript) and name is not None:
        args = _subscript_args(node)
        if name == 'Optional' and len(args) == 1:
            return _union([args[0], ast.Constant(value=None)])
        if name == 'Union':
            return _union(args)
        if name == 'Literal':
            return _literal(node)
        if name == 'Annotated' and args:
            return to_json_schema(args[0])
        if name in _SEQUENCES and len(args) == 1:
            return {'type': 'array', 'items': to_json_schema(args[0])}
        if name in ('tuple', 'Tuple'):
            if len(args) == 2 and isinstance(args[1], ast.Constant) and (
                    args[1].value is Ellipsis):
                return {'type': 'array', 'items': to_json_schema(args[0])}
            return {
                'type': 'array',
                'prefixItems': [to_json_schema(a) for a in args],
                'minItems': len(args),
                'maxItems': len(args),
            }
        if name in _MAPPINGS and len(args) == 2:
            key = _name_of(args[0])
            if key not in ('str', 'Any'):
                raise UnsupportedTypeError(ast.unparse(node))
            return {
                'type': 'object',
                'additionalProperties': to_json_schema(args[1]),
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
        # allow_nan=False: a literal like 1e999 reads as infinity, which JSON
        # cannot carry, so it is treated as "not a plain literal".
        json.dumps(value, allow_nan=False)
    except (ValueError, TypeError, SyntaxError, RecursionError):
        return False, None
    return True, value
