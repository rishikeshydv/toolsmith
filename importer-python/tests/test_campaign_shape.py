"""M9-D2/D3: a package shaped like a real agent: model classes in one file,
tools in another, one tool that needs the agent's runtime and one that does
not."""

import pathlib

from toolsmith_importer import analyzer

PACKAGES = pathlib.Path(__file__).resolve().parents[2] / 'fixtures' / (
    'python-packages')


def load() -> list[analyzer.SourceFile]:
    return [
        analyzer.SourceFile(str(p.relative_to(PACKAGES)), p.read_text())
        for p in sorted((PACKAGES / 'campaign_shape').rglob('*.py'))]


def test_M9_D2_the_runtime_bound_tool_gets_its_real_schema_and_a_verdict():
    result = analyzer.analyze(load())
    [bound] = result.runtime_bound
    assert bound.item.endswith('aggregate_report.py::aggregate_report')
    args = bound.input_schema['properties']['args']
    assert list(args['properties']) == [
        'group_by', 'metrics', 'filters', 'limit']
    assert args['properties']['filters']['items']['required'] == [
        'field', 'value']
    assert list(bound.input_schema['properties']) == ['args']
    skipped = [s for s in result.skipped if s.item == bound.item]
    assert skipped[0].reason.startswith(
        "needs a runtime: takes the injected context 'ctx: ToolContext'")
    assert "MCP" in skipped[0].reason


def test_M9_D3_the_self_contained_tool_with_a_model_input_is_created():
    result = analyzer.analyze(load())
    [slug] = [d for d in result.definitions if d['name'] == 'slug_for']
    args = slug['inputSchema']['properties']['args']
    assert args['required'] == ['title']
    assert args['properties']['max_length'] == {
        'type': 'integer', 'default': 40}
    assert slug['description'].startswith('Turns a title into a lowercase')
    assert slug['source'] == {
        'kind': 'python',
        'file': 'campaign_shape/tools/slugs.py',
        'function': 'slug_for'}
