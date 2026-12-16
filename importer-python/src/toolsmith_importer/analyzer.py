"""Finds the public, typed functions in Python files and describes them.

Files are parsed with `ast` and never executed. A function becomes a tool
when it is a public top-level function and every parameter has a type hint
that maps to JSON Schema. Everything else is listed as skipped, with a reason.
"""

import ast
import dataclasses
import functools
import json
import os
import re
from collections.abc import Sequence
from typing import Any
from typing import TypeAlias

from toolsmith_importer import classes
from toolsmith_importer import docstrings
from toolsmith_importer import packages
from toolsmith_importer import typehints

_TOOL_NAME = re.compile(r'^[A-Za-z][A-Za-z0-9_-]{0,63}$')
_MAX_DESCRIPTION = 1024
_FunctionNode: TypeAlias = ast.FunctionDef | ast.AsyncFunctionDef


@dataclasses.dataclass(frozen=True)
class SourceFile:
    """One uploaded Python file.

    Attributes:
        path: Relative path using `/`, for example `utils/text.py`.
        content: The file's text.
    """

    path: str
    content: str


@dataclasses.dataclass(frozen=True)
class Skipped:
    """Something found in the source that did not become a tool.

    Attributes:
        item: What was skipped, as `file::function`.
        reason: Why, in plain words.
    """

    item: str
    reason: str


@dataclasses.dataclass(frozen=True)
class RuntimeBound:
    """A function that cannot run in the sandbox, and why.

    Attributes:
        item: The function, as `file::function`.
        reasons: Why it cannot run here, in plain words.
        input_schema: What its inputs are (the injected ones left out), so
          the service that does run it can be described.
        description: The function's description.
    """

    item: str
    reasons: list[str]
    input_schema: dict[str, Any]
    description: str


@dataclasses.dataclass(frozen=True)
class Candidate:
    """A skipped function a model may be asked to suggest as a tool.

    Only two skip reasons produce one: a private name, and a parameter that
    has no usable type hint. Everything the code itself can know (the tool
    name, the file and function it calls, parameter names, defaults and
    required flags) is already in `draft`; a model fills in only a
    description, parameter descriptions and the types in `unknown`.

    Attributes:
        item: The function, as `file::function` (as in the skipped list).
        kind: `private` or `unmapped`.
        draft: A tool definition built from the signature. Parameters named
          in `unknown` have an empty schema until a type is chosen.
        unknown: Names of parameters whose type could not be read.
        source: The function's source text.
        imports: The file's top-level import statements.
    """

    item: str
    kind: str
    draft: dict[str, Any]
    unknown: list[str]
    source: str
    imports: str


# The most functions one analysis may describe (any kind, nested or not).
MAX_FUNCTIONS = 25_000
# The most bytes of schemas one analysis may answer with (tools and the
# runtime-bound list together). Past it, the rest are skipped with a reason.
MAX_ANSWER_BYTES = 8 * 1024 * 1024


@dataclasses.dataclass(frozen=True)
class SourceIssue:
    """A place where a file could not be read.

    Attributes:
        file: Path of the file.
        line: 1-based line, or 0 if unknown.
        column: 1-based column, or 0 if unknown.
        message: What is wrong.
    """

    file: str
    line: int
    column: int
    message: str


@dataclasses.dataclass(frozen=True)
class Analysis:
    """The outcome of reading a set of files.

    Attributes:
        definitions: Tool definitions, in the same shape the app stores.
        skipped: Every function that did not become a tool, with a reason.
        warnings: Things worth knowing that did not stop a tool.
        candidates: Skipped functions a model may suggest as tools.
        runtime_bound: Functions that need their own runtime to run.
        runnable: The tools that can run in the sandbox, as
          `file::function`: every definition, so each one states its verdict.
    """

    definitions: list[dict[str, Any]]
    skipped: list[Skipped]
    warnings: list[str]
    candidates: list[Candidate] = dataclasses.field(default_factory=list)
    runtime_bound: list[RuntimeBound] = dataclasses.field(
        default_factory=list)
    runnable: list[str] = dataclasses.field(default_factory=list)


