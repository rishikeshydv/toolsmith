"""M9 verification attempt 2: the findings, one test each."""

import pytest
from fastapi import testclient

from toolsmith_importer import analyzer
from toolsmith_importer import api
from toolsmith_importer import isolated
from toolsmith_importer import packages


def run(*files: tuple[str, str],
        requirements: tuple[str, ...] = ()) -> analyzer.Analysis:
    return analyzer.analyze(
        [analyzer.SourceFile(path, text) for path, text in files],
        requirements)


def names(result: analyzer.Analysis) -> list[str]:
    return [d['name'] for d in result.definitions]


def func(imports: str, name: str = 'f') -> str:
    return (f'{imports}\n\n\ndef {name}(a: int) -> int:\n'
            '    """Doc."""\n    return a\n')


# --- 1: the server's pins are the available packages ---

def test_M9_W1_pip_names_map_to_import_names():
    found = packages.import_names([
        'PyYAML==6.0', 'scikit-learn>=1.2', 'Pillow==10.0',
        'opencv-python==4.9', 'numpy==1.26.0', 'requests[socks]>=2; '
        'python_version>"3"', '-r other.txt', 'git+https://x/y.git'])
    assert {'yaml', 'sklearn', 'PIL'.lower(), 'cv2', 'numpy',
            'requests'} <= found
    assert 'other' not in found


def test_M9_W1_a_pinned_package_is_available_by_its_import_name():
    result = run(('t.py', func('import yaml\nimport numpy as np\n'
                               'from PIL import Image')),
                 requirements=('PyYAML==6.0', 'numpy==1.26.0',
                               'Pillow==10.0'))
    assert names(result) == ['f']
    assert result.runtime_bound == []
    assert not [w for w in result.warnings if 'pinned' in w]
    assert result.runnable == ['t.py::f']


def test_M9_W1_an_unlisted_library_is_saved_with_a_warning(monkeypatch):
    monkeypatch.delenv('IMPORTER_AVAILABLE_PACKAGES', raising=False)
    result = run(('t.py', func('import numpy')))
    assert names(result) == ['f']
    assert result.runtime_bound == []
    assert ("t.py::f: imports 'numpy', which must be pinned in the server's "
            'requirements to run') in result.warnings
    assert result.runnable == []


def test_M9_W1_the_env_list_is_still_added_to_the_pins(monkeypatch):
    monkeypatch.setenv('IMPORTER_AVAILABLE_PACKAGES', 'numpy')
    result = run(('t.py', func('import numpy\nimport yaml')),
                 requirements=('PyYAML==6.0',))
    assert result.warnings == []
    assert result.runnable == ['t.py::f']


@pytest.mark.parametrize('library', [
    'penguiflow', 'penguiflow_a2a', 'langchain_core', 'langgraph', 'crewai',
    'autogen_core', 'llama_index', 'pydantic_ai', 'agents'])
def test_M9_W1_an_agent_framework_stays_runtime_bound(library):
    result = run(('t.py', func(f'import {library}')))
    assert result.definitions == []
    [bound] = result.runtime_bound
    assert f"imports '{library}'" in bound.reasons[0]
    assert 'agent framework' in bound.reasons[0]
    assert bound.input_schema['properties'] == {'a': {'type': 'integer'}}


def test_M9_W1_a_first_party_module_missing_from_the_upload_is_bound():
    result = run(('pkg/t.py', func('from ..services import s')))
    [bound] = result.runtime_bound
    assert "imports '..services', which is not in the upload" in (
        bound.reasons[0])


# --- 2: src layout ---

SRC = (
    ('src/pkg/__init__.py', ''),
    ('src/pkg/b.py', 'def _g():\n    return 1\n'),
    ('src/pkg/a.py', 'from pkg.b import _g\n\n\ndef run(a: int) -> int:\n'
                     '    return _g()\n'))


def test_M9_W2_a_src_layout_absolute_import_is_not_reported_runnable():
    result = run(*SRC)
    assert 'run' not in names(result)
    [bound] = [b for b in result.runtime_bound if b.item.endswith('::run')]
    assert "imports 'pkg.b'" in bound.reasons[0]
    assert 'src/pkg/b.py' in bound.reasons[0]
    assert result.runnable == []


def test_M9_W2_the_same_files_with_the_folder_at_the_top_run():
    result = run(*[(p.removeprefix('src/'), c) for p, c in SRC])
    assert 'run' in names(result)
    assert result.runnable == ['pkg/a.py::run']


def test_M9_W2_a_relative_import_in_a_src_layout_still_runs():
    result = run(
        ('src/pkg/b.py', 'def _g():\n    return 1\n'),
        ('src/pkg/a.py', 'from .b import _g\n\n\ndef run(a: int) -> int:\n'
                         '    return _g()\n'))
    assert 'run' in names(result)


# --- 3: a folder named like a library ---

def test_M9_W3_a_folder_named_like_a_library_does_not_hide_it(monkeypatch):
    monkeypatch.delenv('IMPORTER_AVAILABLE_PACKAGES', raising=False)
    result = run(('tools/yaml/x.py', 'X = 1\n'),
                 ('a.py', func('import yaml')))
    assert names(result) == ['f']
    assert "a.py::f: imports 'yaml', which must be pinned in the server's " in (
        ' '.join(result.warnings))
    assert result.runnable == []


def test_M9_W3_a_pinned_library_is_found_beside_such_a_folder():
    result = run(('tools/yaml/x.py', 'X = 1\n'),
                 ('a.py', func('import yaml')),
                 requirements=('PyYAML==6.0',))
    assert result.runnable == ['a.py::f']


