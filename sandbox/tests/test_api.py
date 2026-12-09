import pytest
from fastapi import testclient

from toolsmith_sandbox import api
from toolsmith_sandbox import isolation

try:
    isolation.detect()
    HAS_SANDBOX = True
except isolation.SandboxUnavailableError:
    HAS_SANDBOX = False

needs_sandbox = pytest.mark.skipif(
    not HAS_SANDBOX, reason='no sandbox on this machine')


@pytest.fixture
def client(monkeypatch: pytest.MonkeyPatch) -> testclient.TestClient:
    monkeypatch.delenv('SANDBOX_TOKEN', raising=False)
    return testclient.TestClient(api.create_app())


def run_body(source: str, function: str = 'run', **arguments: object) -> dict:
    return {
        'files': [{'path': 'tool.py', 'content': source}],
        'file': 'tool.py',
        'function': function,
        'arguments': arguments,
    }


@needs_sandbox
def test_M4_healthz_names_the_backend(client: testclient.TestClient) -> None:
    body = client.get('/healthz').json()
    assert body['status'] == 'ok'
    assert body['backend'] in ('seatbelt', 'bubblewrap')


@needs_sandbox
def test_M4_run_returns_the_result(client: testclient.TestClient) -> None:
    response = client.post('/v1/run', json=run_body(
        'def run(a: int) -> int:\n    print("hi")\n    return a * 2\n', a=21))
    assert response.status_code == 200
    data = response.json()
    assert data['ok'] is True
    assert data['result'] == 42
    assert data['stdout'].strip() == 'hi'
    assert data['durationMs'] >= 0


@needs_sandbox
def test_M4_a_failing_tool_is_a_200_with_ok_false(
        client: testclient.TestClient) -> None:
    response = client.post('/v1/run', json=run_body(
        'def run():\n    raise RuntimeError("nope")\n'))
    assert response.status_code == 200
    data = response.json()
    assert data['ok'] is False
    assert data['error']['type'] == 'RuntimeError'


@pytest.mark.parametrize('payload', [
    {},
    {'files': [], 'file': 'a.py', 'function': 'run'},
    {'files': [{'path': '../x.py', 'content': ''}], 'file': '../x.py',
     'function': 'run'},
    {'files': [{'path': 'a.py', 'content': ''}], 'file': 'a.py',
     'function': 'run', 'timeout_seconds': 9999},
    {'files': [{'path': 'a.py', 'content': ''}, {'path': 'a.py', 'content': ''}],
     'file': 'a.py', 'function': 'run'},
])
def test_M4_bad_requests_are_400s_not_500s(
        client: testclient.TestClient, payload: dict) -> None:
    response = client.post('/v1/run', json=payload)
    assert response.status_code == 400
    assert response.json()['error']['code'] in ('invalid_input',)


@needs_sandbox
def test_M4_unknown_file_or_bad_function_name_is_a_400(
        client: testclient.TestClient) -> None:
    missing = run_body('def run(): pass\n')
    missing['file'] = 'other.py'
    assert client.post('/v1/run', json=missing).status_code == 400
    bad_name = run_body('def run(): pass\n', function='os.system')
    assert client.post('/v1/run', json=bad_name).status_code == 400


def test_M4_if_the_machine_cannot_confine_code_nothing_runs(
        client: testclient.TestClient,
        monkeypatch: pytest.MonkeyPatch) -> None:
    def unavailable() -> isolation.Backend:
        raise isolation.SandboxUnavailableError('no sandbox here')

    monkeypatch.setattr(isolation, 'detect', unavailable)
    response = client.post('/v1/run', json=run_body('def run(): return 1\n'))
    assert response.status_code == 503
    assert response.json()['error']['code'] == 'sandbox_unavailable'
    assert client.get('/healthz').status_code == 503


@needs_sandbox
def test_M4_shared_secret_is_enforced_when_set(
        monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv('SANDBOX_TOKEN', 's3cret-token')
    client = testclient.TestClient(api.create_app())
    body = run_body('def run() -> int:\n    return 1\n')
    assert client.post('/v1/run', json=body).status_code == 401
    assert client.post(
        '/v1/run', json=body,
        headers={'Authorization': 'Bearer wrong'}).status_code == 401
    assert client.post(
        '/v1/run', json=body,
        headers={'Authorization': 'Bearer s3cret-token'}).status_code == 200
    assert client.get('/healthz').status_code == 200


def test_M4_the_backends_build_the_confined_command_they_promise() -> None:
    seatbelt = isolation.SeatbeltBackend()
    command = seatbelt.wrap(
        '/py/bin/python3', '/py', 'h.py', '/tmp/work')
    profile = command.argv[2]
    assert command.argv[0].endswith('sandbox-exec')
    assert '(deny default)' in profile
    assert '(deny network*)' in profile
    assert '(allow file-write* (subpath "/tmp/work"))' in profile
    assert command.argv[-3:-1] == ['-X', 'utf8']

    bwrap = isolation.BubblewrapBackend('/usr/bin/bwrap').wrap(
        '/py/bin/python3', '/py', 'h.py', '/tmp/work')
    assert '--unshare-all' in bwrap.argv
    assert '--clearenv' in bwrap.argv
    assert '--die-with-parent' in bwrap.argv
    assert bwrap.argv.index('--bind') < bwrap.argv.index('--chdir')


def test_M4_unsafe_paths_cannot_break_out_of_the_profile() -> None:
    seatbelt = isolation.SeatbeltBackend()
    for bad in ('/tmp/a"b', '/tmp/a\nb', '/tmp/a\\b', 'relative/path'):
        with pytest.raises(isolation.SandboxUnavailableError):
            seatbelt.wrap('/py/bin/python3', '/py', 'h.py', bad)
