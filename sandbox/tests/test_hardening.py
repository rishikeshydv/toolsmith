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


def test_M4_D4_a_result_that_is_a_folder_is_an_error_result_not_a_worker_error() -> None:
    if BACKEND is None:
        pytest.skip('no sandbox on this machine')
    source = (
        'import os\n'
        'def run() -> int:\n'
        '    os.mkdir("result.json")\n'
        '    os._exit(0)\n')
    result = runner.run(
        runner.RunRequest(
            files={'tool.py': source}, file='tool.py', function='run',
            arguments={}, timeout_seconds=10.0),
        BACKEND)
    assert result.ok is False


def test_M4_D4_on_linux_the_tool_has_no_capabilities_and_cannot_remount() -> None:
    if BACKEND is None or BACKEND.name != 'bubblewrap':
        pytest.skip('needs the Linux bubblewrap backend')
    source = (
        'import ctypes, os\n'
        'def run() -> dict:\n'
        '    caps = [l for l in open("/proc/self/status")\n'
        '            if l.startswith("CapEff")][0].split()[1]\n'
        '    libc = ctypes.CDLL(None, use_errno=True)\n'
        '    # MS_REMOUNT | MS_BIND on the read-only Python install\n'
        '    prefix = os.path.dirname(os.__file__)\n'
        '    rc = libc.mount(None, prefix.encode(), None, 32 | 4096, None)\n'
        '    return {"caps": caps, "uid": os.getuid(),\n'
        '            "remount": rc, "errno": ctypes.get_errno()}\n')
    result = runner.run(
        runner.RunRequest(
            files={'tool.py': source}, file='tool.py', function='run',
            arguments={}, timeout_seconds=10.0),
        BACKEND)
    assert result.ok, result.error
    assert int(result.result['caps'], 16) == 0
    assert result.result['uid'] != 0
    assert result.result['remount'] != 0  # refused


def test_M4_D4_a_root_worker_is_refused_on_linux(
        monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(isolation.sys, 'platform', 'linux')
    monkeypatch.setattr(isolation.os, 'geteuid', lambda: 0)
    monkeypatch.setattr(
        isolation.shutil, 'which', lambda name: '/usr/bin/bwrap')
    with pytest.raises(isolation.SandboxUnavailableError, match='root'):
        isolation.detect()
    monkeypatch.setattr(isolation.os, 'geteuid', lambda: 10001)
    assert isolation.detect().name == 'bubblewrap'


def test_M4_D4_on_linux_kernel_settings_cannot_be_written() -> None:
    if BACKEND is None or BACKEND.name != 'bubblewrap':
        pytest.skip('needs the Linux bubblewrap backend')
    source = (
        'def run() -> dict:\n'
        '    out = {}\n'
        '    for path in ("/proc/sys/kernel/core_pattern",\n'
        '                 "/proc/sys/kernel/modprobe",\n'
        '                 "/proc/sys/kernel/hostname"):\n'
        '        try:\n'
        '            with open(path) as f:\n'
        '                current = f.read()\n'
        '            with open(path, "w") as f:\n'
        '                f.write(current)  # the same value: harmless if it works\n'
        '            out[path] = "WROTE"\n'
        '        except OSError as e:\n'
        '            out[path] = type(e).__name__\n'
        '    return out\n')
    result = runner.run(
        runner.RunRequest(
            files={'tool.py': source}, file='tool.py', function='run',
            arguments={}, timeout_seconds=10.0),
        BACKEND)
    assert result.ok, result.error
    assert 'WROTE' not in result.result.values()
