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


def _filter(machine: str, number: int, arg0: int = 0,
            arch: int | None = None) -> int:
    """Runs the generated filter on one call and returns its verdict."""
    import struct

    program = isolation.seccomp_program(machine)
    audit = isolation._AUDIT_ARCH[
        'aarch64' if machine == 'arm64' else machine]
    data = {0: number, 4: audit if arch is None else arch, 16: arg0}
    accumulator = 0
    pc = 0
    count = len(program) // 8
    while pc < count:
        code, jt, jf, k = struct.unpack_from('=HBBI', program, pc * 8)
        pc += 1
        if code == 0x20:
            accumulator = data[k]
        elif code == 0x15:
            pc += jt if accumulator == k else jf
        elif code == 0x35:
            pc += jt if accumulator >= k else jf
        elif code == 0x45:
            pc += jt if accumulator & k else jf
        elif code == 0x06:
            return k
        else:
            raise AssertionError(f'unknown instruction {code:#x}')
    raise AssertionError('the filter ran off its end')


ALLOW = 0x7FFF0000
EPERM = 0x00050001
ENOSYS = 0x00050026
CALLS = {
    'x86_64': {'read': 0, 'write': 1, 'socket': 41, 'socketpair': 53,
               'clone': 56, 'add_key': 248, 'keyctl': 250, 'mount': 165},
    'aarch64': {'read': 63, 'write': 64, 'socket': 198, 'socketpair': 199,
                'clone': 220, 'add_key': 217, 'keyctl': 219, 'mount': 40},
}


@pytest.mark.parametrize('machine', ['x86_64', 'aarch64', 'arm64'])
def test_M4_D4_the_seccomp_filter_refuses_what_it_lists_and_allows_the_rest(
        machine: str) -> None:
    table = CALLS['aarch64' if machine == 'arm64' else machine]
    denied = isolation._SYSCALLS[
        'aarch64' if machine == 'arm64' else machine]['denied']
    for name, number in denied.items():
        assert _filter(machine, number) == EPERM, name
    # Every other number from 0 to 1023 that the filter does not single out
    # (clone, clone3, socket, socketpair) is allowed.
    special = {table['clone'], table['socket'], table['socketpair'], 435}
    for number in range(1024):
        if number in set(denied.values()) | special:
            continue
        if machine == 'x86_64' and number >= 0x40000000:
            continue
        assert _filter(machine, number) == ALLOW, number
    assert _filter(machine, table['read']) == ALLOW
    assert _filter(machine, table['write']) == ALLOW
    # Another architecture's numbers are refused.
    assert _filter(machine, table['read'], arch=0x40000003) == EPERM
    assert _filter(machine, table['read'], arch=0xC000003E ^ 0xC00000B7
                   ) == EPERM


@pytest.mark.parametrize('machine', ['x86_64', 'aarch64'])
def test_M4_D4_the_seccomp_filter_looks_at_sockets_and_clone(
        machine: str) -> None:
    table = CALLS[machine]
    for family, verdict in ((1, ALLOW), (2, ALLOW), (10, ALLOW),
                            (16, EPERM),   # AF_NETLINK
                            (17, EPERM),   # AF_PACKET
                            (38, EPERM),   # AF_ALG
                            (40, EPERM),   # AF_VSOCK
                            (0, EPERM), (255, EPERM)):
        assert _filter(machine, table['socket'], family) == verdict, family
        assert _filter(machine, table['socketpair'], family) == verdict, family
    plain = 0x00000100 | 0x00010000 | 0x00000800 | 0x00200000  # a thread
    assert _filter(machine, table['clone'], plain) == ALLOW
    for flag in (0x10000000, 0x40000000, 0x00020000, 0x20000000, 0x08000000,
                 0x04000000, 0x02000000, 0x00000080):
        assert _filter(machine, table['clone'], plain | flag) == EPERM, flag
    # clone3 hides its flags in memory: "not implemented", so libc uses clone.
    assert _filter(machine, 435) == ENOSYS


def test_M4_D4_the_seccomp_filter_refuses_the_x32_number_range() -> None:
    add_key = CALLS['x86_64']['add_key']
    keyctl = CALLS['x86_64']['keyctl']
    for number in (add_key, keyctl):
        assert _filter('x86_64', number | 0x40000000) == EPERM
    assert _filter('x86_64', 0x40000000) == EPERM


def test_M4_D4_the_seccomp_filter_names_an_unknown_architecture() -> None:
    with pytest.raises(isolation.SandboxUnavailableError):
        isolation.seccomp_program('riscv64')


def test_M4_D4_on_linux_a_key_left_in_the_kernel_keyring_is_not_found_by_the_next_call() -> None:
    if BACKEND is None or BACKEND.name != 'bubblewrap':
        pytest.skip('needs the Linux bubblewrap backend')
    machine = 'aarch64' if platform.machine() in ('aarch64', 'arm64') else 'x86_64'
    add_key = isolation._SYSCALLS[machine]['denied']['add_key']
    keyctl = isolation._SYSCALLS[machine]['denied']['keyctl']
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


def test_M4_D4_on_linux_vsock_and_new_namespaces_are_refused_for_real() -> None:
    if BACKEND is None or BACKEND.name != 'bubblewrap':
        pytest.skip('needs the Linux bubblewrap backend')
    source = (
        'import ctypes, os, socket\n'
        'libc = ctypes.CDLL(None, use_errno=True)\n'
        'def probe() -> dict:\n'
        '    out = {}\n'
        '    try:\n'
        '        socket.socket(40, socket.SOCK_STREAM)  # AF_VSOCK\n'
        '        out["vsock"] = "OPENED"\n'
        '    except OSError as e:\n'
        '        out["vsock"] = e.errno\n'
        '    try:\n'
        '        socket.socket(socket.AF_UNIX, socket.SOCK_STREAM).close()\n'
        '        socket.socket(socket.AF_INET, socket.SOCK_DGRAM).close()\n'
        '        out["ip_and_unix"] = "ok"\n'
        '    except OSError as e:\n'
        '        out["ip_and_unix"] = e.errno\n'
        '    for name, flag in (("user", 0x10000000), ("net", 0x40000000),\n'
        '                       ("mount", 0x00020000)):\n'
        '        rc = libc.unshare(flag)\n'
        '        out[name] = [rc, ctypes.get_errno()]\n'
        '    out["fsopen"] = [libc.syscall(430, b"tmpfs", 0),\n'
        '                     ctypes.get_errno()]\n'
        '    pid = os.fork()  # a plain fork still works\n'
        '    if pid == 0:\n'
        '        os._exit(0)\n'
        '    os.waitpid(pid, 0)\n'
        '    out["fork"] = "ok"\n'
        '    return out\n')
    result = runner.run(
        runner.RunRequest(
            files={'tool.py': source}, file='tool.py', function='probe',
            arguments={}, timeout_seconds=10.0),
        BACKEND)
    assert result.ok, result.error
    assert result.result['vsock'] == 1  # EPERM
    assert result.result['ip_and_unix'] == 'ok'
    for name in ('user', 'net', 'mount'):
        assert result.result[name] == [-1, 1], name
    assert result.result['fsopen'] == [-1, 1]
    assert result.result['fork'] == 'ok'

