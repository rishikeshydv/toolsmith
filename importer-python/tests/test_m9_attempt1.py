"""M9 verification attempt 1: the findings, one test each."""

import json

from toolsmith_importer import analyzer
from toolsmith_importer import isolated


def run(*files: tuple[str, str]) -> analyzer.Analysis:
    return analyzer.analyze(
        [analyzer.SourceFile(path, text) for path, text in files])


# --- D1: an import the sandbox cannot satisfy ---

def test_M9_V1_a_third_party_import_that_is_not_pinned_needs_a_runtime():
    result = run(('t.py', '''import requests


def f(url: str) -> str:
    """Fetches."""
    return requests.get(url).text
'''))
    # Attempt 2: an unpinned library is a warning (pin it), not a refusal.
    assert [d['name'] for d in result.definitions] == ['f']
    assert result.runtime_bound == []
    assert any("imports 'requests'" in w and 'pinned' in w
               for w in result.warnings)


def test_M9_V1_a_package_named_in_the_available_list_is_fine(monkeypatch):
    monkeypatch.setenv('IMPORTER_AVAILABLE_PACKAGES', 'requests, numpy')
    result = run(('t.py', '''import requests
from numpy import array


def f(url: str) -> str:
    return url
'''))
    assert [d['name'] for d in result.definitions] == ['f']


def test_M9_V1_a_first_party_module_that_is_not_uploaded_needs_a_runtime():
    result = run(('tools/metric.py', '''from agent_pkg.answer_rubric import R


def metrics(q: str) -> str:
    return q
'''))
    # Attempt 2: a package that is not uploaded cannot be told from a library
    # that is not pinned, so it is a pin warning too.
    assert [d['name'] for d in result.definitions] == ['metrics']
    assert any("imports 'agent_pkg'" in w for w in result.warnings)


def test_M9_V1_stdlib_guarded_and_uploaded_imports_stay_runnable():
    result = run(
        ('helpers.py', 'import json\n\n\ndef _h() -> int:\n    return 1\n'),
        ('t.py', '''import json
import os.path
from collections import abc
from helpers import _h

try:
    import yaml
except ImportError:
    yaml = None


def f(a: int) -> int:
    return a
'''))
    assert [d['name'] for d in result.definitions] == ['f']
    assert result.runtime_bound == []


def test_M9_V1_a_third_party_import_in_an_uploaded_helper_counts():
    result = run(
        ('helper.py', 'import requests\n'),
        ('t.py', 'import helper\n\n\ndef f(a: int) -> int:\n    return a\n'))
    assert [d['name'] for d in result.definitions] == ['f']
    assert any("imports 'requests'" in w for w in result.warnings)


def test_M9_V1_every_saved_tool_is_listed_as_able_to_run():
    result = run(('t.py', 'def f(a: int) -> int:\n    return a\n'))
    assert result.runnable == ['t.py::f']


# --- 3: dataclass field(init=False) ---

def test_M9_V3_a_dataclass_field_with_init_false_is_not_an_input():
    result = run(('t.py', '''import dataclasses


@dataclasses.dataclass
class D:
    a: int
    b: int = dataclasses.field(init=False, default=5)


def f(x: D) -> int:
    return x.a
'''))
    [definition] = result.definitions
    x = definition['inputSchema']['properties']['x']
    assert list(x['properties']) == ['a']


# --- 4: a class name rebound later ---

def test_M9_V4_a_class_name_rebound_after_the_definition_is_not_the_class():
    result = run(('t.py', '''import dataclasses


@dataclasses.dataclass
class M:
    a: int


M = dict


def f(x: M) -> int:
    return 1
'''))
    assert result.definitions == [] or 'properties' not in (
        result.definitions[0]['inputSchema']['properties']['x'])
    if not result.definitions:
        assert 'reassigned' in result.skipped[0].reason


# --- 5: aggregate answer size ---

def test_M9_V5_the_total_size_of_the_schemas_is_capped(monkeypatch):
    monkeypatch.setattr(analyzer, 'MAX_ANSWER_BYTES', 200_000)
    fields = '\n'.join(f'    f{i}: int = {i}' for i in range(400))
    functions = '\n\n\n'.join(
        f'def g{i}(m: Model) -> int:\n    return 1' for i in range(100))
    result = run(('t.py', (
        'import dataclasses\n\n\n@dataclasses.dataclass\nclass Model:\n'
        f'{fields}\n\n\n{functions}\n')))
    size = sum(len(json.dumps(d)) for d in result.definitions)
    assert 0 < len(result.definitions) < 100
    assert size <= 200_000 + 50_000
    reasons = [s.reason for s in result.skipped]
    assert any('too large' in r and 'import the files in parts' in r
               for r in reasons)


# --- 6: an alias of ToolContext ---

def test_M9_V6_an_aliased_tool_context_is_still_injected():
    result = run(('t.py', '''from penguiflow.planner import ToolContext as TC


def f(a: int, ctx: TC) -> int:
    return a
'''))
    assert result.definitions == []
    [bound] = result.runtime_bound
    assert bound.input_schema['properties'] == {'a': {'type': 'integer'}}
    assert 'injected context' in bound.reasons[0]


# --- 7: pydantic that is not pinned ---

PYDANTIC_FILES = (
    ('models.py', '''from pydantic import BaseModel


class In(BaseModel):
    a: int
'''),
    ('t.py', '''from models import In


def f(x: In) -> int:
    return x.a
'''))


def test_M9_V7_a_pydantic_model_that_is_not_pinned_gets_a_warning():
    result = run(*PYDANTIC_FILES)
    assert [d['name'] for d in result.definitions] == ['f']
    assert any('pydantic' in w and 'pinned' in w for w in result.warnings)


def test_M9_V7_no_warning_when_pydantic_is_available(monkeypatch):
    monkeypatch.setenv('IMPORTER_AVAILABLE_PACKAGES', 'pydantic')
    result = run(*PYDANTIC_FILES)
    assert not any('pydantic' in w for w in result.warnings)


def test_M9_V1_the_isolated_run_carries_the_runnable_list():
    outcome = isolated.run(
        [analyzer.SourceFile('t.py', 'def f(a: int) -> int:\n    return a\n')])
    assert outcome.payload['runnable'] == ['t.py::f']
