"""M9: every class kind, nesting, inheritance and recursion."""

from typing import Any

from toolsmith_importer import analyzer


def run(*files: tuple[str, str]) -> analyzer.Analysis:
    return analyzer.analyze(
        [analyzer.SourceFile(path, text) for path, text in files])


def param(result: analyzer.Analysis, name: str, arg: str) -> dict[str, Any]:
    [found] = [d for d in result.definitions if d['name'] == name]
    return found['inputSchema']['properties'][arg]


def test_M9_T3_a_dataclass_parameter():
    result = run(('m.py', '''from dataclasses import dataclass, field


@dataclass
class Q:
    """A query."""

    region: str
    days: int = 7
    tags: list[str] = field(default_factory=list)


def f(q: Q) -> int:
    return 1
'''))
    q = param(result, 'f', 'q')
    assert q['required'] == ['region']
    assert q['properties']['days'] == {'type': 'integer', 'default': 7}
    assert q['properties']['tags'] == {
        'type': 'array', 'items': {'type': 'string'}}
    assert q['description'] == 'A query.'


def test_M9_T3_a_typeddict_with_total_and_not_required():
    result = run(('m.py', '''from typing import NotRequired, TypedDict


class A(TypedDict):
    a: int
    b: NotRequired[str]


class B(TypedDict, total=False):
    c: int


def f(a: A, b: B) -> int:
    return 1
'''))
    a = param(result, 'f', 'a')
    assert a['required'] == ['a']
    assert a['properties']['b'] == {'type': 'string'}
    assert 'required' not in param(result, 'f', 'b')


def test_M9_T3_a_namedtuple_with_a_default():
    result = run(('m.py', '''from typing import NamedTuple


class P(NamedTuple):
    x: int
    y: int = 0


def f(p: P) -> int:
    return 1
'''))
    p = param(result, 'f', 'p')
    assert p['required'] == ['x']
    assert p['properties']['y'] == {'type': 'integer', 'default': 0}


def test_M9_T3_enums_become_a_list_of_values():
    result = run(('m.py', '''from enum import Enum, IntEnum


class Color(Enum):
    RED = "red"
    BLUE = "blue"


class Level(IntEnum):
    LOW = 1
    HIGH = 2


def f(c: Color, level: Level = Level.LOW) -> int:
    return 1
'''))
    assert param(result, 'f', 'c') == {'enum': ['red', 'blue']}
    level = param(result, 'f', 'level')
    assert level['enum'] == [1, 2]


def test_M9_T3_an_enum_with_computed_values_is_unsupported():
    result = run(('m.py', '''from enum import Enum, auto


class Color(Enum):
    RED = auto()


def f(c: Color) -> int:
    return 1
'''))
    assert result.definitions == []
    assert "unsupported type (Color: the value of RED" in (
        result.skipped[0].reason)


def test_M9_T3_inheritance_brings_the_base_fields_first():
    result = run(('m.py', '''from pydantic import BaseModel


class Base(BaseModel):
    id: str


class Child(Base):
    size: int = 3


def f(c: Child) -> int:
    return 1
'''))
    c = param(result, 'f', 'c')
    assert list(c['properties']) == ['id', 'size']
    assert c['required'] == ['id']


def test_M9_T3_nested_models_lists_optionals_and_mappings():
    result = run(('m.py', '''from typing import Optional

from pydantic import BaseModel


class Item(BaseModel):
    name: str


class Order(BaseModel):
    items: list[Item]
    main: Optional[Item] = None
    by_name: dict[str, Item] = {}


def f(o: Order) -> int:
    return 1
'''))
    o = param(result, 'f', 'o')
    item = {'type': 'object', 'properties': {'name': {'type': 'string'}},
            'required': ['name']}
    assert o['properties']['items'] == {'type': 'array', 'items': item}
    assert {'type': 'null'} in o['properties']['main']['anyOf']
    assert item in o['properties']['main']['anyOf']
    assert o['properties']['by_name']['additionalProperties'] == item
    assert o['required'] == ['items']


def test_M9_T3_a_model_that_contains_itself_is_cut_with_a_note():
    result = run(('m.py', '''from pydantic import BaseModel


class Node(BaseModel):
    name: str
    children: list["Node"] = []


def f(n: Node) -> int:
    return 1
'''))
    n = param(result, 'f', 'n')
    assert n['properties']['children']['items'] == {'type': 'object'}
    assert any('Node' in w and 'contains itself' in w
               for w in result.warnings)


def test_M9_T3_a_very_deep_chain_of_models_is_cut():
    classes = ['from pydantic import BaseModel', '']
    for i in range(30):
        inner = f'    inner: C{i + 1}' if i < 29 else '    leaf: int'
        classes += [f'class C{i}(BaseModel):', inner, '']
    classes += ['def f(c: C0) -> int:', '    return 1']
    result = run(('m.py', '\n'.join(classes)))
    assert [d['name'] for d in result.definitions] == ['f']
    assert any('nested too deeply' in w for w in result.warnings)


def test_M9_T3_a_field_of_an_unknown_class_names_the_field():
    result = run(('m.py', '''from pydantic import BaseModel

from elsewhere import Strange


class Q(BaseModel):
    a: int
    b: Strange


def f(q: Q) -> int:
    return 1
'''))
    assert result.definitions == []
    assert "unsupported type (Q.b: Strange)" in result.skipped[0].reason


def test_M9_T3_class_vars_private_attributes_and_aliases():
    result = run(('m.py', '''from typing import ClassVar

from pydantic import BaseModel, Field


class Q(BaseModel):
    kind: ClassVar[str] = "q"
    _cache: dict = {}
    region: str = Field(alias="regionCode")


def f(q: Q) -> int:
    return 1
'''))
    q = param(result, 'f', 'q')
    assert list(q['properties']) == ['regionCode']
    assert q['required'] == ['regionCode']


def test_M9_T3_a_class_with_too_many_fields_is_skipped():
    fields = '\n'.join(f'    f{i}: int' for i in range(600))
    result = run(('m.py', f'''from pydantic import BaseModel


class Big(BaseModel):
{fields}


def f(b: Big) -> int:
    return 1
'''))
    assert result.definitions == []
    assert 'more than 500 fields' in result.skipped[0].reason
