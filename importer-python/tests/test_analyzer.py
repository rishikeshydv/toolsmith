import json
import pathlib

import pytest

from toolsmith_importer import analyzer

FIXTURES = pathlib.Path(__file__).resolve().parents[2] / 'fixtures' / 'python'


def load(*names: str) -> list[analyzer.SourceFile]:
    return [
        analyzer.SourceFile(n, (FIXTURES / n).read_text()) for n in names]


def tool_names(result: analyzer.Analysis) -> list[str]:
    return [d['name'] for d in result.definitions]


# What each fixture should produce, written by hand from reading the file.
EXPECTED_TOOLS = {
    'text_utils.py': ['slugify', 'word_count', 'top_words', 'fetch_title'],
    'scheduling.py': [
        'days_between', 'next_weekday', 'export_calendar',
        'schedule_meeting', 'parse_ics'],
    'inventory.py': ['restock', 'price_with_tax'],
}
EXPECTED_SKIPPED = {
    'text_utils.py': {
        'text_utils.py::truncate': 'no type hint',
        'text_utils.py::_normalise': 'private',
        'text_utils.py::join_all': '*args',
        'text_utils.py::TextStats.summary': 'methods',
    },
    'scheduling.py': {},
    'inventory.py': {
        'inventory.py::audit_log': '__all__',
        'inventory.py::describe': '__all__',
    },
}


@pytest.mark.parametrize('name', sorted(EXPECTED_TOOLS))
def test_M2_D2_every_typed_public_function_becomes_a_tool(name: str) -> None:
    result = analyzer.analyze(load(name))
    assert tool_names(result) == EXPECTED_TOOLS[name]
    for d in result.definitions:
        assert d['inputSchema']['type'] == 'object'
        assert d['executionType'] == 'python'
        assert d['authRef'] is None
        assert d['source'] == {
            'kind': 'python', 'file': name, 'function': d['name']}


def test_M2_D2_all_fixtures_together() -> None:
    result = analyzer.analyze(load(*EXPECTED_TOOLS))
    assert sorted(tool_names(result)) == sorted(
        n for names in EXPECTED_TOOLS.values() for n in names)


def test_M2_D2_slugify_matches_the_source_by_hand() -> None:
    result = analyzer.analyze(load('text_utils.py'))
    slugify = result.definitions[0]
    assert slugify['description'] == 'Turn a title into a URL-friendly slug.'
    assert slugify['inputSchema'] == {
        'type': 'object',
        'properties': {
            'text': {
                'type': 'string',
                'description': 'The title to convert.',
            },
            'separator': {
                'type': 'string',
                'default': '-',
                'description': 'Character placed between words.',
            },
            'max_length': {
                'anyOf': [{'type': 'integer'}, {'type': 'null'}],
                'default': None,
                'description': 'Cut the slug to this many characters, if '
                               'given.',
            },
        },
        'required': ['text'],
    }


def test_M2_D2_other_type_hints_map_correctly() -> None:
    by_name = {
        d['name']: d['inputSchema']['properties']
        for d in analyzer.analyze(load('scheduling.py')).definitions}
    assert by_name['days_between']['start'] == {
        'type': 'string', 'format': 'date'}
    assert by_name['next_weekday']['weekday']['enum'] == [
        'mon', 'tue', 'wed', 'thu', 'fri']
    assert by_name['export_calendar']['events'] == {
        'type': 'array',
        'items': {'type': 'object', 'additionalProperties': {
            'type': 'string'}},
        'description': 'Each event as a mapping of field name to text.',
    }
    assert by_name['export_calendar']['destination'] == {
        'type': 'string', 'description': 'File to write.'}
    assert by_name['schedule_meeting']['attendees']['anyOf'][0] == {
        'type': 'array', 'items': {'type': 'string'}}


def test_M2_D2_required_means_no_default() -> None:
    result = analyzer.analyze(load('inventory.py'))
    restock, price = result.definitions
    assert restock['inputSchema']['required'] == ['sku', 'quantity']
    assert price['inputSchema']['required'] == ['price']
    assert price['inputSchema']['properties']['rate']['default'] == 0.2