class SourceError(Exception):
    """One or more files could not be parsed.

    Attributes:
        issues: Where each file failed.
    """

    def __init__(self, issues: Sequence[SourceIssue]) -> None:
        """Creates the error.

        Args:
            issues: Where each file failed. Should not be empty.
        """
        self.issues = list(issues)
        super().__init__(
            '; '.join(
                f'{issue.file}:{issue.line}:{issue.column}: {issue.message}'
                for issue in issues))


def _parse(file: SourceFile) -> ast.Module | SourceIssue:
    """Parses one file, or describes why it cannot be parsed."""
    try:
        # Python accepts a leading byte-order mark; the parser wants it removed.
        return ast.parse(
            file.content.removeprefix('﻿'), filename=file.path)
    except SyntaxError as e:
        return SourceIssue(
            file.path, e.lineno or 0, e.offset or 0, e.msg or 'syntax error')
    except (ValueError, RecursionError, MemoryError) as e:
        # Null bytes, or nesting too deep for the parser to handle.
        return SourceIssue(file.path, 0, 0, f'cannot be parsed: {e}')


def _string_list(node: ast.expr | None) -> list[str] | None:
    """Returns the strings of a list or tuple literal, else None."""
    if isinstance(node, (ast.List, ast.Tuple)) and all(
            isinstance(elt, ast.Constant) and isinstance(elt.value, str)
            for elt in node.elts):
        return [
            elt.value for elt in node.elts
            if isinstance(elt, ast.Constant) and isinstance(elt.value, str)]
    return None


def _is_all(node: ast.expr) -> bool:
    """Tells whether an expression is the bare name `__all__`."""
    return isinstance(node, ast.Name) and node.id == '__all__'


def _exported_names(tree: ast.Module) -> set[str] | None:
    """Returns the names in a static `__all__`, or None if there is none.

    Follows what Python does: the last assignment wins, and `+=`, `.extend`
    and `.append` add to it. If any change cannot be read statically, the
    answer is None (the underscore rule applies instead).

    Args:
        tree: The parsed module.

    Returns:
        The exported names, or None when there is no readable `__all__`.
    """
    names: list[str] | None = None
    for node in tree.body:
        if isinstance(node, ast.Assign) and any(
                _is_all(t) for t in node.targets):
            names = _string_list(node.value)
        elif isinstance(node, ast.AnnAssign) and _is_all(node.target):
            names = _string_list(node.value)
        elif isinstance(node, ast.AugAssign) and _is_all(node.target):
            added = _string_list(node.value)
            if names is None or added is None:
                names = None
            else:
                names.extend(added)  # In place: copying is quadratic.
        elif (isinstance(node, ast.Expr)
              and isinstance(node.value, ast.Call)
              and isinstance(node.value.func, ast.Attribute)
              and _is_all(node.value.func.value)
              and names is not None):
            method = node.value.func.attr
            args = node.value.args
            if method == 'extend' and len(args) == 1:
                added = _string_list(args[0])
                if added is None:
                    names = None
                else:
                    names.extend(added)
            elif (method == 'append' and len(args) == 1
                  and isinstance(args[0], ast.Constant)
                  and isinstance(args[0].value, str)):
                names.append(args[0].value)
            else:
                names = None
    return None if names is None else set(names)


_BLOCKS = (
    ast.If, ast.With, ast.AsyncWith, ast.For, ast.AsyncFor, ast.While,
    ast.Try, ast.TryStar, ast.Match)

_WHY_SKIPPED = {
    'class': ('methods are not imported; only top-level functions become '
              'tools'),
    'function': ('defined inside another function; only top-level functions '
                 'become tools'),
    'block': ('defined inside an if, try, with, loop or match block; only '
              'plain top-level functions are imported'),
}


def _child_blocks(node: ast.stmt) -> list[list[ast.stmt]]:
    """Returns every list of statements nested directly inside a block."""
    blocks: list[list[ast.stmt]] = []
    for field in ('body', 'orelse', 'finalbody'):
        value = getattr(node, field, None)
        if isinstance(value, list):
            blocks.append(value)
    for handler in getattr(node, 'handlers', []):
        blocks.append(handler.body)
    for case in getattr(node, 'cases', []):
        blocks.append(case.body)
    return blocks


