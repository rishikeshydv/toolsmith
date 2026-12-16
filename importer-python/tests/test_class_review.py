"""M9 code review: inheritance, totality, guarded imports, module bases."""

from typing import Any

from toolsmith_importer import analyzer


def run(*files: tuple[str, str]) -> analyzer.Analysis:
    return analyzer.analyze(
        [analyzer.SourceFile(path, text) for path, text in files])


def arg(result: analyzer.Analysis, name: str = 'f') -> dict[str, Any]:
    [found] = [d for d in result.definitions if d['name'] == name]
    return found['inputSchema']['properties']['m']


def test_M9_review_a_child_field_overrides_the_parent_field():
    result = run(('m.py', '''from pydantic import BaseModel


class Base(BaseModel):
    a: int
    b: str


class Child(Base):
    a: int
    b: str = "x"


def f(m: Child) -> int:
    return 1
'''))
    schema = arg(result)
    assert schema['required'] == ['a']
    assert list(schema['properties']) == ['a', 'b']
    assert schema['properties']['b']['default'] == 'x'


def test_M9_review_typeddict_totality_belongs_to_the_class_that_defines_it():
    result = run(('m.py', '''from typing import TypedDict


class P(TypedDict):
    x: int


class C(P, total=False):
    y: int


def f(m: C) -> int:
    return 1
'''))
    schema = arg(result)
    assert schema['required'] == ['x']
    assert list(schema['properties']) == ['x', 'y']


def test_M9_review_a_guarded_import_does_not_make_the_file_runtime_bound():
    result = run(('pkg/t.py', '''from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from .models import X

try:
    from .gone import thing
except ImportError:
    thing = None


def pure(a: int) -> int:
    return a
'''), ('pkg/other.py', 'x = 1\n'))
    assert [d['name'] for d in result.definitions] == ['pure']
    assert result.runtime_bound == []


def test_M9_review_a_base_class_named_through_a_module_is_followed():
    result = run(
        ('pkg/base.py', '''from pydantic import BaseModel


class Base(BaseModel):
    id: str
'''),
        ('pkg/t.py', '''from . import base


class Child(base.Base):
    size: int = 3


def f(m: Child) -> int:
    return 1
'''))
    schema = arg(result)
    assert list(schema['properties']) == ['id', 'size']
    assert schema['required'] == ['id']


def test_M9_review_a_name_imported_from_a_package_init_is_present():
    result = run(
        ('pkg/__init__.py', 'def helper_fn(a):\n    return a\n'),
        ('pkg/t.py', '''from . import helper_fn


def f(a: int) -> int:
    return helper_fn(a)
'''))
    assert [d['name'] for d in result.definitions] == ['f']
