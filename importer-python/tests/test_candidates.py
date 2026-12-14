"""M7-T1: the analysis hands over the skipped functions a model may suggest."""

from toolsmith_importer import analyzer


def run(source: str, path: str = 'mod.py') -> analyzer.Analysis:
    return analyzer.analyze([analyzer.SourceFile(path, source)])


def by_item(result: analyzer.Analysis) -> dict[str, analyzer.Candidate]:
    return {c.item: c for c in result.candidates}


def test_M7_T1_private_function_is_a_candidate_with_derived_parameters():
    result = run(
        'import os\n'
        'from typing import Optional\n\n'
        'def _read_note(name: str, limit: int = 10,'
        ' tag: Optional[str] = None) -> str:\n'
        '    """Reads a note."""\n'
        '    return name\n')
    assert result.definitions == []
    candidate = by_item(result)['mod.py::_read_note']
    assert candidate.kind == 'private'
    assert candidate.unknown == []
    draft = candidate.draft
    assert draft['name'] == 'read_note'
    assert draft['source'] == {
        'kind': 'python', 'file': 'mod.py', 'function': '_read_note'}
    assert draft['inputSchema']['required'] == ['name']
    assert set(draft['inputSchema']['properties']) == {
        'name', 'limit', 'tag'}
    assert draft['inputSchema']['properties']['limit']['default'] == 10
    assert 'def _read_note' in candidate.source
    assert 'import os' in candidate.imports
    assert 'from typing import Optional' in candidate.imports


def test_M7_T1_skip_report_is_unchanged_for_a_candidate():
    result = run('def _helper(x: int) -> int:\n    return x\n')
    assert [(s.item, s.reason) for s in result.skipped] == [
        ('mod.py::_helper', 'private (name starts with an underscore)')]


def test_M7_T1_unannotated_parameter_makes_a_candidate_that_needs_a_type():
    result = run(
        'def fetch(url, retries: int = 3):\n'
        '    return url\n')
    candidate = by_item(result)['mod.py::fetch']
    assert candidate.kind == 'unmapped'
    assert candidate.unknown == ['url']
    assert candidate.draft['name'] == 'fetch'
    assert 'url' in candidate.draft['inputSchema']['properties']
    assert candidate.draft['inputSchema']['required'] == ['url']
    assert [s.reason for s in result.skipped] == [
        "parameter 'url' has no type hint"]


def test_M7_T1_unsupported_type_makes_a_candidate_that_needs_a_type():
    result = run(
        'import socket\n\n'
        'def probe(conn: socket.socket, port: int):\n'
        '    return port\n')
    candidate = by_item(result)['mod.py::probe']
    assert candidate.unknown == ['conn']


def test_M7_T1_only_two_skip_reasons_are_rescued():
    result = run(
        'import os\n'
        '__all__ = ["listed", "_listed_private"]\n\n'
        'def listed(a: int) -> int:\n    return a\n\n'
        'def not_listed(a: int) -> int:\n    return a\n\n'
        'def _listed_private(a: int) -> int:\n    return a\n\n'
        'def star(*args):\n    return args\n\n'
        'def kw(**kwargs):\n    return kwargs\n\n'
        'class C:\n    def method(self, a: int) -> int:\n        return a\n\n'
        'def outer():\n    def inner(a: int) -> int:\n        return a\n')
    assert by_item(result) == {}


def test_M7_T1_private_name_not_in_all_is_not_rescued():
    result = run(
        '__all__ = ["a"]\n\n'
        'def a(x: int) -> int:\n    return x\n\n'
        'def _b(x: int) -> int:\n    return x\n')
    assert by_item(result) == {}


def test_M7_T1_clashing_tool_name_is_not_a_candidate():
    result = run(
        'def helper(x: int) -> int:\n    return x\n\n'
        'def _helper(x: int) -> int:\n    return x\n\n'
        'def __helper(x: int) -> int:\n    return x\n')
    assert [d['name'] for d in result.definitions] == ['helper']
    assert by_item(result) == {}


def test_M7_T1_two_private_names_with_one_stripped_name_give_one_candidate():
    result = run(
        'def _same(x: int) -> int:\n    return x\n\n'
        'def __same(x: int) -> int:\n    return x\n')
    assert [c.item for c in result.candidates] == ['mod.py::_same']


def test_M7_T1_name_that_is_not_usable_after_stripping_is_not_a_candidate():
    result = run('def _1abc(x: int) -> int:\n    return x\n')
    assert by_item(result) == {}


def test_M7_T1_very_long_function_is_not_a_candidate():
    body = '    x = 1\n' * 4000
    result = run(f'def _big(a: int) -> int:\n{body}    return a\n')
    assert by_item(result) == {}


def test_M7_T1_definitions_are_identical_with_candidates_present():
    plain = run('def a(x: int) -> int:\n    return x\n')
    mixed = run(
        'def a(x: int) -> int:\n    return x\n\n'
        'def _b(x: int) -> int:\n    return x\n')
    assert mixed.definitions == plain.definitions