def _unscanned_functions(
        statements: Sequence[ast.stmt],
        path: str,
        prefix: str = '',
        context: str = 'module',
) -> list[Skipped]:
    """Lists every function that is not a plain top-level function.

    Each one is reported with the reason it was not considered, so nothing is
    dropped silently: methods (including those of nested classes), functions
    nested in other functions, and functions inside conditional blocks.

    Args:
        statements: The statements of the current scope.
        path: File path, used in the item label.
        prefix: Qualified name of the enclosing class or function.
        context: One of 'module', 'class', 'function' or 'block'.

    Returns:
        The skipped items for this scope and everything inside it.
    """
    out: list[Skipped] = []
    for node in statements:
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
            name = prefix + node.name
            if context != 'module':
                out.append(Skipped(f'{path}::{name}', _WHY_SKIPPED[context]))
            out.extend(_unscanned_functions(
                node.body, path, f'{name}.', 'function'))
        elif isinstance(node, ast.ClassDef):
            out.extend(_unscanned_functions(
                node.body, path, f'{prefix}{node.name}.', 'class'))
        elif isinstance(node, _BLOCKS):
            # A block at module level makes its functions "conditional".
            inner = 'block' if context in ('module', 'block') else context
            for block in _child_blocks(node):
                out.extend(_unscanned_functions(block, path, prefix, inner))
    return out


_UNSTORABLE = re.compile('[\x00\ud800-\udfff]')


def _find_unstorable(value: object) -> bool:
    """Tells whether a JSON-like value holds a NUL or an unpaired surrogate.

    Both are legal in Python strings and JSON text, but a database cannot
    store them, so they have to be refused with a place to fix. It walks
    with its own stack, so deep nesting cannot exhaust Python's call stack.
    """
    stack: list[object] = [value]
    while stack:
        item = stack.pop()
        if isinstance(item, str):
            if _UNSTORABLE.search(item) is not None:
                return True
        elif isinstance(item, dict):
            for key, member in item.items():
                stack.append(key)
                stack.append(member)
        elif isinstance(item, list):
            stack.extend(item)
    return False


# JavaScript's trim() removes U+FEFF and Python's strip() does not, so a
# description made only of it would pass here and be rejected by the app.
_TRIM_CHARS = ' \t\n\r\x0b\x0c\x1c\x1d\x1e\x1f\x85\ufeff\u200b'


def _describe(
        func: _FunctionNode, path: str, warnings: list[str]) -> str:
    """Returns a function's tool description, noting problems in `warnings`."""
    parsed = docstrings.parse(ast.get_docstring(func, clean=True))
    description = parsed.description.strip().strip(_TRIM_CHARS).strip()
    label = f'{path}::{func.name}'
    if not description:
        warnings.append(
            f'{label}: no docstring, so the tool description is generic')
        return f'Calls {func.name}.'
    if len(description) > _MAX_DESCRIPTION:
        warnings.append(f'{label}: description was cut to 1024 characters')
        return description[:_MAX_DESCRIPTION]
    return description


# Types of parameters that the running agent supplies, never the caller. More
# can be named in IMPORTER_INJECTED_TYPES (comma separated).
_INJECTED_DEFAULT = frozenset({'ToolContext'})


@functools.lru_cache(maxsize=8)
def _injected_types_for(extra: str) -> frozenset[str]:
    """Returns the built-in injected types plus a comma separated list."""
    names = {name.strip() for name in extra.split(',') if name.strip()}
    return _INJECTED_DEFAULT | names


def _injected_types() -> frozenset[str]:
    """Returns the injected type names, reading the environment on each call."""
    return _injected_types_for(os.environ.get('IMPORTER_INJECTED_TYPES', ''))


@functools.lru_cache(maxsize=8)
def _available_for(listed: str) -> frozenset[str]:
    """Returns the lower-cased names in a comma separated list."""
    return frozenset(
        name.strip().lower() for name in listed.split(',') if name.strip())


def _available_packages(requirements: Sequence[str]) -> frozenset[str]:
    """The libraries a tool can import: the server's pins and the env list.

    IMPORTER_AVAILABLE_PACKAGES (comma separated import names) adds libraries
    for every server, for example ones the sandbox image ships.
    """
    return packages.import_names(requirements) | _available_for(
        os.environ.get('IMPORTER_AVAILABLE_PACKAGES', ''))


