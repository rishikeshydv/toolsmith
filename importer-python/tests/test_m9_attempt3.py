"""M9 verification attempt 3: the leftovers, one test each."""

import pytest

from toolsmith_importer import analyzer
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


@pytest.fixture(autouse=True)
def _no_env_packages(monkeypatch):
    monkeypatch.delenv('IMPORTER_AVAILABLE_PACKAGES', raising=False)


# --- 1: star imports ---

def test_M9_X1_a_star_import_of_a_library_gets_the_pin_warning():
    result = run(('a.py', func('from requests import *')))
    assert names(result) == ['f']
    assert ("a.py::f: imports 'requests', which must be pinned in the "
            "server's requirements to run") in result.warnings
    assert result.runnable == []


def test_M9_X1_a_star_import_of_a_pinned_library_is_clean():
    result = run(('a.py', func('from requests import *')),
                 requirements=('requests==2.31',))
    assert result.warnings == []
    assert result.runnable == ['a.py::f']


def test_M9_X1_a_star_import_of_an_uploaded_module_is_followed():
    result = run(('b.py', 'import numpy\n'),
                 ('a.py', func('from b import *')))
    assert ("a.py::f: imports 'numpy', which must be pinned in the "
            "server's requirements to run") in result.warnings


def test_M9_X1_a_star_import_of_a_missing_relative_module_is_missing():
    result = run(('p/a.py', func('from .nothere import *')))
    assert result.definitions == []
    assert "imports '.nothere'" in result.runtime_bound[0].reasons[0]


def test_M9_X1_a_star_import_of_an_uploaded_folder_is_local():
    result = run(('pkg/b.py', 'X = 1\n'), ('a.py', func('from pkg import *')))
    assert names(result) == ['f']
    assert result.runnable == ['a.py::f']


# --- 2: a relative import above the top package ---

def test_M9_X2_a_relative_import_above_the_top_package_is_runtime_bound():
    result = run(('b.py', 'def g():\n    return 1\n'),
                 ('p/a.py', func('from ..b import g')))
    assert 'f' not in names(result)
    [bound] = [b for b in result.runtime_bound if b.item.startswith('p/a')]
    assert ('attempted relative import beyond top-level package'
            in bound.reasons[0])
    assert "'..b'" in bound.reasons[0]


def test_M9_X2_a_relative_import_inside_the_package_is_fine():
    result = run(('p/b.py', 'def g():\n    return 1\n'),
                 ('p/a.py', func('from .b import g')))
    assert 'f' in names(result)


def test_M9_X2_one_dot_less_than_the_depth_is_fine():
    result = run(('b.py', 'X = 1\n'), ('p/__init__.py', ''),
                 ('p/q/a.py', func('from ... import b')))
    assert 'f' not in names(result)
    result = run(('p/b.py', 'X = 1\n'), ('p/q/a.py', func('from .. import b')))
    assert 'f' in names(result)


# --- 3: agent frameworks match exactly ---

@pytest.mark.parametrize('library', [
    'agents_utils', 'autogen_helpers', 'crewai_tools_extra',
    'langchain_myown', 'agentiv_internal_x', 'penguiflow_extras'])
def test_M9_X3_a_name_that_only_starts_like_a_framework_is_a_library(
        library):
    result = run(('a.py', func(f'import {library}')))
    assert names(result) == ['f']
    assert result.runtime_bound == []
    assert f"imports '{library}', which must be pinned" in ' '.join(
        result.warnings)


@pytest.mark.parametrize('library', [
    'agents', 'langchain_core', 'langchain_community', 'autogen_agentchat',
    'autogen_ext', 'penguiflow_a2a', 'agentiv_common', 'llama_index'])
def test_M9_X3_documented_framework_packages_still_match(library):
    assert packages.is_agent_framework(library)


def test_M9_X3_the_check_ignores_case_and_nothing_else():
    assert packages.is_agent_framework('LangGraph')
    assert not packages.is_agent_framework('agents_utils')


