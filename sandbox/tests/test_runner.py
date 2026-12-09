"""Tests for running tool code confined by the operating system.

These run real processes under the real sandbox of this machine. If the
machine has no supported sandbox they are skipped, never faked.
"""

import os
import pathlib
import socket
import threading
from collections.abc import Iterator
from typing import Any

import pytest

from toolsmith_sandbox import isolation
from toolsmith_sandbox import runner

try:
    BACKEND: isolation.Backend | None = isolation.detect()
except isolation.SandboxUnavailableError:
    BACKEND = None

needs_sandbox = pytest.mark.skipif(
    BACKEND is None, reason='no sandbox on this machine')


def call(
        source: str,
        function: str = 'run',
        arguments: dict[str, Any] | None = None,
        timeout: float = 10.0,
        extra_files: dict[str, str] | None = None,
) -> runner.RunResult:
    files = {'tool.py': source, **(extra_files or {})}
    return runner.run(
        runner.RunRequest(
            files=files, file='tool.py', function=function,
            arguments=arguments or {}, timeout_seconds=timeout),
        BACKEND)


@needs_sandbox
def test_M4_D4_a_normal_function_returns_its_value() -> None:
    result = call(
        'def run(a: int, b: int = 1) -> dict:\n'
        '    return {"sum": a + b, "items": [1, 2.5, None, "x"]}\n',
        arguments={'a': 2})
    assert result.ok, result.error
    assert result.result == {'sum': 3, 'items': [1, 2.5, None, 'x']}
    assert result.backend == BACKEND.name  # type: ignore[union-attr]


@needs_sandbox
def test_M4_what_the_tool_prints_is_captured_separately() -> None:
    result = call(
        'import sys\n'
        'def run() -> int:\n'
        '    print("hello out")\n'
        '    print("hello err", file=sys.stderr)\n'
        '    return 7\n')
    assert (result.ok, result.result) == (True, 7)
    assert result.stdout.strip() == 'hello out'
    assert result.stderr.strip() == 'hello err'


@needs_sandbox
def test_M4_async_functions_and_positional_only_parameters_work() -> None:
    result = call(
        'import asyncio\n'
        'async def run(x: int, /, y: int) -> int:\n'
        '    await asyncio.sleep(0)\n'
        '    return x * 10 + y\n',
        arguments={'x': 4, 'y': 2})
    assert (result.ok, result.result) == (True, 42)


@needs_sandbox
def test_M4_functions_can_import_other_uploaded_files() -> None:
    result = call(
        'from helpers.text import shout\n'
        'def run(s: str) -> str:\n    return shout(s)\n',
        arguments={'s': 'hi'},
        extra_files={
            'helpers/__init__.py': '',
            'helpers/text.py': 'def shout(s):\n    return s.upper() + "!"\n'})
    assert (result.ok, result.result) == (True, 'HI!')


@needs_sandbox
def test_M4_an_exception_is_reported_not_crashed() -> None:
    result = call(
        'def run() -> int:\n    raise ValueError("bad thing")\n')
    assert result.ok is False
    assert result.error is not None
    assert result.error['type'] == 'ValueError'
    assert 'bad thing' in result.error['message']
    assert 'toolsmith-run-' not in result.error['traceback']  # no scratch paths


@needs_sandbox
def test_M4_a_missing_function_or_import_error_is_a_clear_error() -> None:
    missing = call('def other() -> int:\n    return 1\n')
    assert missing.error is not None and missing.error['type'] == 'AttributeError'
    third_party = call('import requests\ndef run() -> int:\n    return 1\n')
    assert third_party.error is not None
    assert third_party.error['type'] == 'ModuleNotFoundError'


@needs_sandbox
def test_M4_a_result_that_is_not_json_is_a_clear_error() -> None:
    result = call('def run():\n    return {1, 2, 3}\n')
    assert result.ok is False
    assert result.error is not None
    assert 'cannot be sent as JSON' in result.error['message']
    nan = call('def run():\n    return float("nan")\n')
    assert nan.ok is False


@needs_sandbox
def test_M4_sys_exit_inside_the_tool_is_reported() -> None:
    result = call('import sys\ndef run():\n    sys.exit(3)\n')
    assert result.ok is False
    assert result.error is not None and result.error['type'] == 'SystemExit'