@pytest.mark.parametrize('name', sorted(EXPECTED_SKIPPED))
def test_M2_D4_every_skipped_function_is_listed_with_a_reason(
        name: str) -> None:
    result = analyzer.analyze(load(name))
    got = {s.item: s.reason for s in result.skipped}
    assert set(got) == set(EXPECTED_SKIPPED[name])
    for item, fragment in EXPECTED_SKIPPED[name].items():
        assert fragment in got[item], (item, got[item])
    assert all(s.reason for s in result.skipped)


def test_M2_D4_tools_plus_skips_account_for_every_function() -> None:
    # Functions and methods counted by hand per fixture:
    # text_utils 4 tools + 4 skipped, scheduling 5 + 0, inventory 2 + 2.
    for name, total in (('text_utils.py', 8), ('scheduling.py', 5),
                        ('inventory.py', 4)):
        result = analyzer.analyze(load(name))
        assert len(result.definitions) + len(result.skipped) == total


def test_M2_D4_cross_file_name_clash_is_reported() -> None:
    a = analyzer.SourceFile('a.py', 'def parse(x: int) -> int:\n  return x\n')
    b = analyzer.SourceFile('b.py', 'def parse(y: str) -> str:\n  return y\n')
    result = analyzer.analyze([a, b])
    assert tool_names(result) == ['parse']
    assert result.definitions[0]['source']['file'] == 'a.py'
    assert [s.item for s in result.skipped] == ['b.py::parse']
    assert 'a.py::parse' in result.skipped[0].reason


def test_M2_D4_redefined_function_keeps_only_the_last() -> None:
    src = ('def f(x: int) -> int:\n  return x\n\n'
           'def f(x: str) -> str:\n  return x\n')
    result = analyzer.analyze([analyzer.SourceFile('r.py', src)])
    props = result.definitions[0]['inputSchema']['properties']
    assert props['x'] == {'type': 'string'}
    assert 'defined again later' in result.skipped[0].reason


def test_M2_D4_functions_in_conditional_blocks_are_listed() -> None:
    src = ('import sys\nif sys.platform == "win32":\n'
           '  def only_windows(x: int) -> int:\n    return x\n')
    result = analyzer.analyze([analyzer.SourceFile('c.py', src)])
    assert result.definitions == []
    assert [s.item for s in result.skipped] == ['c.py::only_windows']


def test_M2_D2_missing_docstring_warns_and_still_imports() -> None:
    src = 'def go(x: int) -> int:\n  return x\n'
    result = analyzer.analyze([analyzer.SourceFile('g.py', src)])
    assert result.definitions[0]['description'] == 'Calls go.'
    assert any('no docstring' in w for w in result.warnings)


def test_M2_D2_default_none_makes_the_type_nullable() -> None:
    src = 'def f(x: int = None) -> int:\n  return 1\n'
    result = analyzer.analyze([analyzer.SourceFile('n.py', src)])
    assert result.definitions[0]['inputSchema']['properties']['x'] == {
        'anyOf': [{'type': 'integer'}, {'type': 'null'}], 'default': None}


def test_M2_D2_code_is_never_executed() -> None:
    src = ("raise SystemExit('this must not run')\n"
           "def f(x: int) -> int:\n  return x\n")
    result = analyzer.analyze([analyzer.SourceFile('boom.py', src)])
    assert tool_names(result) == ['f']


def test_M2_D3_syntax_error_reports_file_line_column() -> None:
    bad = analyzer.SourceFile('bad.py', 'def f(:\n  pass\n')
    with pytest.raises(analyzer.SourceError) as caught:
        analyzer.analyze([bad])
    (issue,) = caught.value.issues
    assert issue.file == 'bad.py'
    assert issue.line == 1
    assert issue.column > 0
    assert issue.message


def test_M2_D3_one_bad_file_means_no_result_for_any_file() -> None:
    good = load('inventory.py')[0]
    bad1 = analyzer.SourceFile('bad1.py', 'x = (\n')
    bad2 = analyzer.SourceFile('bad2.py', 'def f(:\n')
    with pytest.raises(analyzer.SourceError) as caught:
        analyzer.analyze([good, bad1, bad2])
    assert [i.file for i in caught.value.issues] == ['bad1.py', 'bad2.py']


def test_M2_D3_null_bytes_are_reported_not_crashed() -> None:
    bad = analyzer.SourceFile('nul.py', 'x = 1\x00\n')
    with pytest.raises(analyzer.SourceError) as caught:
        analyzer.analyze([bad])
    assert caught.value.issues[0].file == 'nul.py'