def _annotation_names(  # pylint: disable=too-many-return-statements  # One early return per annotation shape.
        node: ast.expr, depth: int = 0) -> list[str]:
    """Names a simple annotation is made of (through `|`, Optional, Union)."""
    if depth > 6:
        return []
    if isinstance(node, ast.Constant) and isinstance(node.value, str):
        try:
            return _annotation_names(
                ast.parse(node.value, mode='eval').body, depth + 1)
        except (SyntaxError, ValueError, RecursionError, MemoryError):
            # Same failures as `_parse`: a NUL byte (a ValueError before
            # Python 3.12) or nesting too deep for the parser.
            return []
    if isinstance(node, ast.Name):
        return [node.id]
    if isinstance(node, ast.Attribute):
        return [node.attr]
    if isinstance(node, ast.BinOp) and isinstance(node.op, ast.BitOr):
        return (_annotation_names(node.left, depth + 1)
                + _annotation_names(node.right, depth + 1))
    if isinstance(node, ast.Subscript):
        wrapper = node.value.id if isinstance(node.value, ast.Name) else (
            node.value.attr if isinstance(node.value, ast.Attribute) else '')
        if wrapper in ('Optional', 'Union', 'Annotated'):
            items = (node.slice.elts if isinstance(node.slice, ast.Tuple)
                     else [node.slice])
            if wrapper == 'Annotated':
                items = items[:1]
            names: list[str] = []
            for item in items:
                names.extend(_annotation_names(item, depth + 1))
            return names
    return []


def _injected_type(
        annotation: ast.expr | None,
        table: classes.SymbolTable | None = None,
        path: str = '',
) -> str | None:
    """Returns the injected type an annotation names, even under an alias."""
    if annotation is None:
        return None
    injected = _injected_types()
    for name in _annotation_names(annotation):
        if table is not None:
            original = table.original_name(path, name)
        else:
            original = name
        if original in injected:
            return original
    return None


def _injected_params(
        func: _FunctionNode,
        table: classes.SymbolTable | None = None,
        path: str = '',
) -> list[tuple[str, str, bool]]:
    """Lists (parameter, type, has a default) of the injected parameters."""
    args = func.args
    positional = [*args.posonlyargs, *args.args]
    with_default = {p.arg for p in positional[len(positional)
                                              - len(args.defaults):]}
    with_default |= {
        p.arg for p, d in zip(args.kwonlyargs, args.kw_defaults, strict=True)
        if d is not None}
    found: list[tuple[str, str, bool]] = []
    for param in [*positional, *args.kwonlyargs]:
        type_name = _injected_type(param.annotation, table, path)
        if type_name is not None:
            found.append((param.arg, type_name, param.arg in with_default))
    return found


def _runtime_reasons(
        table: classes.SymbolTable, path: str, func: _FunctionNode,
        available: frozenset[str]) -> list[str]:
    """Why a function certainly cannot run in the sandbox (may be none)."""
    reasons = [
        f"takes the injected context '{name}: {type_name}', which only the "
        'running agent can supply'
        for name, type_name, has_default in _injected_params(
            func, table, path)
        if not has_default]
    for module, where in table.missing_local_imports(path):
        inside = f" (in '{where}')" if where else ''
        reasons.append(
            f"imports '{module}'{inside}, which is not in the upload")
    for module, where in table.beyond_top_imports(path):
        inside = f" (in '{where}')" if where else ''
        reasons.append(
            f"imports '{module}'{inside}: attempted relative import beyond "
            'top-level package')
    for module, where in table.own_package_imports(path):
        inside = f" (in '{where}')" if where else ''
        reasons.append(
            f"imports '{module}'{inside}, a module of your own project that "
            'is not in the upload')
    reasons.extend(
        f"imports '{module}', which the upload keeps in '{file}', but the "
        'sandbox finds modules only at the top of the upload; import the '
        'folder that holds it'
        for module, file in table.misplaced_imports(path))
    reasons.extend(
        f"imports '{library}', an agent framework the sandbox cannot provide"
        for library in sorted(table.third_party_imports(path))
        if packages.is_agent_framework(library)
        and not packages.is_available(library, available))
    return reasons


