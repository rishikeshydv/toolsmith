"""M9: class-typed parameters and results, run under the real sandbox.

Like the other runner tests these run real processes and are skipped, never
faked, when the machine has no supported sandbox.
"""

import pathlib
from typing import Any

import pytest

from toolsmith_sandbox import isolation
from toolsmith_sandbox import runner

try:
    BACKEND: isolation.Backend | None = isolation.detect()
except isolation.SandboxUnavailableError:
    BACKEND = None

needs_sandbox = pytest.mark.skipif(
    BACKEND is None, reason='no sandbox on this machine')


def call(
        source: str,
        arguments: dict[str, Any] | None = None,
) -> runner.RunResult:
    return runner.run(
        runner.RunRequest(
            files={'tool.py': source}, file='tool.py', function='run',
            arguments=arguments or {}, timeout_seconds=10.0),
        BACKEND)


CLASSES = '''
from __future__ import annotations

import dataclasses
import enum
import typing


class Color(enum.Enum):
    RED = "red"
    BLUE = "blue"


@dataclasses.dataclass
class Item:
    name: str
    qty: int = 1


@dataclasses.dataclass
class Order:
    region: str
    items: list[Item] = dataclasses.field(default_factory=list)
    color: Color = Color.RED
    note: typing.Optional[str] = None


class Point(typing.NamedTuple):
    x: int
    y: int = 0


class Opts(typing.TypedDict):
    verbose: bool
'''


@needs_sandbox
def test_M9_T3_a_dataclass_parameter_is_built_from_json() -> None:
    result = call(
        CLASSES + '''
def run(order: Order) -> dict:
    return {
        "type": type(order).__name__,
        "region": order.region,
        "first": type(order.items[0]).__name__,
        "qty": order.items[0].qty,
        "color": type(order.color).__name__,
        "note": order.note,
    }
''',
        arguments={'order': {
            'region': 'eu', 'items': [{'name': 'a'}], 'color': 'blue'}})
    assert result.ok, result.error
    assert result.result == {
        'type': 'Order', 'region': 'eu', 'first': 'Item', 'qty': 1,
        'color': 'Color', 'note': None}


@needs_sandbox
def test_M9_T3_namedtuple_enum_typeddict_and_optional_parameters() -> None:
    result = call(
        CLASSES + '''
def run(p: Point, c: Color, o: Opts, maybe: typing.Optional[Item] = None):
    return {
        "p": [type(p).__name__, p.x, p.y],
        "c": c.value,
        "o": o["verbose"],
        "maybe": None if maybe is None else maybe.name,
    }
''',
        arguments={'p': {'x': 3}, 'c': 'red', 'o': {'verbose': True},
                   'maybe': {'name': 'z'}})
    assert result.ok, result.error
    assert result.result == {
        'p': ['Point', 3, 0], 'c': 'red', 'o': True, 'maybe': 'z'}


@needs_sandbox
def test_M9_T3_a_model_with_validate_and_dump_methods_is_used() -> None:
    # Pydantic is not in the sandbox's standard library; a pinned package
    # provides the same two methods, which is all the harness relies on.
    result = call(
        '''
class Model:
    def __init__(self, a):
        self.a = a

    @classmethod
    def model_validate(cls, value):
        return cls(value["a"] * 2)

    def model_dump(self, mode="python"):
        return {"a": self.a, "mode": mode}


def run(m: Model) -> Model:
    return m
''',
        arguments={'m': {'a': 4}})
    assert result.ok, result.error
    assert result.result == {'a': 8, 'mode': 'json'}


@needs_sandbox
def test_M9_T3_dataclass_enum_and_tuple_results_become_json() -> None:
    result = call(
        CLASSES + '''
def run() -> dict:
    return {
        "order": Order("eu", [Item("a", 2)], Color.BLUE),
        "point": Point(1, 2),
        "color": Color.RED,
    }
''')
    assert result.ok, result.error
    assert result.result == {
        'order': {'region': 'eu', 'items': [{'name': 'a', 'qty': 2}],
                  'color': 'blue', 'note': None},
        'point': [1, 2],
        'color': 'red',
    }


@needs_sandbox
def test_M9_T3_a_value_of_the_wrong_shape_is_a_normal_error() -> None:
    result = call(
        CLASSES + '''
def run(order: Order) -> str:
    return order.region
''',
        arguments={'order': 'not an object'})
    assert not result.ok
    assert result.error is not None


@needs_sandbox
def test_M9_review_any_and_object_parameters_still_work() -> None:
    result = call(
        '''
from typing import Any


def run(x: Any, y: dict[str, Any] = None, z: list[Any] = None, w: object = 1):
    return [x, y, z, w]
''',
        arguments={'x': 1, 'y': {'a': 2}, 'z': [3], 'w': 'q'})
    assert result.ok, result.error
    assert result.result == [1, {'a': 2}, [3], 'q']


@needs_sandbox
def test_M9_review_a_scalar_becomes_the_enum_member_in_a_union() -> None:
    result = call(
        CLASSES + '''
def run(mode: str | Color, other: typing.Union[int, Color] = 1):
    return [type(mode).__name__, type(other).__name__]
''',
        arguments={'mode': 'red', 'other': 'blue'})
    assert result.ok, result.error
    assert result.result == ['Color', 'Color']


@needs_sandbox
def test_M9_review_one_unresolvable_hint_does_not_switch_coercion_off() -> None:
    result = call(
        CLASSES + '''
if typing.TYPE_CHECKING:
    from missing_module import Gone


def run(a: Gone, order: Order) -> str:
    return order.region
''',
        arguments={'a': 1, 'order': {'region': 'eu'}})
    assert result.ok, result.error
    assert result.result == 'eu'


@needs_sandbox
def test_M9_D3_a_package_with_a_relative_import_and_a_dataclass_input() -> None:
    root = pathlib.Path(__file__).resolve().parents[2] / 'fixtures' / (
        'python-packages')
    files = {
        str(p.relative_to(root)): p.read_text()
        for p in sorted((root / 'campaign_shape').rglob('*.py'))}
    result = runner.run(
        runner.RunRequest(
            files=files, file='campaign_shape/tools/slugs.py',
            function='slug_for',
            arguments={'args': {'title': 'Hello, World!', 'max_length': 8}},
            timeout_seconds=10.0),
        BACKEND)
    assert result.ok, result.error
    assert result.result == 'hello-wo'


@needs_sandbox
def test_M9_V2_abstract_collections_of_models_are_built_element_wise() -> None:
    result = call(
        CLASSES + '''
import collections.abc as cabc


def run(
    a: typing.Sequence[Item],
    b: typing.Mapping[str, Item],
    c: typing.Iterable[Item],
    d: cabc.Sequence[Item],
    e: cabc.Mapping[str, Item],
    f: typing.Collection[Item],
) -> list:
    return [
        a[0].name, b["k"].name, [i.name for i in c][0], d[0].name,
        e["k"].name, [i.name for i in f][0],
    ]
''',
        arguments={
            'a': [{'name': 'a'}], 'b': {'k': {'name': 'b'}},
            'c': [{'name': 'c'}], 'd': [{'name': 'd'}],
            'e': {'k': {'name': 'e'}}, 'f': [{'name': 'f'}]})
    assert result.ok, result.error
    assert result.result == ['a', 'b', 'c', 'd', 'e', 'f']