# --- 4: imports the analysis cannot see ---

@pytest.mark.parametrize('body, where', [
    ('    import requests\n    return a\n', 'inside the function'),
    ('    try:\n        import requests\n    except ImportError:\n'
     '        pass\n    return a\n', 'inside the function'),
    ('    requests = __import__("requests")\n    return a\n',
     'with __import__'),
    ('    import importlib\n'
     '    requests = importlib.import_module("requests")\n    return a\n',
     'with importlib'),
])
def test_M9_W4_hidden_imports_are_a_warning_not_a_refusal(body, where):
    result = run(('t.py', f'def f(a: int) -> int:\n{body}'),
                 requirements=())
    assert names(result) == ['f']
    [warning] = [w for w in result.warnings if 'may fail at run time' in w]
    assert warning.startswith(
        "t.py::f: may fail at run time: imports 'requests' ")
    assert where in warning
    assert result.runnable == []


def test_M9_W4_a_guarded_top_level_import_is_a_warning():
    result = run(('t.py', '''try:
    import requests
except ImportError:
    requests = None


def f(a: int) -> int:
    return a
'''))
    assert names(result) == ['f']
    assert any("may fail at run time: imports 'requests' under try/if"
               in w for w in result.warnings)
    assert result.runnable == []


def test_M9_W4_a_hidden_import_of_a_pinned_or_standard_module_is_fine():
    source = ('def f(a: int) -> int:\n    """Doc."""\n    import json\n'
              '    import numpy\n    return a\n')
    result = run(('t.py', source), requirements=('numpy==1',))
    assert result.warnings == []
    assert result.runnable == ['t.py::f']


def test_M9_W4_a_computed_import_name_is_a_warning():
    result = run(('t.py', 'def f(a: int, m: str) -> int:\n'
                          '    __import__(m)\n    return a\n'))
    assert any('may fail at run time: imports a module chosen at run time'
               in w for w in result.warnings)


# --- 5: low items ---

def test_M9_W5_a_second_import_with_the_same_name_does_not_hide_the_first():
    result = run(('t.py', func('import requests\nfrom os import path '
                               'as requests')))
    assert any("imports 'requests'" in w for w in result.warnings)


def test_M9_W5_a_missing_relative_import_in_a_helper_is_followed():
    result = run(
        ('b.py', 'from .nothere import q\n\n\ndef g():\n    return q\n'),
        ('a.py', 'from b import g\n\n\ndef f(a: int) -> int:\n'
                 '    return _g()\n'))
    [bound] = [b for b in result.runtime_bound if b.item == 'a.py::f']
    assert "imports '.nothere'" in bound.reasons[0]
    assert "'b.py'" in bound.reasons[0]


CLASS = '''import dataclasses


@dataclasses.dataclass
class M:
    a: int


'''


@pytest.mark.parametrize('rebind', [
    'from json import JSONDecoder as M\n',
    'for M in range(3):\n    pass\n',
    'M, other = dict, 1\n',
    'import json as M\n',
])
def test_M9_W5_other_ways_of_rebinding_a_class_name_are_seen(rebind):
    result = run(('t.py', CLASS + rebind + '''

def f(x: M) -> int:
    return 1
'''))
    assert result.definitions == []
    assert 'reassigned' in result.skipped[0].reason


def test_M9_W5_a_dataclass_without_an_init_is_not_described():
    result = run(('t.py', '''import dataclasses


@dataclasses.dataclass(init=False)
class M:
    a: int


def f(x: M) -> int:
    return 1
'''))
    assert result.definitions == []
    assert 'init=False' in result.skipped[0].reason


def test_M9_W5_the_pydantic_warning_needs_a_saved_tool():
    result = run(
        ('models.py', 'from pydantic import BaseModel\n\n\n'
                      'class In(BaseModel):\n    a: int\n'),
        ('t.py', 'from penguiflow.planner import ToolContext\n'
                 'from models import In\n\n\n'
                 'def f(x: In, ctx: ToolContext) -> int:\n    return 1\n'))
    assert result.definitions == []
    assert not any('pydantic' in w for w in result.warnings)


def test_M9_W5_a_saved_pydantic_tool_warns_that_it_needs_pinning():
    result = run(
        ('models.py', 'from pydantic import BaseModel\n\n\n'
                      'class In(BaseModel):\n    a: int\n'),
        ('t.py', 'from models import In\n\n\n'
                 'def f(x: In) -> int:\n    return 1\n'))
    assert names(result) == ['f']
    assert any("imports 'pydantic'" in w and 'pinned' in w
               for w in result.warnings)


# --- the request carries the pins ---

def test_M9_W1_the_isolated_run_takes_requirements():
    outcome = isolated.run(
        [analyzer.SourceFile('t.py', func('import numpy'))],
        ['numpy==1.26.0'])
    assert outcome.payload['runnable'] == ['t.py::f']


def test_M9_W1_the_api_takes_requirements(monkeypatch):
    monkeypatch.delenv('IMPORTER_TOKEN', raising=False)
    monkeypatch.delenv('IMPORTER_AVAILABLE_PACKAGES', raising=False)
    client = testclient.TestClient(api.create_app())
    files = [{'path': 't.py', 'content': func('import numpy')}]
    without = client.post('/v1/analyze', json={'files': files}).json()
    assert without['runnable'] == []
    with_pin = client.post('/v1/analyze', json={
        'files': files, 'requirements': ['numpy==1.26.0']}).json()
    assert with_pin['runnable'] == ['t.py::f']
    bad = client.post('/v1/analyze', json={
        'files': files, 'requirements': 'numpy'})
    assert bad.status_code == 400
