"""M9: injected parameters and the "needs a runtime" verdict."""

import pytest

from toolsmith_importer import analyzer

CONTEXT = 'from penguiflow.planner import ToolContext\n'


def run(*files: tuple[str, str]) -> analyzer.Analysis:
    return analyzer.analyze(
        [analyzer.SourceFile(path, text) for path, text in files])


def test_M9_T2_an_injected_parameter_with_a_default_is_left_out(
        monkeypatch):
    monkeypatch.setenv('IMPORTER_AVAILABLE_PACKAGES', 'penguiflow')
    result = run(('t.py', CONTEXT + '''

def f(a: int, ctx: ToolContext | None = None) -> int:
    return a
'''))
    [definition] = result.definitions
    assert list(definition['inputSchema']['properties']) == ['a']
    assert result.runtime_bound == []


def test_M9_T2_a_parameter_named_ctx_with_another_type_is_an_input():
    result = run(('t.py', '''def f(a: int, ctx: int) -> int:
    return a
'''))
    [definition] = result.definitions
    assert list(definition['inputSchema']['properties']) == ['a', 'ctx']


def test_M9_T2_the_list_of_injected_types_can_be_extended(monkeypatch):
    monkeypatch.setenv('IMPORTER_INJECTED_TYPES', 'MyContext, Other')
    monkeypatch.setenv('IMPORTER_AVAILABLE_PACKAGES', 'lib')
    result = run(('t.py', '''from lib import MyContext


def f(a: int, c: MyContext | None = None) -> int:
    return a
'''))
    [definition] = result.definitions
    assert list(definition['inputSchema']['properties']) == ['a']


def test_M9_T1_an_injected_parameter_without_a_default_needs_a_runtime():
    result = run(('t.py', CONTEXT + '''

def f(a: int, ctx: ToolContext) -> int:
    """Adds one."""
    return a
'''))
    assert result.definitions == []
    [skipped] = result.skipped
    assert skipped.item == 't.py::f'
    assert skipped.reason.startswith(
        "needs a runtime: takes the injected context 'ctx: ToolContext'")
    assert 'MCP' in skipped.reason
    [bound] = result.runtime_bound
    assert bound.item == 't.py::f'
    assert bound.input_schema['properties'] == {'a': {'type': 'integer'}}
    assert bound.description == 'Adds one.'
    assert result.candidates == []


def test_M9_T1_the_class_schema_is_kept_for_a_runtime_bound_function():
    result = run(
        ('pkg/models.py', '''from pydantic import BaseModel


class Q(BaseModel):
    region: str
'''),
        ('pkg/t.py', CONTEXT + '''from .models import Q


def f(args: Q, ctx: ToolContext) -> dict:
    return {}
'''))
    assert result.definitions == []
    [bound] = result.runtime_bound
    args = bound.input_schema['properties']['args']
    assert args['required'] == ['region']
    assert list(bound.input_schema['properties']) == ['args']


def test_M9_T1_a_missing_model_and_a_context_are_both_reported():
    result = run(('pkg/t.py', CONTEXT + '''from ..models import Q


def f(args: Q, ctx: ToolContext) -> dict:
    return {}
'''))
    [skipped] = result.skipped
    assert "unsupported type (Q: imported from '..models'" in skipped.reason
    assert "also needs a runtime: takes the injected context" in (
        skipped.reason)
    assert result.candidates == []


def test_M9_T1_an_import_of_a_file_that_was_not_uploaded_needs_a_runtime():
    result = run(('pkg/t.py', '''from .helpers import tidy


def f(a: int) -> int:
    return tidy(a)
'''), ('pkg/other.py', 'x = 1\n'))
    assert result.definitions == []
    [skipped] = [s for s in result.skipped if s.item == 'pkg/t.py::f']
    assert "imports '.helpers', which is not in the upload" in skipped.reason


def test_M9_T1_an_import_of_an_uploaded_file_is_fine():
    result = run(
        ('pkg/helpers.py', 'def tidy(a):\n    return a\n'),
        ('pkg/t.py', '''from .helpers import tidy
from . import helpers


def f(a: int) -> int:
    return tidy(a)
'''))
    assert [d['name'] for d in result.definitions] == ['f']


def test_M9_T1_the_standard_library_and_available_libraries_are_not_judged(
        monkeypatch):
    monkeypatch.setenv(
        'IMPORTER_AVAILABLE_PACKAGES', 'requests, pandas, elsewhere')
    result = run(('t.py', '''import os
import requests
from pandas import DataFrame
from elsewhere import thing


def f(a: int) -> int:
    return a
'''))
    assert [d['name'] for d in result.definitions] == ['f']
    assert result.runtime_bound == []


def test_M9_T1_a_private_function_with_a_context_is_not_a_candidate():
    result = run(('t.py', CONTEXT + '''

def _helper(a: int, ctx: ToolContext) -> int:
    return a
'''))
    assert result.candidates == []
    assert result.runtime_bound == []


@pytest.mark.parametrize('layout', ['flat', 'namespace'])
def test_M9_T1_a_package_without_an_init_file_is_still_found(layout):
    prefix = '' if layout == 'flat' else 'src/'
    result = run(
        (prefix + 'pkg/models.py', 'class Q:\n    pass\n'),
        (prefix + 'pkg/t.py', '''from pkg import models


def f(a: int) -> int:
    return a
'''))
    if layout == 'flat':
        assert [d['name'] for d in result.definitions] == ['f']
    else:
        # The sandbox puts only the top of the upload on the import path, so
        # `pkg` below `src/` is not found there.
        assert result.definitions == []
        assert "imports 'pkg" in result.runtime_bound[0].reasons[0]
