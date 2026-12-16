"""M9: classes found through imports, across the uploaded files."""

from typing import Any

from toolsmith_importer import analyzer

MODELS = '''from pydantic import BaseModel


class Q(BaseModel):
    region: str
    days: int = 7
'''


def run(*files: tuple[str, str]) -> analyzer.Analysis:
    return analyzer.analyze(
        [analyzer.SourceFile(path, text) for path, text in files])


def arg(result: analyzer.Analysis, name: str = 'f') -> dict[str, Any]:
    [found] = [d for d in result.definitions if d['name'] == name]
    return found['inputSchema']['properties']['args']


def tool_file(imports: str, annotation: str = 'Q') -> str:
    return f'{imports}\n\n\ndef f(args: {annotation}) -> int:\n    return 1\n'


def test_M9_T3_a_relative_import_one_package_up():
    result = run(
        ('src/pkg/models.py', MODELS),
        ('src/pkg/tools/a.py', tool_file('from ..models import Q')))
    assert arg(result)['required'] == ['region']


def test_M9_T3_a_relative_import_in_the_same_package():
    result = run(
        ('src/pkg/models.py', MODELS),
        ('src/pkg/a.py', tool_file('from .models import Q')))
    assert arg(result)['properties']['days']['default'] == 7


def test_M9_T3_an_absolute_import_below_a_source_folder():
    result = run(
        ('src/pkg/models.py', MODELS),
        ('src/pkg/tools/a.py', tool_file('from pkg.models import Q')))
    # The class is read, but the sandbox cannot find `pkg` below `src/`, so
    # the function is described and not saved (see test_m9_attempt2).
    [bound] = result.runtime_bound
    region = bound.input_schema['properties']['args']['properties']['region']
    assert region == {'type': 'string'}


def test_M9_T3_an_alias_and_a_module_attribute():
    aliased = run(
        ('pkg/models.py', MODELS),
        ('pkg/a.py', tool_file('from pkg.models import Q as Query', 'Query')))
    assert arg(aliased)['required'] == ['region']
    by_module = run(
        ('pkg/models.py', MODELS),
        ('pkg/a.py', tool_file('import pkg.models as m', 'm.Q')))
    assert arg(by_module)['required'] == ['region']
    from_package = run(
        ('pkg/models.py', MODELS),
        ('pkg/__init__.py', ''),
        ('pkg/a.py', tool_file('from pkg import models', 'models.Q')))
    assert arg(from_package)['required'] == ['region']
    dotted = run(
        ('pkg/models.py', MODELS),
        ('pkg/a.py', tool_file('import pkg.models', 'pkg.models.Q')))
    assert arg(dotted)['required'] == ['region']


def test_M9_T3_a_class_re_exported_by_an_init_file():
    result = run(
        ('pkg/models/__init__.py', 'from .q import Q\n'),
        ('pkg/models/q.py', MODELS),
        ('pkg/tools/a.py', tool_file('from ..models import Q')))
    assert arg(result)['required'] == ['region']


def test_M9_T3_two_classes_with_one_name_are_told_apart_by_the_import():
    other = MODELS.replace('region: str', 'zone: str')
    result = run(
        ('a/models.py', MODELS),
        ('b/models.py', other),
        ('a/t.py', tool_file('from .models import Q')),
        ('b/t.py', tool_file('from .models import Q').replace('f(', 'g(')))
    assert arg(result, 'f')['required'] == ['region']
    assert arg(result, 'g')['required'] == ['zone']


def test_M9_T3_a_type_checking_import_is_followed():
    result = run(
        ('pkg/models.py', MODELS),
        ('pkg/a.py', '''from __future__ import annotations

from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from .models import Q


def f(args: Q) -> int:
    return 1
'''))
    assert arg(result)['required'] == ['region']


def test_M9_T3_a_nested_model_in_another_file():
    result = run(
        ('pkg/items.py', '''from pydantic import BaseModel


class Item(BaseModel):
    name: str
'''),
        ('pkg/orders.py', '''from pydantic import BaseModel

from .items import Item


class Order(BaseModel):
    items: list[Item]
'''),
        ('pkg/a.py', tool_file('from .orders import Order', 'Order')))
    items = arg(result)['properties']['items']
    assert items['items']['properties'] == {'name': {'type': 'string'}}


def test_M9_T3_two_files_that_import_each_other_do_not_loop():
    result = run(
        ('pkg/a.py', '''from pydantic import BaseModel

from .b import B


class A(BaseModel):
    b: B | None = None
'''),
        ('pkg/b.py', '''from pydantic import BaseModel

from .a import A


class B(BaseModel):
    a: A | None = None
'''),
        ('pkg/t.py', tool_file('from .a import A', 'A')))
    assert [d['name'] for d in result.definitions] == ['f']


def test_M9_T3_a_missing_file_is_named_in_the_reason():
    relative = run(
        ('pkg/a.py', tool_file('from .models import Q')))
    assert relative.definitions == []
    assert (
        "unsupported type (Q: imported from '.models', which is not in the "
        "upload)") in relative.skipped[0].reason
    inside = run(
        ('src/pkg/a.py', tool_file('from pkg.models import Q')),
        ('src/pkg/b.py', 'x = 1\n'))
    assert "imported from 'pkg.models', which is not in the upload" in (
        inside.skipped[0].reason)


def test_M9_T3_a_class_from_a_package_that_was_not_uploaded_stays_generic():
    result = run(('a.py', tool_file('from elsewhere import Q')))
    # An unknown library is a pin to add, not a refusal: the type is the
    # only problem.
    assert result.skipped[0].reason.startswith(
        "parameter 'args' has an unsupported type (Q)")
    assert 'needs a runtime' not in result.skipped[0].reason
