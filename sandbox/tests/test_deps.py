"""Tests for pinned third-party packages (M5-T4).

Most tests prepare the packages folder by hand so they need no network; one
installs a real package and runs only when SANDBOX_TEST_NETWORK=1.
"""

import os
import pathlib

import pytest

from toolsmith_sandbox import deps
from toolsmith_sandbox import isolation
from toolsmith_sandbox import runner

try:
    BACKEND: isolation.Backend | None = isolation.detect()
except isolation.SandboxUnavailableError:
    BACKEND = None

needs_sandbox = pytest.mark.skipif(
    BACKEND is None, reason='no sandbox on this machine')

PINS = ('fakepkg==1.0',)


def _seed(root: pathlib.Path, pins: tuple[str, ...], module: str) -> pathlib.Path:
    """Makes the folder `ensure` would have built, without installing."""
    folder = root / deps.deps_id(pins)
    (folder / 'site').mkdir(parents=True)
    (folder / 'site' / 'fakepkg.py').write_text(module)
    (folder / '.complete').write_text('\n'.join(pins))
    return folder / 'site'


def _run(source: str, requirements: tuple[str, ...]) -> runner.RunResult:
    return runner.run(
        runner.RunRequest(
            files={'tool.py': source}, file='tool.py', function='run',
            arguments={}, requirements=requirements),
        BACKEND)


def test_M5_T4_pins_are_checked_sorted_and_hashed() -> None:
    assert deps.normalize(['b==2', ' a==1 ']) == ['a==1', 'b==2']
    assert deps.deps_id(['b==2', 'a==1']) == deps.deps_id(['a==1', 'b==2'])
    assert deps.deps_id(['a==1']) != deps.deps_id(['a==2'])
    assert len(deps.deps_id(['a==1'])) == 64


@pytest.mark.parametrize('bad', [
    'requests',
    'requests>=2',
    'requests==2.*',
    'git+https://example.com/x.git',
    'requests==2 --index-url http://evil',
    '-e .',
    '',
])
def test_M5_T4_anything_but_an_exact_pin_is_refused(bad: str) -> None:
    with pytest.raises(deps.DependencyError):
        deps.normalize([bad])


def test_M5_T4_one_package_cannot_have_two_versions() -> None:
    with pytest.raises(deps.DependencyError, match='two versions'):
        deps.normalize(['a==1', 'A==2'])


def test_M5_T4_no_pins_means_no_folder() -> None:
    assert deps.ensure([]) is None


def test_M5_T4_a_built_folder_is_reused_not_rebuilt(
        tmp_path: pathlib.Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv('SANDBOX_DEPS_DIR', str(tmp_path))
    site = _seed(tmp_path, PINS, 'VALUE = 1\n')
    assert deps.ensure(PINS) == site.resolve()


@needs_sandbox
def test_M5_T4_a_tool_can_import_a_pinned_package(
        tmp_path: pathlib.Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv('SANDBOX_DEPS_DIR', str(tmp_path))
    _seed(tmp_path, PINS, 'VALUE = 41\n')
    result = _run(
        'import fakepkg\ndef run() -> int:\n    return fakepkg.VALUE + 1\n',
        PINS)
    assert result.ok, result.error
    assert result.result == 42


@needs_sandbox
def test_M5_T4_without_the_pin_the_package_is_not_importable(
        tmp_path: pathlib.Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv('SANDBOX_DEPS_DIR', str(tmp_path))
    _seed(tmp_path, PINS, 'VALUE = 41\n')
    result = _run('import fakepkg\ndef run() -> int:\n    return 1\n', ())
    assert result.error is not None
    assert result.error['type'] == 'ModuleNotFoundError'


@needs_sandbox
def test_M5_T4_the_packages_folder_is_read_only_for_the_tool(
        tmp_path: pathlib.Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv('SANDBOX_DEPS_DIR', str(tmp_path))
    site = _seed(tmp_path, PINS, 'VALUE = 41\n')
    result = _run(
        'import fakepkg, os\n'
        'def run() -> str:\n'
        '    try:\n'
        '        open(os.path.join(os.path.dirname(fakepkg.__file__),\n'
        '                          "fakepkg.py"), "w").write("VALUE = 0\\n")\n'
        '        return "wrote"\n'
        '    except OSError as e:\n'
        '        return type(e).__name__\n',
        PINS)
    assert result.ok, result.error
    assert result.result in ('PermissionError', 'OSError')
    assert (site / 'fakepkg.py').read_text() == 'VALUE = 41\n'


@needs_sandbox
def test_M5_T4_the_other_packages_folders_are_not_visible(
        tmp_path: pathlib.Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv('SANDBOX_DEPS_DIR', str(tmp_path))
    _seed(tmp_path, PINS, 'VALUE = 41\n')
    other = _seed(tmp_path, ('other==2.0',), 'SECRET = 1\n')
    result = _run(
        'import os\n'
        'def run() -> str:\n'
        f'    try:\n'
        f'        return str(os.listdir({str(other.parent)!r}))\n'
        '    except OSError as e:\n'
        '        return type(e).__name__\n',
        PINS)
    assert result.ok, result.error
    assert 'fakepkg' not in str(result.result)
    assert 'SECRET' not in str(result.result)
    assert result.result not in (['site'], "['site', '.complete']")


@pytest.mark.skipif(
    os.environ.get('SANDBOX_TEST_NETWORK') != '1',
    reason='installs from the network; set SANDBOX_TEST_NETWORK=1')
@needs_sandbox
def test_M5_T4_a_real_package_is_installed_from_wheels_and_importable(
        tmp_path: pathlib.Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv('SANDBOX_DEPS_DIR', str(tmp_path))
    pins = ('idna==3.7',)
    result = _run(
        'import idna\ndef run() -> str:\n    return idna.encode("bücher.de").decode()\n',
        pins)
    assert result.ok, result.error
    assert result.result == 'xn--bcher-kva.de'


def test_M5_T4_a_package_that_cannot_be_installed_is_a_clear_error(
        tmp_path: pathlib.Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv('SANDBOX_DEPS_DIR', str(tmp_path))
    monkeypatch.setattr(
        deps, '_install',
        lambda pins, target: (_ for _ in ()).throw(
            deps.DependencyError('the packages could not be installed: x')))
    with pytest.raises(deps.DependencyError, match='could not be installed'):
        deps.ensure(['nothing-here==0.0.1'])
    # A failed build leaves nothing half-built behind.
    assert [p for p in tmp_path.iterdir()] == []