def _pin_warnings(
        table: classes.SymbolTable, path: str, func: _FunctionNode,
        available: frozenset[str]) -> list[str]:
    """Warnings about imports that may stop a saved tool from running."""
    name = f'{path}::{func.name}'
    libraries = sorted(
        library for library in table.third_party_imports(path)
        if not packages.is_available(library, available))
    warnings: list[str] = []
    if libraries:
        listed = ', '.join(f"'{library}'" for library in libraries)
        warnings.append(
            f"{name}: imports {listed}, which must be pinned in the "
            "server's requirements to run")
    lazy = [(library, 'under try/if')
            for library, _ in table.guarded_libraries(path)]
    lazy.extend(_hidden_imports(table, path, func))
    reported: set[tuple[str, str]] = set()
    for library, how in lazy:
        if ((library, how) in reported or library in libraries
                or packages.is_available(library, available)):
            continue
        reported.add((library, how))
        if library:
            warnings.append(
                f"{name}: may fail at run time: imports '{library}' {how}, "
                'which the analysis cannot follow')
        else:
            warnings.append(
                f'{name}: may fail at run time: imports a module chosen at '
                f'run time {how}')
    return warnings


def _hidden_imports(  # pylint: disable=too-many-branches  # One branch per import spelling.
        table: classes.SymbolTable, path: str,
        func: _FunctionNode) -> list[tuple[str, str]]:
    """Imports a function makes that a look at the file's top cannot see.

    Args:
        table: The uploaded classes and imports.
        path: The file the function is in.
        func: The function.

    Returns:
        Pairs of library and how it is imported (`inside the function`,
        `with __import__`, `with importlib`). The library is empty when the
        module name is computed.
    """
    found: list[tuple[str, str]] = []
    roots: list[tuple[str, str | None]]
    for node in ast.walk(func):
        if isinstance(node, ast.Import):
            roots = [(a.name, None) for a in node.names]
            how = 'inside the function'
        elif isinstance(node, ast.ImportFrom) and node.level == 0:
            roots = [(node.module or '', a.name) for a in node.names]
            how = 'inside the function'
        elif isinstance(node, ast.Call):
            callee = node.func
            if isinstance(callee, ast.Name) and callee.id == '__import__':
                how = 'with __import__'
            elif isinstance(callee, ast.Name) and callee.id == 'import_module':
                how = 'with importlib'
            elif (isinstance(callee, ast.Attribute)
                  and callee.attr == 'import_module'):
                how = 'with importlib'
            else:
                continue
            first = node.args[0] if node.args else None
            if isinstance(first, ast.Constant) and isinstance(
                    first.value, str):
                roots = [(first.value, None)]
            else:
                found.append(('', how))
                continue
        else:
            continue
        for module, name in roots:
            library = table.library_root(path, module, name)
            if library is not None:
                found.append((library, how))
    return found


def _needs_runtime(reasons: list[str]) -> str:
    """Words the skip reason for a function that needs its own runtime."""
    return (
        f"needs a runtime: {'; '.join(reasons)}. Use it through the "
        "service that runs it, for example by importing that service's MCP "
        'server')


def _param_schema(
        param: ast.arg, unknown: list[str] | None) -> dict[str, Any]:
    """Reads the JSON Schema of one parameter's type hint.

    Args:
        param: The parameter.
        unknown: When given, a parameter without a usable type hint does not
          raise: its name is appended here and its schema is left empty.

    Returns:
        The schema, empty when the hint is missing or unusable and `unknown`
        was given.

    Raises:
        ValueError: The hint is missing or unusable and `unknown` is None.
    """
    if param.annotation is None:
        if unknown is None:
            raise ValueError(f"parameter '{param.arg}' has no type hint")
        unknown.append(param.arg)
        return {}
    try:
        return typehints.to_json_schema(param.annotation)
    except typehints.UnsupportedTypeError as e:
        if unknown is None:
            raise ValueError(
                f"parameter '{param.arg}' has an unsupported type "
                f'({e})') from e
    except RecursionError as e:
        if unknown is None:
            raise ValueError(
                f"parameter '{param.arg}' has a type hint nested "
                'too deeply to read') from e
    unknown.append(param.arg)
    return {}


