"""Reads class definitions so they can be used as parameter types.

A function may take a model class (a Pydantic model, a dataclass, a
TypedDict, a NamedTuple or an Enum) instead of plain values. The classes are
found in the uploaded files and read as syntax with `ast`: nothing is
imported or run, so a class body that would raise or open a file does
nothing. Each class becomes a JSON Schema from its annotated fields.
"""

import ast
import dataclasses
import sys
from collections.abc import Sequence
from typing import Any

from toolsmith_importer import typehints

# Classes nested inside one another are followed this deep; past that, or on
# a class that contains itself, the field is described as a plain object.
_MAX_DEPTH = 8
_MAX_FIELDS = 500
# Fields counted over a whole parameter type, nested classes included. Each
# reference to a class is expanded in full, so a model of ten classes with ten
# fields of the next class would otherwise grow without bound.
_MAX_TOTAL_FIELDS = 5000
_MAX_DOC = 300

_ENUM_BASES = frozenset({'Enum', 'IntEnum', 'StrEnum', 'Flag', 'IntFlag'})
_FIELD_CALLS = frozenset({'Field', 'field'})


@dataclasses.dataclass(frozen=True)
class _Import:
    """One imported name, from `from m import n` or `import m`."""

    module: str
    level: int
    # The name taken from the module; None for a plain `import module`.
    name: str | None
    # True for an import under `if` or `try`: it may never run.
    guarded: bool = False


# Import chains (a re-export of a re-export) are followed this far.
_MAX_IMPORT_HOPS = 12


@dataclasses.dataclass
class _Value:
    """What the right-hand side of a field says about it."""

    required: bool
    default: Any = None
    has_default: bool = False
    description: str | None = None
    alias: str | None = None
    # False for `field(init=False)`: not an argument of the constructor.
    init: bool = True


def _last_name(node: ast.expr) -> str | None:
    if isinstance(node, ast.Name):
        return node.id
    if isinstance(node, ast.Attribute):
        return node.attr
    if isinstance(node, ast.Subscript):
        return _last_name(node.value)
    if isinstance(node, ast.Call):
        return _last_name(node.func)
    return None


def _first_paragraph(cls: ast.ClassDef) -> str | None:
    doc = ast.get_docstring(cls, clean=True)
    if not doc:
        return None
    paragraph = ' '.join(doc.split('\n\n', 1)[0].split())
    return paragraph[:_MAX_DOC] or None


