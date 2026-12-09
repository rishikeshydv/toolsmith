"""Tests for the fixes after the first M4 verification."""

import pathlib

import pytest

from toolsmith_sandbox import isolation
from toolsmith_sandbox import runner

try:
    BACKEND: isolation.Backend | None = isolation.detect()
except isolation.SandboxUnavailableError:
    BACKEND = None

needs_sandbox = pytest.mark.skipif(
    BACKEND is None, reason='no sandbox on this machine')


@needs_sandbox
def test_M4_D4_a_file_the_system_profile_would_allow_cannot_be_written(
        tmp_path: pathlib.Path) -> None:
    # Apple's base profile allows writing any file named .CFUserTextEncoding.
    target = tmp_path / '.CFUserTextEncoding'
    target.write_text('ORIGINAL')
    source = (
        'def run(path: str) -> str:\n'
        '    try:\n'
        '        open(path, "r+").write("PWNED")\n'
        '        return "wrote"\n'
        '    except OSError as e:\n'
        '        return type(e).__name__\n')
    result = runner.run(
        runner.RunRequest(
            files={'tool.py': source}, file='tool.py', function='run',
            arguments={'path': str(target)}, timeout_seconds=10.0),
        BACKEND)
    assert result.ok, result.error
    # macOS refuses the write; bubblewrap does not show the host's /tmp at all.
    assert result.result in ('PermissionError', 'FileNotFoundError')
    assert target.read_text() == 'ORIGINAL'


def test_M4_D4_the_macos_backend_is_refused_without_the_development_flag(
        monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(isolation.sys, 'platform', 'darwin')
    monkeypatch.setattr(
        isolation.pathlib.Path, 'exists', lambda self: True)
    monkeypatch.delenv(isolation.DEV_MACOS_VARIABLE, raising=False)
    with pytest.raises(
            isolation.SandboxUnavailableError, match='development'):
        isolation.detect()
    monkeypatch.setenv(isolation.DEV_MACOS_VARIABLE, '1')
    assert isolation.detect().name == 'seatbelt'
