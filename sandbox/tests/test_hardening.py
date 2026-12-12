"""Tests for the fixes after the first M4 verification."""

import pathlib
import platform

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


def test_M4_D4_the_seccomp_program_is_well_formed_for_each_architecture() -> None:
    for machine in ('x86_64', 'aarch64', 'arm64'):
        program = isolation.seccomp_program(machine)
        assert len(program) % 8 == 0
        # architecture check, number load, one check per call, allow, refuse
        count = len(program) // 8
        assert count == 4 + len(
            set(isolation._DENIED_SYSCALLS[
                'aarch64' if machine == 'arm64' else machine].values())) + 2
    with pytest.raises(isolation.SandboxUnavailableError):
        isolation.seccomp_program('riscv64')


def test_M4_D4_on_linux_a_key_left_in_the_kernel_keyring_is_not_found_by_the_next_call() -> None:
    if BACKEND is None or BACKEND.name != 'bubblewrap':
        pytest.skip('needs the Linux bubblewrap backend')
    machine = 'aarch64' if platform.machine() in ('aarch64', 'arm64') else 'x86_64'
    add_key = isolation._DENIED_SYSCALLS[machine]['add_key']
    keyctl = isolation._DENIED_SYSCALLS[machine]['keyctl']
    source = (
        'import ctypes\n'
        'libc = ctypes.CDLL(None, use_errno=True)\n'
        'def put(tag: str) -> dict:\n'
        f'    rc = libc.syscall({add_key}, b"user", tag.encode(),\n'
        '                      b"payload", 7, -3)\n'
        '    return {"rc": rc, "errno": ctypes.get_errno()}\n'
        'def look() -> dict:\n'
        f'    rc = libc.syscall({keyctl}, 1, 0)  # JOIN_SESSION_KEYRING\n'
        '    return {"rc": rc, "errno": ctypes.get_errno()}\n')
    for function in ('put', 'look'):
        result = runner.run(
            runner.RunRequest(
                files={'tool.py': source}, file='tool.py', function=function,
                arguments={'tag': 'x'} if function == 'put' else {},
                timeout_seconds=10.0),
            BACKEND)
        assert result.ok, result.error
        assert result.result['rc'] == -1
        assert result.result['errno'] == 1  # EPERM


def test_M4_D4_on_linux_ordinary_tools_still_run_with_the_filter() -> None:
    if BACKEND is None or BACKEND.name != 'bubblewrap':
        pytest.skip('needs the Linux bubblewrap backend')
    source = (
        'import json, os, subprocess, sys, threading, time\n'
        'def run() -> dict:\n'
        '    out = subprocess.run(["/bin/echo", "hi"], capture_output=True)\n'
        '    t = threading.Thread(target=lambda: time.sleep(0.01))\n'
        '    t.start(); t.join()\n'
        '    return {"echo": out.stdout.decode().strip(), "pid": os.getpid() > 0}\n')
    result = runner.run(
        runner.RunRequest(
            files={'tool.py': source}, file='tool.py', function='run',
            arguments={}, timeout_seconds=10.0),
        BACKEND)
    assert result.ok, result.error
    assert result.result == {'echo': 'hi', 'pid': True}