# --- 4: a first-party package that was not uploaded ---

def test_M9_X4_a_missing_own_package_is_not_told_to_be_pinned():
    result = run(
        ('src/campaign_performance_agent/tools/a.py',
         func('from campaign_performance_agent.answer_rubric import x')))
    assert result.definitions == []
    [bound] = result.runtime_bound
    assert ("imports 'campaign_performance_agent.answer_rubric', a module of "
            'your own project that is not in the upload') in (
                bound.reasons[0])
    assert 'pinned' not in ' '.join(result.warnings)


def test_M9_X4_the_same_top_package_as_the_upload_counts_as_own():
    result = run(('pkg/a.py', func('from pkg.c import g')))
    [bound] = result.runtime_bound
    assert 'a module of your own project' in bound.reasons[0]


def test_M9_X4_a_real_library_is_still_told_to_be_pinned():
    result = run(
        ('src/campaign_performance_agent/tools/a.py', func('import numpy')))
    assert names(result) == ['f']
    assert "imports 'numpy', which must be pinned" in ' '.join(
        result.warnings)


def test_M9_X4_a_folder_that_only_shares_a_librarys_name_is_a_library():
    result = run(('tools/yaml/x.py', 'X = 1\n'), ('a.py', func('import yaml')))
    assert names(result) == ['f']
    assert "imports 'yaml', which must be pinned" in ' '.join(result.warnings)


# --- 5: reading pins ---

@pytest.mark.parametrize('line, expected', [
    ('pyzmq==25', 'zmq'),
    ('python-multipart', 'multipart'),
    ('protobuf>=4', 'google'),
    ('psycopg2-binary', 'psycopg2'),
    ('attrs', 'attr'),
    ('PyJWT[crypto]', 'jwt'),
    ('python-dateutil', 'dateutil'),
    ('msgpack', 'msgpack'),
    ('ruamel.yaml', 'ruamel'),
    ('pycryptodome', 'Crypto'),
    ('lxml', 'lxml'),
    ('uvloop', 'uvloop'),
    ('websockets', 'websockets'),
    ('git+https://github.com/o/r.git#egg=mylib', 'mylib'),
    ('git+https://github.com/o/r.git@v1#egg=my-lib&subdirectory=x', 'my_lib'),
    ('mylib @ https://example.com/mylib-1.0.whl', 'mylib'),
    ('mylib @ git+https://github.com/o/r.git', 'mylib'),
    ('-e git+https://github.com/o/r.git#egg=editable_lib', 'editable_lib'),
    ('--editable ./local#egg=localpkg', 'localpkg'),
])
def test_M9_X5_pin_lines_map_to_import_names(line, expected):
    assert expected.lower() in packages.import_names([line])


@pytest.mark.parametrize('line', [
    '-r base.txt', '--requirement base.txt', '-e .', 'git+https://x/y.git',
    'https://example.com/numpy-1.whl', '# comment', '--index-url https://x'])
def test_M9_X5_lines_without_a_name_give_nothing(line):
    assert packages.import_names([line]) == frozenset()


def test_M9_X5_a_pin_given_as_a_url_makes_the_library_available():
    result = run(('a.py', func('import mylib')),
                 requirements=('git+https://x/y.git#egg=mylib',))
    assert result.runnable == ['a.py::f']


# --- 6: field(**{...}) ---

def test_M9_X6_a_field_call_with_double_star_arguments_is_unsupported():
    model = ('import dataclasses\n\n\n@dataclasses.dataclass\nclass M:\n'
             '    x: int = dataclasses.field(**{"init": False})\n')
    result = run(('m.py', model),
                 ('a.py', 'from m import M\n\n\ndef f(m: M) -> int:\n'
                          '    """Doc."""\n    return 1\n'))
    assert 'f' not in names(result)
    assert any('**' in s.reason for s in result.skipped)