def _build_definition(  # pylint: disable=too-many-locals,too-many-branches  # Linear walk over one signature; a split would only move the locals.
        func: _FunctionNode,
        path: str,
        warnings: list[str],
        unknown: list[str] | None = None,
        table: classes.SymbolTable | None = None,
) -> dict[str, Any]:
    """Builds one tool definition, or raises ValueError with the reason.

    Args:
        func: The function.
        path: The file it is in.
        warnings: Receives things worth knowing.
        unknown: When given, a parameter without a usable type hint does not
          raise: its name is appended here and its schema is left empty.
        table: The uploaded classes, used to see through import aliases.

    Returns:
        The tool definition, in the shape the app stores.

    Raises:
        ValueError: The function cannot be described; the message says why.
    """
    args = func.args
    if args.vararg or args.kwarg:
        raise ValueError(
            'uses *args or **kwargs, which cannot be described as named '
            'inputs')

    positional = [*args.posonlyargs, *args.args]
    # Defaults line up with the end of the positional parameters.
    defaults: dict[str, ast.expr] = {}
    # strict=False: there are usually fewer defaults than parameters.
    for param, default_node in zip(
            reversed(positional), reversed(args.defaults), strict=False):
        defaults[param.arg] = default_node
    for param, kw_default in zip(
            args.kwonlyargs, args.kw_defaults, strict=True):
        if kw_default is not None:
            defaults[param.arg] = kw_default

    notes = docstrings.parse(ast.get_docstring(func, clean=True)).params
    properties: dict[str, Any] = {}
    required: list[str] = []
    for param in [*positional, *args.kwonlyargs]:
        if _injected_type(param.annotation, table, path) is not None:
            continue
        schema = _param_schema(param, unknown)
        default = defaults.get(param.arg)
        if default is None:
            required.append(param.arg)
        else:
            found, value = typehints.literal_default(default)
            if found and value is None:
                # `x: int = None` really means "int or nothing".
                if not any(option.get('type') == 'null'
                           for option in schema.get('anyOf', [schema])):
                    schema = {'anyOf': [schema, {'type': 'null'}]}
            if found:
                schema = {**schema, 'default': value}
            else:
                warnings.append(
                    f'{func.name}: the default of {param.arg} is not a plain '
                    'JSON literal, so no default was recorded')
        if param.arg in notes and notes[param.arg]:
            schema = {**schema, 'description': notes[param.arg]}
        properties[param.arg] = schema

    if func.decorator_list:
        warnings.append(
            f'{path}::{func.name}: has decorators; the real signature may '
            'differ from the one read here')

    input_schema: dict[str, Any] = {
        'type': 'object', 'properties': properties}
    if required:
        input_schema['required'] = required
    return {
        'name': func.name,
        'description': _describe(func, path, warnings),
        'inputSchema': input_schema,
        'executionType': 'python',
        'authRef': None,
        'source': {'kind': 'python', 'file': path, 'function': func.name},
    }


# A model is asked about at most this many characters of one function.
_MAX_CANDIDATE_SOURCE = 20_000
_MAX_CANDIDATE_IMPORTS = 4_000
_MAX_CANDIDATES = 500


def _import_lines(file: SourceFile, tree: ast.Module) -> str:
    """Returns the file's top-level import statements, capped in length."""
    lines: list[str] = []
    for node in tree.body:
        if isinstance(node, (ast.Import, ast.ImportFrom)):
            text = ast.get_source_segment(file.content, node)
            if text:
                lines.append(text)
    return '\n'.join(lines)[:_MAX_CANDIDATE_IMPORTS]


def _make_candidate(  # pylint: disable=too-many-arguments,too-many-positional-arguments  # Private helper called from one place; `tree` kept for callers.
        file: SourceFile,
        tree: ast.Module,
        node: _FunctionNode,
        kind: str,
        name: str,
        imports: str,
        table: classes.SymbolTable | None = None,
) -> Candidate | None:
    """Describes one rescuable function, or returns None if it is not one.

    Args:
        file: The file the function is in.
        tree: The file's parsed module (unused here, kept for symmetry).
        node: The function.
        kind: `private` or `unmapped`.
        name: The tool name to give it.
        imports: The file's import lines, worked out once per file.
        table: The uploaded classes, used to see through import aliases.

    Returns:
        The candidate, or None when the function cannot be described or its
        source is missing, too long or cannot be stored.
    """
    del tree  # Unused; kept so callers pass the same arguments as before.
    unknown: list[str] = []
    try:
        draft = _build_definition(
            node, file.path, [], unknown, table)
    except ValueError:
        return None
    source = ast.get_source_segment(file.content, node)
    if not source or len(source) > _MAX_CANDIDATE_SOURCE:
        return None
    draft['name'] = name
    if _find_unstorable([draft, source, imports]):
        return None
    return Candidate(
        f'{file.path}::{node.name}', kind, draft, unknown, source, imports)