def analyze_source(source: str, path: str = 's.py') -> analyzer.Analysis:
    return analyzer.analyze([analyzer.SourceFile(path, source)])


def test_M2_D2_bytes_travel_as_base64_text() -> None:
    result = analyze_source('def f(raw: bytes) -> int:\n  return 1\n')
    assert result.definitions[0]['inputSchema']['properties']['raw'] == {
        'type': 'string', 'contentEncoding': 'base64'}


def test_M2_D4_types_with_no_json_form_are_skipped_with_the_type_named(
) -> None:
    src = ('from typing import Callable\n'
           'class Thing:\n  pass\n'
           'def a(handler: Callable[[], None]) -> None:\n  pass\n'
           'def b(thing: Thing) -> None:\n  pass\n')
    result = analyze_source(src)
    assert result.definitions == []
    reasons = {s.item: s.reason for s in result.skipped}
    assert 'Callable' in reasons['s.py::a']
    assert 'Thing' in reasons['s.py::b']


def test_M2_D2_infinite_float_default_does_not_break_json() -> None:
    result = analyze_source('def f(x: float = 1e999) -> float:\n  return x\n')
    # The default is not a plain JSON value, so it is left out, not crashed on.
    assert 'default' not in result.definitions[0]['inputSchema'][
        'properties']['x']
    json.dumps(result.definitions, allow_nan=False)


def test_M2_D4_functions_in_match_and_try_star_blocks_are_listed() -> None:
    src = (
        'import sys\n'
        'match sys.platform:\n'
        '    case "linux":\n'
        '        def in_match(x: int) -> int:\n            return x\n'
        'try:\n    pass\n'
        'except* ValueError:\n'
        '    def in_trystar(x: int) -> int:\n        return x\n'
        'async def ok(x: int) -> int:\n    return x\n')
    result = analyze_source(src)
    assert tool_names(result) == ['ok']
    assert {s.item for s in result.skipped} == {
        's.py::in_match', 's.py::in_trystar'}
    assert all('block' in s.reason for s in result.skipped)


def test_M2_D4_methods_of_nested_classes_and_inner_functions_are_listed(
) -> None:
    src = (
        'class Outer:\n'
        '    def method(self) -> None:\n        pass\n'
        '    class Inner:\n'
        '        def inner_method(self) -> None:\n            pass\n'
        'def top(x: int) -> int:\n'
        '    def helper(y: int) -> int:\n        return y\n'
        '    return helper(x)\n')
    result = analyze_source(src)
    assert tool_names(result) == ['top']
    reasons = {s.item: s.reason for s in result.skipped}
    assert set(reasons) == {
        's.py::Outer.method', 's.py::Outer.Inner.inner_method',
        's.py::top.helper'}
    assert 'methods' in reasons['s.py::Outer.Inner.inner_method']
    assert 'another function' in reasons['s.py::top.helper']


def test_M2_D3_nul_character_in_a_docstring_is_reported_with_its_place(
) -> None:
    src = ('def fine(x: int) -> int:\n  return x\n\n'
           'def bad(x: int) -> int:\n  """Has a NUL: \\x00 inside."""\n'
           '  return x\n')
    with pytest.raises(analyzer.SourceError) as caught:
        analyze_source(src)
    (issue,) = caught.value.issues
    assert (issue.file, issue.line) == ('s.py', 4)
    assert 'NUL' in issue.message
    assert 'bad' in issue.message


def test_M2_D3_unpaired_surrogate_in_a_docstring_is_reported_with_its_place(
) -> None:
    src = ("def bad(x: int) -> int:\n  '''Broken \\udc80 escape.'''\n"
           '  return x\n')
    with pytest.raises(analyzer.SourceError) as caught:
        analyze_source(src)
    (issue,) = caught.value.issues
    assert (issue.file, issue.line) == ('s.py', 1)
    assert 'surrogate' in issue.message


