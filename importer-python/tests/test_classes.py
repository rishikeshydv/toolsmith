"""M9: class types used as parameters become input schemas."""

from typing import Any

from toolsmith_importer import analyzer

PYDANTIC = '''from pydantic import BaseModel, Field


class ReportInput(BaseModel):
    """What the report needs."""

    region: str
    days: int = 7
    include_totals: bool = True
    tags: list[str] = Field(default_factory=list)
    note: str | None = None


def report(args: ReportInput) -> dict:
    """Builds the report."""
    return {}
'''


def run(*files: tuple[str, str]) -> analyzer.Analysis:
    return analyzer.analyze(
        [analyzer.SourceFile(path, text) for path, text in files])


def tool(result: analyzer.Analysis, name: str) -> dict[str, Any]:
    [found] = [d for d in result.definitions if d['name'] == name]
    return found


def test_M9_T3_a_pydantic_model_parameter_becomes_an_object_schema():
    result = run(('r.py', PYDANTIC))
    assert result.skipped == []
    schema = tool(result, 'report')['inputSchema']
    assert schema['required'] == ['args']
    args = schema['properties']['args']
    assert args['type'] == 'object'
    assert args['description'] == 'What the report needs.'
    assert args['required'] == ['region']
    props = args['properties']
    assert props['region'] == {'type': 'string'}
    assert props['days'] == {'type': 'integer', 'default': 7}
    assert props['include_totals'] == {'type': 'boolean', 'default': True}
    assert props['tags'] == {'type': 'array', 'items': {'type': 'string'}}
    assert props['note']['default'] is None
    assert {'type': 'null'} in props['note']['anyOf']


def test_M9_T3_field_descriptions_and_defaults_come_from_field_calls():
    result = run(('r.py', '''from pydantic import BaseModel, Field


class Q(BaseModel):
    limit: int = Field(50, description="How many rows.")
    name: str = Field(..., description="The name.")
    other: str = Field(default="x")


def f(q: Q) -> int:
    return 1
'''))
    props = tool(result, 'f')['inputSchema']['properties']['q']
    assert props['required'] == ['name']
    assert props['properties']['limit'] == {
        'type': 'integer', 'default': 50, 'description': 'How many rows.'}
    assert props['properties']['name'] == {
        'type': 'string', 'description': 'The name.'}
    assert props['properties']['other'] == {
        'type': 'string', 'default': 'x'}


def test_M9_T3_the_parameter_default_and_description_still_apply():
    result = run(('r.py', '''from pydantic import BaseModel


class Q(BaseModel):
    a: int


def f(q: Q) -> int:
    """Does f.

    Args:
        q: The query.
    """
    return 1
'''))
    prop = tool(result, 'f')['inputSchema']['properties']['q']
    assert prop['description'] == 'The query.'


def test_M9_T3_a_class_that_is_not_a_known_kind_is_still_unsupported():
    result = run(('r.py', '''class Plain:
    def __init__(self, a):
        self.a = a


def f(p: Plain) -> int:
    return 1
'''))
    assert result.definitions == []
    assert "parameter 'p' has an unsupported type (Plain)" in [
        s.reason for s in result.skipped]


def test_M9_T3_a_class_that_is_not_in_the_upload_is_still_unsupported():
    result = run(('r.py', '''from elsewhere import Missing


def f(m: Missing) -> int:
    return 1
'''))
    assert result.definitions == []
    assert result.skipped[0].reason.startswith(
        "parameter 'm' has an unsupported")


def test_M9_T3_the_class_body_is_never_executed():
    # A class body that would raise or run code if it were executed.
    result = run(('r.py', '''from pydantic import BaseModel


class Q(BaseModel):
    a: int
    boom = 1 / 0
    open("/etc/passwd")


def f(q: Q) -> int:
    return 1
'''))
    assert [d['name'] for d in result.definitions] == ['f']