def _count_functions(tree: ast.Module) -> int:
    """Counts the functions of every kind in a module, nested or not.

    Only statement lists are walked (a function can appear nowhere else), which
    is far cheaper than visiting every expression node.
    """
    total = 0
    pending: list[list[ast.stmt]] = [tree.body]
    while pending:
        for node in pending.pop():
            if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
                total += 1
                pending.append(node.body)
            elif isinstance(node, ast.ClassDef):
                pending.append(node.body)
            elif isinstance(node, _BLOCKS):
                pending.extend(_child_blocks(node))
    return total


def _pick_candidates(
        pending: Sequence[tuple[SourceFile, ast.Module, _FunctionNode, str]],
        taken: set[str],
        table: classes.SymbolTable,
        available: frozenset[str],
) -> list[Candidate]:
    """Chooses the skipped functions a model may be asked to suggest.

    Decided last, when every real tool name is known. Names are the
    function's own, without leading underscores, and never repeat.

    Args:
        pending: Skipped functions as (file, tree, node, kind).
        taken: Tool names already in use. Extended with each name chosen.
        table: The uploaded classes.
        available: The libraries a tool can import.

    Returns:
        At most `_MAX_CANDIDATES` candidates.
    """
    candidates: list[Candidate] = []
    imports_of: dict[str, str] = {}
    for file, tree, node, kind in pending:
        name = node.name.lstrip('_') if kind == 'private' else node.name
        if (len(candidates) >= _MAX_CANDIDATES or name in taken
                or not _TOOL_NAME.match(name)
                or _runtime_reasons(table, file.path, node, available)):
            continue
        if file.path not in imports_of:
            imports_of[file.path] = _import_lines(file, tree)
        with typehints.use_resolver(table.resolver_for(file.path)):
            candidate = _make_candidate(
                file, tree, node, kind, name, imports_of[file.path], table)
        if candidate is not None:
            candidates.append(candidate)
            taken.add(name)
    return candidates