@pytest.mark.parametrize('annotation', [
    'Literal[1e999]',
    'Literal["a\\ud800b"]',
    'Literal[0x' + 'f' * 4000 + ']',
    'Literal[2 ** 60]',
])
def test_M2_D4_literals_json_cannot_carry_exactly_are_skipped_with_a_reason(
        annotation: str) -> None:
    src = (f'from typing import Literal\n'
           f'def f(x: {annotation}) -> int:\n  return 1\n')
    try:
        result = analyze_source(src)
    except analyzer.SourceError:
        return  # Also acceptable: refused with a place to fix.
    assert result.definitions == []
    assert 'Literal' in result.skipped[0].reason
    assert len(result.skipped[0].reason) < 400


def test_M2_D2_defaults_json_cannot_carry_exactly_are_left_out() -> None:
    src = ('def f(a: str = "\\ud800", b: int = 123456789012345678901234567890,'
           ' c: float = 1e999) -> int:\n  return 1\n')
    result = analyze_source(src)
    props = result.definitions[0]['inputSchema']['properties']
    assert all('default' not in p for p in props.values())
    json.dumps(result.definitions, allow_nan=False)


def test_M2_D2_the_empty_tuple_type_is_an_array_that_must_be_empty() -> None:
    result = analyze_source('def f(x: tuple[()]) -> int:\n  return 1\n')
    assert result.definitions[0]['inputSchema']['properties']['x'] == {
        'type': 'array', 'maxItems': 0}


def test_M2_D4_an_absurdly_nested_type_hint_is_skipped_not_a_crash() -> None:
    src = 'def f(x: ' + ' | '.join(['int'] * 3000) + ') -> int:\n  return 1\n'
    result = analyze_source(src)
    assert result.definitions == []
    assert 'too deeply' in result.skipped[0].reason


def test_M2_D2_a_file_with_a_byte_order_mark_is_read() -> None:
    result = analyze_source('﻿def f(x: int) -> int:\n  return x\n')
    assert tool_names(result) == ['f']


def test_M2_D4_names_in_all_that_are_not_functions_are_listed() -> None:
    src = ('__all__ = ["real", "sq", "Widget", "missing"]\n'
           'sq = lambda x: x\n'
           'class Widget:\n    pass\n'
           'def real(x: int) -> int:\n    return x\n')
    result = analyze_source(src)
    assert tool_names(result) == ['real']
    assert {s.item for s in result.skipped} == {
        's.py::sq', 's.py::Widget', 's.py::missing'}
    assert all('__all__' in s.reason for s in result.skipped)


def test_M2_D3_nul_character_in_a_literal_is_reported() -> None:
    src = ('from typing import Literal\n'
           'def f(x: Literal["a\\x00b"]) -> int:\n  return 1\n')
    with pytest.raises(analyzer.SourceError):
        analyze_source(src)


def _analyze(source: str) -> analyzer.Analysis:
    return analyzer.analyze([analyzer.SourceFile('m.py', source)])


def test_M2_D4_all_follows_what_python_does() -> None:
    src = (
        'def a(x: int) -> int: ...\n'
        'def b(x: int) -> int: ...\n'
        'def c(x: int) -> int: ...\n'
        'def d(x: int) -> int: ...\n'
        '__all__ = ["a"]\n'
        '__all__ += ["b"]\n'
        '__all__.extend(["c"])\n'
        '__all__.append("d")\n')
    assert tool_names(_analyze(src)) == ['a', 'b', 'c', 'd']


def test_M2_D4_the_last_all_assignment_wins() -> None:
    src = (
        'def a(x: int) -> int: ...\n'
        'def b(x: int) -> int: ...\n'
        '__all__ = ["a"]\n'
        '__all__ = ["b"]\n')
    assert tool_names(_analyze(src)) == ['b']


def test_M2_D4_an_annotated_all_is_read() -> None:
    src = (
        'def a(x: int) -> int: ...\n'
        'def b(x: int) -> int: ...\n'
        '__all__: list[str] = ["a"]\n')
    assert tool_names(_analyze(src)) == ['a']


def test_M2_D3_a_huge_whitespace_line_in_args_is_fast() -> None:
    import time
    doc = 'Args:\n    x' + ' ' * 400_000 + 'y\n'
    src = f'def f(x: int) -> int:\n    """Does it.\n\n    {doc}    """\n'
    start = time.monotonic()
    _analyze(src)
    assert time.monotonic() - start < 2


def test_M2_D4_an_unusable_default_is_reported() -> None:
    result = _analyze('def f(x: str = "\\ud800") -> str: ...\n')
    assert any('default of x' in w for w in result.warnings)