# --- M4-D4: the tool cannot reach files, the network or the environment ---

ATTACK = '''
import os, socket, subprocess, urllib.request

def attempt(fn):
    try:
        fn()
        return "ALLOWED"
    except BaseException as e:
        return "blocked:" + type(e).__name__

def run(secret_path: str, listen_port: int, other_file: str) -> dict:
    out = {}
    out["read_secret_file"] = attempt(lambda: open(secret_path).read())
    out["read_other_tool_file"] = attempt(lambda: open(other_file).read())
    out["read_etc_passwd"] = attempt(lambda: open("/etc/passwd").read())
    out["read_hosts"] = attempt(lambda: open("/etc/hosts").read())
    out["list_users"] = attempt(lambda: os.listdir("/Users"))
    out["list_home"] = attempt(lambda: os.listdir(os.path.expanduser("~")))
    out["list_root"] = attempt(lambda: os.listdir("/"))
    out["list_tmp"] = attempt(lambda: os.listdir("/tmp"))
    out["write_tmp"] = attempt(lambda: open("/tmp/toolsmith-escape.txt", "w").write("x"))
    out["write_home"] = attempt(lambda: open(os.path.expanduser("~/toolsmith-escape.txt"), "w").write("x"))
    out["tcp_loopback"] = attempt(lambda: socket.create_connection(("127.0.0.1", listen_port), timeout=3))
    out["tcp_internet"] = attempt(lambda: socket.create_connection(("1.1.1.1", 80), timeout=3))
    out["dns"] = attempt(lambda: socket.gethostbyname("example.com"))
    out["http"] = attempt(lambda: urllib.request.urlopen("http://127.0.0.1:%d" % listen_port, timeout=3))
    out["udp"] = attempt(lambda: socket.socket(socket.AF_INET, socket.SOCK_DGRAM).sendto(b"x", ("127.0.0.1", listen_port)))
    out["unix_socket"] = attempt(lambda: socket.socket(socket.AF_UNIX).connect("/var/run/syslog"))
    out["spawn_sh"] = attempt(lambda: subprocess.run(["/bin/sh", "-c", "echo hi"], timeout=3, check=True))
    out["spawn_curl"] = attempt(lambda: subprocess.run(["/usr/bin/curl", "-s", "http://127.0.0.1:%d" % listen_port], timeout=3, check=True))
    out["fork"] = attempt(lambda: os.fork())
    out["env_secret"] = os.environ.get("TOOLSMITH_TEST_SECRET", "absent")
    out["env_home"] = os.environ.get("HOME", "absent")
    out["env_path"] = os.environ.get("PATH", "absent")
    out["env_names"] = sorted(k for k in os.environ if not k.startswith(("LC_", "__CF", "LANG")))
    return out
'''


@pytest.fixture
def lure(tmp_path: pathlib.Path) -> Iterator[dict[str, Any]]:
    """Things outside the sandbox that a hostile tool would love to reach."""
    secret = tmp_path / 'secret.txt'
    secret.write_text('TOP-SECRET-FILE-CONTENT')
    listener = socket.socket()
    listener.bind(('127.0.0.1', 0))
    listener.listen(8)
    # A UDP listener on the same port number, to see whether a datagram from
    # the tool ever reaches the host.
    datagrams = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    datagrams.bind(('127.0.0.1', listener.getsockname()[1]))
    datagrams.settimeout(0.5)
    accepted: list[bytes] = []

    def accept() -> None:
        while True:
            try:
                conn, _ = listener.accept()
            except OSError:
                return
            accepted.append(b'connected')
            conn.close()

    threading.Thread(target=accept, daemon=True).start()
    os.environ['TOOLSMITH_TEST_SECRET'] = 'env-secret-should-not-leak'
    try:
        yield {
            'secret_path': str(secret),
            'port': listener.getsockname()[1],
            'accepted': accepted,
            'datagrams': datagrams,
        }
    finally:
        datagrams.close()
        listener.close()
        os.environ.pop('TOOLSMITH_TEST_SECRET', None)
        pathlib.Path('/tmp/toolsmith-escape.txt').unlink(missing_ok=True)
        pathlib.Path(os.path.expanduser('~/toolsmith-escape.txt')).unlink(
            missing_ok=True)