def analyze(  # pylint: disable=too-many-locals,too-many-branches,too-many-statements  # One pass whose per-file ordering is load-bearing; split deliberately not done.
        files: Sequence[SourceFile],
        requirements: Sequence[str] = ()) -> Analysis:
    """Reads Python files and describes the functions that can be tools.

    The files are read together and all-or-nothing: if any file has a syntax
    error, no result is returned.

    Args:
        files: The files to read. Paths must be unique.
        requirements: The server's pinned requirements (`numpy==1.26.0`).
          Libraries they provide, and those in IMPORTER_AVAILABLE_PACKAGES,
          are available to the tools; any other library a tool imports is
          saved with a warning.

    Returns:
        The tool definitions, skipped functions and warnings.

    Raises:
        SourceError: One or more files could not be parsed; carries the
          file, line and column of every failure.
    """
    trees: list[tuple[SourceFile, ast.Module]] = []
    issues: list[SourceIssue] = []
    for file in files:
        parsed = _parse(file)
        if isinstance(parsed, SourceIssue):
            issues.append(parsed)
        else:
            trees.append((file, parsed))
    if issues:
        raise SourceError(issues)
    # Counted by Python's own parser, so no spelling (form feeds, line
    # continuations, byte-order marks) can get past it: the service must not
    # spend minutes describing hundreds of thousands of functions.
    function_count = sum(_count_functions(tree) for _, tree in trees)
    if function_count > MAX_FUNCTIONS:
        raise SourceError([SourceIssue(
            files[0].path if files else '', 0, 0,
            f'the files define more than {MAX_FUNCTIONS} functions; '
            'import them in parts')])

    table = classes.SymbolTable(
        [(source.path, tree) for source, tree in trees])
    definitions: list[dict[str, Any]] = []
    skipped: list[Skipped] = []
    warnings: list[str] = []
    used_names: dict[str, str] = {}
    nul_issues: list[SourceIssue] = []
    # Skipped functions a model may suggest: (file, tree, node, kind).
    pending: list[tuple[SourceFile, ast.Module, _FunctionNode, str]] = []
    runtime_bound: list[RuntimeBound] = []
    answer_bytes = 0
    available = _available_packages(requirements)
    # Saved tools with something the analysis could not settle (`file::name`).
    unsettled: set[str] = set()

    for file, tree in trees:
        exported = _exported_names(tree)
        # Python keeps the last definition of a repeated name.
        last_index = {
            stmt.name: i for i, stmt in enumerate(tree.body)
            if isinstance(stmt, (ast.FunctionDef, ast.AsyncFunctionDef))}

        skipped.extend(_unscanned_functions(tree.body, file.path))

        for index, node in enumerate(tree.body):
            if not isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
                continue

            item = f'{file.path}::{node.name}'
            if last_index[node.name] != index:
                skipped.append(Skipped(
                    item, 'defined again later in the same file; the later '
                    'definition is the one that counts'))
            elif exported is not None and node.name not in exported:
                skipped.append(Skipped(item, 'not listed in __all__'))
            elif exported is None and node.name.startswith('_'):
                skipped.append(Skipped(
                    item, 'private (name starts with an underscore)'))
                pending.append((file, tree, node, 'private'))
            elif not _TOOL_NAME.match(node.name):
                skipped.append(Skipped(
                    item, 'name cannot be used as a tool name (letters, '
                    "digits, '_' or '-', starting with a letter, max 64)"))
            elif node.name in used_names:
                skipped.append(Skipped(
                    item, f'a tool named {node.name} already comes from '
                    f'{used_names[node.name]}'))
            else:
                reasons = _runtime_reasons(table, file.path, node, available)
                if answer_bytes > MAX_ANSWER_BYTES:
                    skipped.append(Skipped(
                        item, 'the answer is too large (more than '
                        f'{MAX_ANSWER_BYTES // (1024 * 1024)} MB of '
                        'schemas); import the files in parts'))
                    continue
                try:
                    with typehints.use_resolver(
                            table.resolver_for(file.path)):
                        definition = _build_definition(
                            node, file.path, warnings, None, table)
                except ValueError as e:
                    if reasons:
                        skipped.append(Skipped(
                            item, f'{e}; also {_needs_runtime(reasons)}'))
                    else:
                        skipped.append(Skipped(item, str(e)))
                        pending.append((file, tree, node, 'unmapped'))
                    continue
                answer_bytes += len(json.dumps(definition))
                if reasons:
                    skipped.append(Skipped(item, _needs_runtime(reasons)))
                    runtime_bound.append(RuntimeBound(
                        item, reasons, definition['inputSchema'],
                        definition['description']))
                    continue
                if _find_unstorable(definition):
                    # Such a character cannot be stored, so the source is
                    # rejected as a whole, with the place to fix.
                    nul_issues.append(SourceIssue(
                        file.path, node.lineno, node.col_offset + 1,
                        f'{node.name}: the docstring or a default contains '
                        'a NUL or an unpaired surrogate character, which '
                        'cannot be stored'))
                    continue
                definitions.append(definition)
                import_warnings = _pin_warnings(
                    table, file.path, node, available)
                warnings.extend(import_warnings)
                if import_warnings:
                    unsettled.add(item)
                used_names[node.name] = item

        if exported is not None:
            # A name in __all__ that is not a plain function would otherwise
            # vanish without a word: a class, a variable, a lambda, an import.
            defined = set(last_index)
            for name in sorted(exported - defined):
                skipped.append(Skipped(
                    f'{file.path}::{name}',
                    'listed in __all__ but not a plain top-level function '
                    '(it may be a class, a variable, a lambda or an '
                    'import)'))

    if nul_issues:
        raise SourceError(nul_issues)

    candidates = _pick_candidates(pending, set(used_names), table, available)
    warnings.extend(dict.fromkeys(table.notes))
    # Saved tools for which no missing import was found. Not a promise that
    # they run: imports the analysis cannot see are warnings of their own.
    runnable = [
        item for definition in definitions
        if (item := str(definition['source']['file']) + '::'
            + str(definition['source']['function'])) not in unsettled]
    return Analysis(
        definitions, skipped, warnings, candidates, runtime_bound, runnable)