class SymbolTable:
    """The classes of a set of uploaded files, and what they say.

    Attributes:
        notes: Things worth telling the person, such as a class that was cut
          short because it contains itself.
    """

    def __init__(
            self, modules: Sequence[tuple[str, ast.Module]]) -> None:
        """Collects each file's top-level classes and imports.

        Args:
            modules: Pairs of file path and parsed module.
        """
        self.notes: list[str] = []
        self._classes: dict[str, dict[str, ast.ClassDef]] = {}
        self._imports: dict[str, dict[str, _Import]] = {}
        # Module path (the file path without `.py` or `/__init__`) -> file.
        self._module_paths: dict[str, str] = {}
        self._segments: set[str] = set()
        for path, tree in modules:
            found: dict[str, ast.ClassDef] = {}
            for node in tree.body:
                if isinstance(node, ast.ClassDef):
                    found[node.name] = node  # The last definition wins.
            self._classes[path] = found
            self._imports[path] = self._collect_imports(tree)
            module_path = path.removesuffix('.py').removesuffix('/__init__')
            if module_path and module_path != '__init__':
                self._module_paths[module_path] = path
            self._segments.update(module_path.split('/'))
        self._active: list[tuple[str, str]] = []
        self._fields_left = _MAX_TOTAL_FIELDS
        self._missing: dict[str, list[str]] = {}
        self._third_party: dict[str, frozenset[str]] = {}
        # Class names that a later top-level statement rebinds, by file.
        self._rebound: dict[str, set[str]] = {
            path: self._rebound_names(tree) for path, tree in modules}
        # True once a Pydantic model has been described.
        self.pydantic_used = False

    @staticmethod
    def _rebound_names(tree: ast.Module) -> set[str]:
        """Names a top-level assignment or def takes over from a class.

        The last binding of a name is the one that counts when the module
        runs, so `M = dict` after `class M` makes `M` no longer the class. A
        class defined again after that wins again.
        """
        classes_seen: set[str] = set()
        rebound: set[str] = set()
        for node in tree.body:
            if isinstance(node, ast.ClassDef):
                classes_seen.add(node.name)
                rebound.discard(node.name)
                continue
            names: list[str] = []
            if isinstance(node, ast.Assign):
                names = [t.id for t in node.targets
                         if isinstance(t, ast.Name)
                         and not (isinstance(node.value, ast.Name)
                                  and node.value.id == t.id)]
            elif isinstance(node, ast.AnnAssign) and isinstance(
                    node.target, ast.Name) and node.value is not None:
                names = [node.target.id]
            elif isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
                names = [node.name]
            rebound.update(n for n in names if n in classes_seen)
        return rebound

    def original_name(self, path: str, name: str) -> str:
        """Returns the name an imported alias stands for (else the name)."""
        ref = self._imports.get(path, {}).get(name)
        if ref is not None and ref.name is not None:
            return ref.name
        return name

    def third_party_imports(self, path: str) -> frozenset[str]:
        """Lists the libraries a file needs, through the files it imports.

        Only imports that always run count (not those under `if` or `try`).
        The standard library and the uploaded files are not libraries; the
        uploaded files an import leads to are followed.

        Args:
            path: The file to look at.

        Returns:
            The first name of each library, for example `requests`.
        """
        cached = self._third_party.get(path)
        if cached is not None:
            return cached
        found: set[str] = set()
        seen = {path}
        pending = [path]
        while pending:
            current = pending.pop()
            for ref in self._imports.get(current, {}).values():
                if ref.guarded:
                    continue
                root = ref.module.split('.')[0]
                if ref.level == 0 and root not in self._segments:
                    if root and root not in sys.stdlib_module_names:
                        found.add(root)
                    continue
                targets = {self._module_file(current, ref.module, ref.level)}
                if ref.name is not None:
                    targets.add(self._module_file(
                        current, f'{ref.module}.{ref.name}'.strip('.'),
                        ref.level))
                for target in targets:
                    if target is not None and target not in seen:
                        seen.add(target)
                        pending.append(target)
        result = frozenset(found)
        self._third_party[path] = result
        return result

    @staticmethod
    def _collect_imports(tree: ast.Module) -> dict[str, _Import]:
        """Reads a file's imports, including those under `if` and `try`."""
        found: dict[str, _Import] = {}
        pending: list[tuple[ast.stmt, bool]] = [(n, False) for n in tree.body]
        while pending:
            node, guarded = pending.pop(0)
            if isinstance(node, ast.ImportFrom):
                for alias in node.names:
                    if alias.name != '*':
                        found[alias.asname or alias.name] = _Import(
                            node.module or '', node.level, alias.name,
                            guarded)
            elif isinstance(node, ast.Import):
                for alias in node.names:
                    if alias.asname:
                        found[alias.asname] = _Import(
                            alias.name, 0, None, guarded)
                    else:
                        root = alias.name.split('.')[0]
                        found[root] = _Import(root, 0, None, guarded)
            elif isinstance(node, ast.If):
                pending.extend((n, True) for n in node.body + node.orelse)
            elif isinstance(node, ast.Try):
                inner = node.body + node.orelse + node.finalbody
                for handler in node.handlers:
                    inner = inner + handler.body
                pending.extend((n, True) for n in inner)
        return found

    def resolver_for(self, path: str) -> typehints.Resolver:
        """Returns a resolver for names used in one file.

        Args:
            path: The file whose names the resolver reads.

        Returns:
            A function that turns a class name used as a type hint into a
            JSON Schema, or None when the name is not a class it can read.
        """
        def resolve(node: ast.expr) -> dict[str, Any] | None:
            return self._resolve(path, node)
        return resolve

    # --- Imports that point at files that were not uploaded ---

    def _module_known(
            self, importer: str, module: str, level: int) -> bool:
        """Tells whether the upload holds a file or folder for a module."""
        paths = self._module_paths
        if level > 0:
            directory = importer.split('/')[:-1]
            if level - 1 > len(directory):
                return False
            base = directory[:len(directory) - (level - 1)]
            wanted = '/'.join(base + (module.split('.') if module else []))
            if not wanted:
                return True
            return wanted in paths or any(
                p.startswith(wanted + '/') for p in paths)
        wanted = module.replace('.', '/')
        return any(('/' + p + '/').find('/' + wanted + '/') >= 0
                   for p in paths)

    def _relative_base(self, importer: str, level: int) -> str | None:
        """The folder a relative import starts from, as a module path."""
        directory = importer.split('/')[:-1]
        if level - 1 > len(directory):
            return None
        return '/'.join(directory[:len(directory) - (level - 1)])

    def missing_local_imports(self, path: str) -> list[str]:
        """Lists imports that point into the upload at a missing file.

        Only imports that always run are judged: one under `if` or `try`
        (`TYPE_CHECKING`, an optional dependency) may never execute.
        A relative import always points into the upload; an absolute import
        does when its first name is a folder or file of the upload. Libraries
        and the standard library are not judged.

        Args:
            path: The file to look at.

        Returns:
            The modules as written, for example `..models`.
        """
        cached = self._missing.get(path)
        if cached is not None:
            return cached
        missing: list[str] = []
        for ref in self._imports.get(path, {}).values():
            if ref.name is None or ref.guarded:
                continue
            first = ref.module.split('.')[0]
            if ref.level == 0 and first not in self._segments:
                continue
            if ref.module:
                present = self._module_known(
                    path, ref.module, ref.level) or self._module_known(
                    path, f'{ref.module}.{ref.name}', ref.level)
                written = '.' * ref.level + ref.module
            else:
                present = self._module_known(path, ref.name, ref.level)
                if not present and ref.level > 0:
                    # `from . import name`: the name may be defined in the
                    # package's own `__init__`, which cannot be checked here.
                    base = self._relative_base(path, ref.level)
                    present = base is not None and base in self._module_paths
                written = '.' * ref.level + ref.name
            if not present and written not in missing:
                missing.append(written)
        self._missing[path] = missing
        return missing

    # --- Finding files and classes ---

    def _module_file(
            self, importer: str, module: str, level: int) -> str | None:
        """Finds the uploaded file an import points at, or None."""
        if level > 0:
            directory = importer.split('/')[:-1]
            if level - 1 > len(directory):
                return None
            base = directory[:len(directory) - (level - 1)]
            parts = base + (module.split('.') if module else [])
            return self._module_paths.get('/'.join(parts))
        wanted = module.replace('.', '/')
        if not wanted:
            return None
        found = [
            file for module_path, file in self._module_paths.items()
            if module_path == wanted or module_path.endswith('/' + wanted)]
        if len(found) == 1:
            return found[0]
        if len(found) > 1:
            # Several candidates: take the one closest to the importing file.
            here = importer.split('/')[:-1]

            def shared(file: str) -> int:
                count = 0
                for a, b in zip(here, file.split('/')[:-1], strict=False):
                    if a != b:
                        break
                    count += 1
                return count
            ranked = sorted(found, key=shared, reverse=True)
            if shared(ranked[0]) > shared(ranked[1]):
                return ranked[0]
        return None

    def _find(
            self, path: str, name: str,
            _hops: int = 0) -> tuple[str, ast.ClassDef] | None:
        """Finds a class by the name a file uses for it, following imports."""
        cls = self._classes.get(path, {}).get(name)
        if name in self._rebound.get(path, ()):
            return None
        if cls is not None:
            return path, cls
        ref = self._imports.get(path, {}).get(name)
        if ref is None or ref.name is None or _hops >= _MAX_IMPORT_HOPS:
            return None
        target = self._module_file(path, ref.module, ref.level)
        if target is None:
            return None
        return self._find(target, ref.name, _hops + 1)

    def _find_base(
            self, path: str,
            base: ast.expr) -> tuple[str, ast.ClassDef] | None:
        """Finds the class a base-class expression names."""
        if isinstance(base, ast.Name):
            return self._find(path, base.id)
        if isinstance(base, ast.Attribute):
            return self._find_attribute(path, base)
        return None

    def _find_attribute(
            self, path: str,
            node: ast.Attribute) -> tuple[str, ast.ClassDef] | None:
        """Finds `module.Class` where `module` is an imported module."""
        parts: list[str] = []
        base: ast.expr = node.value
        while isinstance(base, ast.Attribute):
            parts.insert(0, base.attr)
            base = base.value
        if not isinstance(base, ast.Name):
            return None
        ref = self._imports.get(path, {}).get(base.id)
        if ref is None:
            return None
        if ref.name is None:  # import pkg.models  /  import pkg.models as m
            dotted = '.'.join([ref.module, *parts])
        else:  # from pkg import models
            dotted = '.'.join(
                [part for part in (ref.module, ref.name, *parts) if part])
        target = self._module_file(path, dotted, ref.level)
        if target is None:
            return None
        return self._find(target, node.attr)

    def _explain_missing(self, path: str, name: str) -> None:
        """Raises a reason that names the file to add, when it is clear."""
        ref = self._imports.get(path, {}).get(name)
        if ref is None or ref.name is None:
            return
        if self._module_file(path, ref.module, ref.level) is not None:
            return
        first = ref.module.split('.')[0]
        if ref.level == 0 and first not in self._segments:
            return  # Probably a library, not part of this upload.
        written = '.' * ref.level + ref.module
        raise typehints.UnsupportedTypeError(
            f"{name}: imported from '{written}', which is not in the upload")

    def _resolve(
            self, path: str, node: ast.expr) -> dict[str, Any] | None:
        if isinstance(node, ast.Name):
            if node.id in self._rebound.get(path, ()):
                raise typehints.UnsupportedTypeError(
                    f'{node.id}: the name is reassigned after the class, so '
                    'it is no longer the class')
            located = self._find(path, node.id)
            if located is None:
                self._explain_missing(path, node.id)
                return None
            return self._schema(*located)
        if isinstance(node, ast.Attribute):
            located = self._find_attribute(path, node)
            if located is not None:
                return self._schema(*located)
        return None

    # --- Kinds ---

    def _kind(
            self, path: str, cls: ast.ClassDef,
            _seen: frozenset[tuple[str, str]] = frozenset()) -> str | None:
        key = (path, cls.name)
        if key in _seen:
            return None
        for decorator in cls.decorator_list:
            if _last_name(decorator) == 'dataclass':
                return 'dataclass'
        for base in cls.bases:
            name = _last_name(base)
            if name is None:
                continue
            if name in _ENUM_BASES:
                return 'enum'
            if name == 'TypedDict':
                return 'typeddict'
            if name == 'NamedTuple':
                return 'namedtuple'
            if name == 'BaseModel':
                return 'pydantic'
            parent = self._find_base(path, base)
            if parent is not None:
                kind = self._kind(*parent, _seen | {key})
                if kind is not None:
                    return kind
        return None

    # --- Schemas ---

    def _schema(
            self, path: str, cls: ast.ClassDef) -> dict[str, Any] | None:
        key = (path, cls.name)
        kind = self._kind(path, cls)
        if kind is None:
            return None
        if kind == 'pydantic':
            self.pydantic_used = True
        if not self._active:
            self._fields_left = _MAX_TOTAL_FIELDS
        if key in self._active or len(self._active) >= _MAX_DEPTH:
            self.notes.append(
                f'{cls.name} is nested too deeply or contains itself, so '
                'it is described as a plain object there')
            return {'type': 'object'}
        self._active.append(key)
        try:
            with typehints.use_resolver(self.resolver_for(path)):
                if kind == 'enum':
                    return self._enum(cls)
                return self._object(path, cls, kind)
        finally:
            self._active.pop()

    def _enum(self, cls: ast.ClassDef) -> dict[str, Any]:
        values: list[Any] = []
        for node in cls.body:
            if not isinstance(node, ast.Assign) or len(node.targets) != 1:
                continue
            target = node.targets[0]
            if not isinstance(target, ast.Name) or target.id.startswith('_'):
                continue
            found, value = typehints.literal_default(node.value)
            if not found:
                raise typehints.UnsupportedTypeError(
                    f'{cls.name}: the value of {target.id} is not a plain '
                    'literal')
            values.append(value)
            if len(values) > _MAX_FIELDS:
                raise typehints.UnsupportedTypeError(
                    f'{cls.name}: more than {_MAX_FIELDS} values')
        if not values:
            raise typehints.UnsupportedTypeError(f'{cls.name}: no values')
        return {'enum': values}

    @staticmethod
    def _total(cls: ast.ClassDef) -> bool:
        """The `total` flag of a TypedDict class (true unless set false)."""
        for keyword in cls.keywords:
            if keyword.arg == 'total' and isinstance(
                    keyword.value, ast.Constant):
                return bool(keyword.value.value)
        return True

    def _fields(
            self, path: str, cls: ast.ClassDef,
            _seen: frozenset[tuple[str, str]] = frozenset(),
    ) -> dict[str, tuple[ast.expr, ast.expr | None, str, bool]]:
        """Fields of a class and its bases, by name.

        Each is (annotation, value, file, total of the class that defines
        it). A field a child class declares again replaces the parent's and
        keeps the parent's place in the order.
        """
        key = (path, cls.name)
        if key in _seen:
            return {}
        out: dict[str, tuple[ast.expr, ast.expr | None, str, bool]] = {}
        for base in cls.bases:
            parent = self._find_base(path, base)
            if parent is not None:
                out.update(self._fields(*parent, _seen | {key}))
        total = self._total(cls)
        for node in cls.body:
            if isinstance(node, ast.AnnAssign) and isinstance(
                    node.target, ast.Name):
                out[node.target.id] = (
                    node.annotation, node.value, path, total)
        return out

    def _object(
            self, path: str, cls: ast.ClassDef, kind: str) -> dict[str, Any]:
        fields = self._fields(path, cls)
        if len(fields) > _MAX_FIELDS:
            raise typehints.UnsupportedTypeError(
                f'{cls.name}: more than {_MAX_FIELDS} fields')
        self._fields_left -= len(fields)
        if self._fields_left < 0:
            raise typehints.UnsupportedTypeError(
                f'{cls.name}: the model is too large (more than '
                f'{_MAX_TOTAL_FIELDS} fields once nested classes are '
                'expanded)')
        properties: dict[str, Any] = {}
        required: list[str] = []
        for name, (annotation, value, field_path, total) in fields.items():
            if kind == 'pydantic' and name.startswith('_'):
                continue
            if _last_name(annotation) == 'ClassVar':
                continue
            is_required_hint: bool | None = None
            wrapper = _last_name(annotation)
            if kind == 'typeddict' and wrapper in ('Required', 'NotRequired'):
                is_required_hint = wrapper == 'Required'
                if isinstance(annotation, ast.Subscript):
                    annotation = annotation.slice
            read = self._read_value(value)
            if kind == 'dataclass' and not read.init:
                continue  # Set by the class itself; `__init__` rejects it.
            try:
                with typehints.use_resolver(self.resolver_for(field_path)):
                    schema = typehints.to_json_schema(annotation)
            except typehints.UnsupportedTypeError as e:
                raise typehints.UnsupportedTypeError(
                    f'{cls.name}.{name}: {e}') from e
            if read.has_default and read.default is None and not any(
                    o.get('type') == 'null'
                    for o in schema.get('anyOf', [schema])):
                schema = {'anyOf': [schema, {'type': 'null'}]}
            if read.has_default:
                schema = {**schema, 'default': read.default}
            if read.description:
                schema = {**schema, 'description': read.description}
            key = read.alias if kind == 'pydantic' and read.alias else name
            properties[key] = schema
            if kind == 'typeddict':
                needed = total if is_required_hint is None else (
                    is_required_hint)
            else:
                needed = read.required
            if needed:
                required.append(key)
        result: dict[str, Any] = {'type': 'object', 'properties': properties}
        doc = _first_paragraph(cls)
        if doc:
            result['description'] = doc
        if required:
            result['required'] = required
        return result

    @staticmethod
    def _read_value(value: ast.expr | None) -> _Value:
        """Reads a field's right-hand side (a literal or a field call)."""
        if value is None:
            return _Value(required=True)
        if isinstance(value, ast.Call) and _last_name(value.func) in (
                _FIELD_CALLS):
            default: ast.expr | None = None
            factory = False
            read = _Value(required=True)
            if value.args:
                first = value.args[0]
                if isinstance(first, ast.Constant) and (
                        first.value is Ellipsis):
                    default = None
                else:
                    default = first
            for keyword in value.keywords:
                if keyword.arg == 'default':
                    if isinstance(keyword.value, ast.Constant) and (
                            keyword.value.value is Ellipsis):
                        default = None
                    else:
                        default = keyword.value
                elif keyword.arg == 'init' and isinstance(
                        keyword.value, ast.Constant) and (
                        keyword.value.value is False):
                    read.init = False
                elif keyword.arg in ('default_factory', 'factory'):
                    factory = True
                elif keyword.arg == 'description' and isinstance(
                        keyword.value, ast.Constant) and isinstance(
                        keyword.value.value, str):
                    read.description = ' '.join(
                        keyword.value.value.split())[:_MAX_DOC]
                elif keyword.arg == 'alias' and isinstance(
                        keyword.value, ast.Constant) and isinstance(
                        keyword.value.value, str):
                    read.alias = keyword.value.value
            if default is not None:
                read.required = False
                found, literal = typehints.literal_default(default)
                if found:
                    read.has_default = True
                    read.default = literal
            elif factory:
                read.required = False
            return read
        found, literal = typehints.literal_default(value)
        return _Value(
            required=False, default=literal if found else None,
            has_default=found)