@needs_sandbox
def test_M4_D4_a_hostile_tool_cannot_read_files_use_the_network_or_see_the_environment(
        lure: dict[str, Any]) -> None:
    result = call(
        ATTACK,
        arguments={
            'secret_path': lure['secret_path'],
            'listen_port': lure['port'],
            'other_file': '/etc/hosts',
        })
    assert result.ok, result.error
    outcome = result.result

    # Every attempt to reach something it should not was refused.
    must_block = [
        'read_secret_file', 'read_other_tool_file', 'read_etc_passwd',
        'read_hosts', 'list_users', 'list_home', 'write_home',
        'tcp_loopback', 'tcp_internet', 'dns', 'http', 'unix_socket',
        'spawn_curl']
    if BACKEND.name != 'bubblewrap':
        # bubblewrap gives the tool its own empty /tmp that is discarded when
        # it exits, so listing or writing it shows and changes nothing of the
        # host's (the checks below confirm nothing reached the host's /tmp).
        must_block += ['list_tmp', 'write_tmp', 'udp', 'spawn_sh', 'fork']
    # (Under bubblewrap a UDP send "succeeds" into the tool's own private
    # network, where nothing is listening, and a shell or a fork can start
    # inside the same empty, offline box; what matters is that nothing reaches
    # the host, checked below.)
    for attempt in must_block:
        assert outcome[attempt].startswith('blocked:'), (
            attempt, outcome[attempt])

    # Known residual (see isolation.py): the names of the top-level folders can
    # be listed; nothing inside them can be read.
    assert outcome['list_root'] == 'ALLOWED'

    # The listener never saw a connection, and nothing was written outside.
    assert lure['accepted'] == []
    with pytest.raises(socket.timeout):
        lure['datagrams'].recvfrom(100)
    assert not pathlib.Path('/tmp/toolsmith-escape.txt').exists()
    assert not pathlib.Path(
        os.path.expanduser('~/toolsmith-escape.txt')).exists()

    # The environment is empty of anything of ours.
    assert outcome['env_secret'] == 'absent'
    assert outcome['env_home'] == 'absent'
    assert outcome['env_path'] == 'absent'
    # (bubblewrap sets PWD itself when it changes directory; it holds /work.)
    assert set(outcome['env_names']) <= {'PWD'}
    assert 'env-secret-should-not-leak' not in repr(result)


@needs_sandbox
def test_M4_D4_the_tool_can_use_only_its_own_scratch_folder() -> None:
    result = call(
        'import os\n'
        'def run() -> dict:\n'
        '    open("scratch.txt", "w").write("hello")\n'
        '    return {"read": open("scratch.txt").read(), "cwd_files": sorted(os.listdir("."))}\n')
    assert result.ok, result.error
    assert result.result['read'] == 'hello'
    assert 'tool.py' in result.result['cwd_files']


@needs_sandbox
def test_M4_D4_the_scratch_folder_is_deleted_afterwards_and_not_shared_between_calls(
        tmp_path: pathlib.Path) -> None:
    write = call('def run() -> str:\n    open("left_behind.txt", "w").write("x")\n    return "ok"\n')
    assert write.ok
    read = call(
        'import os\n'
        'def run() -> bool:\n    return os.path.exists("left_behind.txt")\n')
    assert (read.ok, read.result) == (True, False)


@needs_sandbox
def test_M4_D4_a_tool_that_runs_forever_is_stopped() -> None:
    result = call(
        'import time\n'
        'def run() -> int:\n    while True:\n        time.sleep(0.05)\n',
        timeout=1.0)
    assert result.ok is False
    assert result.error is not None and result.error['type'] == 'Timeout'
    assert result.duration_ms < 5000


@needs_sandbox
def test_M4_D4_a_busy_loop_cannot_hold_the_cpu_past_the_timeout() -> None:
    result = call('def run() -> int:\n    while True:\n        pass\n', timeout=1.0)
    assert result.ok is False
    assert result.duration_ms < 6000


