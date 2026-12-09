"""Finds the public, typed functions in Python files and describes them.

Files are parsed with `ast` and never executed. A function becomes a tool
when it is a public top-level function and every parameter has a type hint
that maps to JSON Schema. Everything else is listed as skipped, with a reason.
"""

import ast
import dataclasses
import re
from collections.abc import Sequence
from typing import Any

from toolsmith_importer import docstrings
from toolsmith_importer import typehints

_TOOL_NAME = re.compile(r'^[A-Za-z][A-Za-z0-9_-]{0,63}$')
_MAX_DESCRIPTION = 1024
_FunctionNode = ast.FunctionDef | ast.AsyncFunctionDef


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
    """

    definitions: list[dict[str, Any]]
    skipped: list[Skipped]
    warnings: list[str]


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
                f'{i.file}:{i.line}:{i.column}: {i.message}' for i in issues))


def _parse(file: SourceFile) -> ast.Module | SourceIssue:
    try:
        return ast.parse(file.content, filename=file.path)
    except SyntaxError as e:
        return SourceIssue(
            file.path, e.lineno or 0, e.offset or 0, e.msg or 'syntax error')
    except (ValueError, RecursionError, MemoryError) as e:
        # Null bytes, or nesting too deep for the parser to handle.
        return SourceIssue(file.path, 0, 0, f'cannot be parsed: {e}')


def _exported_names(tree: ast.Module) -> set[str] | None:
    """Returns the names in a static `__all__`, or None if there is none."""
    for node in tree.body:
        if not isinstance(node, ast.Assign):
            continue
        if not any(isinstance(t, ast.Name) and t.id == '__all__'
                   for t in node.targets):
            continue
        if isinstance(node.value, (ast.List, ast.Tuple)) and all(
                isinstance(e, ast.Constant) and isinstance(e.value, str)
                for e in node.value.elts):
            return {
                e.value for e in node.value.elts
                if isinstance(e, ast.Constant) and isinstance(e.value, str)}
    return None


def _nested_functions(
        statements: Sequence[ast.stmt]) -> list[_FunctionNode]:
    """Finds functions inside top-level if/try/with blocks."""
    found: list[_FunctionNode] = []
    for node in statements:
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
            found.append(node)
        elif isinstance(node, (ast.If, ast.With, ast.AsyncWith, ast.For,
                               ast.While)):
            found.extend(_nested_functions(node.body))
            found.extend(_nested_functions(getattr(node, 'orelse', [])))
        elif isinstance(node, ast.Try):
            found.extend(_nested_functions(node.body))
            for handler in node.handlers:
                found.extend(_nested_functions(handler.body))
            found.extend(_nested_functions(node.orelse))
            found.extend(_nested_functions(node.finalbody))
    return found


def _describe(
        func: _FunctionNode, path: str, warnings: list[str]) -> str:
    parsed = docstrings.parse(ast.get_docstring(func, clean=True))
    description = parsed.description
    label = f'{path}::{func.name}'
    if not description:
        warnings.append(
            f'{label}: no docstring, so the tool description is generic')
        return f'Calls {func.name}.'
    if len(description) > _MAX_DESCRIPTION:
        warnings.append(f'{label}: description was cut to 1024 characters')
        return description[:_MAX_DESCRIPTION]
    return description


def _build_definition(
        func: _FunctionNode,
        path: str,
        warnings: list[str],
) -> dict[str, Any]:
    """Builds one tool definition, or raises ValueError with the reason."""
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
        if param.annotation is None:
            raise ValueError(f"parameter '{param.arg}' has no type hint")
        try:
            schema = typehints.to_json_schema(param.annotation)
        except typehints.UnsupportedTypeError as e:
            raise ValueError(
                f"parameter '{param.arg}' has an unsupported type "
                f'({e})') from e

        default = defaults.get(param.arg)
        if default is None:
            required.append(param.arg)
        else:
            found, value = typehints.literal_default(default)
            if found and value is None:
                # `x: int = None` really means "int or nothing".
                if not any(o.get('type') == 'null'
                           for o in schema.get('anyOf', [schema])):
                    schema = {'anyOf': [schema, {'type': 'null'}]}
            if found:
                schema = {**schema, 'default': value}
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


def analyze(files: Sequence[SourceFile]) -> Analysis:
    """Reads Python files and describes the functions that can be tools.

    The files are read together and all-or-nothing: if any file has a syntax
    error, no result is returned.

    Args:
        files: The files to read. Paths must be unique.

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

    definitions: list[dict[str, Any]] = []
    skipped: list[Skipped] = []
    warnings: list[str] = []
    used_names: dict[str, str] = {}

    for file, tree in trees:
        exported = _exported_names(tree)
        # Python keeps the last definition of a repeated name.
        last_index = {
            n.name: i for i, n in enumerate(tree.body)
            if isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef))}

        for index, node in enumerate(tree.body):
            if isinstance(node, ast.ClassDef):
                for member in node.body:
                    if isinstance(member,
                                  (ast.FunctionDef, ast.AsyncFunctionDef)):
                        skipped.append(Skipped(
                            f'{file.path}::{node.name}.{member.name}',
                            'methods are not imported; only top-level '
                            'functions become tools'))
                continue
            if isinstance(node, (ast.If, ast.With, ast.AsyncWith, ast.For,
                                 ast.While, ast.Try)):
                for inner in _nested_functions([node]):
                    skipped.append(Skipped(
                        f'{file.path}::{inner.name}',
                        'defined inside an if, try, with or loop block; '
                        'only plain top-level functions are imported'))
                continue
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
            elif not _TOOL_NAME.match(node.name):
                skipped.append(Skipped(
                    item, 'name cannot be used as a tool name (letters, '
                    "digits, '_' or '-', starting with a letter, max 64)"))
            elif node.name in used_names:
                skipped.append(Skipped(
                    item, f'a tool named {node.name} already comes from '
                    f'{used_names[node.name]}'))
            else:
                try:
                    definitions.append(
                        _build_definition(node, file.path, warnings))
                except ValueError as e:
                    skipped.append(Skipped(item, str(e)))
                else:
                    used_names[node.name] = item

    return Analysis(definitions, skipped, warnings)