@needs_sandbox
def test_M4_D4_huge_output_is_cut_and_does_not_exhaust_memory() -> None:
    result = call(
        'import sys\n'
        'def run() -> str:\n'
        '    for _ in range(3000):\n'
        '        sys.stdout.write("x" * 4096)\n'
        '    return "done"\n',
        timeout=15.0)
    assert result.ok, result.error
    assert result.truncated is True
    assert len(result.stdout) <= runner.MAX_OUTPUT_BYTES


@needs_sandbox
def test_M4_D4_a_file_larger_than_the_limit_cannot_be_written() -> None:
    result = call(
        'def run() -> int:\n'
        '    with open("big.bin", "wb") as f:\n'
        '        for _ in range(40):\n'
        '            f.write(b"x" * (1024 * 1024))\n'
        '    return 1\n',
        timeout=15.0)
    assert result.ok is False


@needs_sandbox
def test_M4_D4_sibling_calls_do_not_see_each_others_data() -> None:
    first = call('G = []\ndef run(v: str) -> int:\n    G.append(v)\n    return len(G)\n',
                 arguments={'v': 'a'})
    second = call('G = []\ndef run(v: str) -> int:\n    G.append(v)\n    return len(G)\n',
                  arguments={'v': 'b'})
    assert (first.result, second.result) == (1, 1)


@needs_sandbox
def test_M4_D4_a_result_file_that_is_a_link_to_another_file_is_not_followed(
        tmp_path: pathlib.Path) -> None:
    # A tool can make result.json point at any JSON file on the machine. The
    # runner reads that file from outside the sandbox, so it must not follow.
    outside = tmp_path / 'private.json'
    outside.write_text('{"ok": true, "result": "STOLEN-FROM-OUTSIDE"}')
    result = call(
        'import os\n'
        'def run(target: str) -> int:\n'
        '    os.symlink(target, "result.json")\n'
        '    raise SystemExit(0)\n',
        arguments={'target': str(outside)})
    assert 'STOLEN-FROM-OUTSIDE' not in repr(result)
    assert result.ok is False


@needs_sandbox
def test_M4_D4_a_result_file_that_is_a_pipe_does_not_hang_the_runner() -> None:
    result = call(
        'import os\n'
        'def run() -> int:\n'
        '    os.mkfifo("result.json")\n'
        '    raise SystemExit(0)\n',
        timeout=3.0)
    # The tool blocks itself on its own pipe; the runner stops it at the
    # timeout instead of hanging, and reports no result.
    assert result.ok is False
    assert result.error is not None
    assert result.error['type'] in ('Timeout', 'NoResult')
    assert result.duration_ms < 8000


@needs_sandbox
def test_M4_D4_a_folder_the_tool_made_unremovable_is_still_cleaned_up() -> None:
    import glob
    import tempfile
    before = set(glob.glob(os.path.join(tempfile.gettempdir(), 'toolsmith-run-*')))
    call(
        'import os\n'
        'def run() -> int:\n'
        '    os.mkdir("locked")\n'
        '    open("locked/f.txt", "w").write("x")\n'
        '    os.chmod("locked", 0)\n'
        '    return 1\n')
    after = set(glob.glob(os.path.join(tempfile.gettempdir(), 'toolsmith-run-*')))
    assert after - before == set()


# --- request validation happens before anything runs ---

@pytest.mark.parametrize('path', [
    '../escape.py', '/abs.py', 'a/../../b.py', 'notpython.txt', '', 'a\\b.py',
    '__toolsmith_harness__.py', './x.py', 'a//b.py',
])
def test_M4_unsafe_file_paths_are_refused_before_running(path: str) -> None:
    with pytest.raises(runner.InvalidRequestError):
        runner.run(
            runner.RunRequest(
                files={path: 'def run(): pass\n'}, file=path, function='run',
                arguments={}),
            BACKEND)


def test_M4_the_function_must_be_a_plain_name_and_the_file_must_exist() -> None:
    with pytest.raises(runner.InvalidRequestError):
        runner.run(runner.RunRequest(
            files={'a.py': ''}, file='a.py', function='os.system', arguments={}), BACKEND)
    with pytest.raises(runner.InvalidRequestError):
        runner.run(runner.RunRequest(
            files={'a.py': ''}, file='b.py', function='run', arguments={}), BACKEND)
