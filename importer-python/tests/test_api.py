import pathlib

import pytest
from fastapi import testclient

from toolsmith_importer import analyzer
from toolsmith_importer import api
from toolsmith_importer import repo

FIXTURES = pathlib.Path(__file__).resolve().parents[2] / 'fixtures' / 'python'


@pytest.fixture
def client(monkeypatch: pytest.MonkeyPatch) -> testclient.TestClient:
    monkeypatch.delenv('IMPORTER_TOKEN', raising=False)
    return testclient.TestClient(api.create_app())


def body(**files: str) -> dict[str, list[dict[str, str]]]:
    return {'files': [{'path': p, 'content': c} for p, c in files.items()]}


def test_healthz(client: testclient.TestClient) -> None:
    assert client.get('/healthz').json() == {'status': 'ok'}


def test_M2_D2_analyze_returns_tools_skips_and_the_files(
        client: testclient.TestClient) -> None:
    text = (FIXTURES / 'inventory.py').read_text()
    response = client.post('/v1/analyze', json={
        'files': [{'path': 'inventory.py', 'content': text}]})
    assert response.status_code == 200
    data = response.json()
    assert [d['name'] for d in data['definitions']] == [
        'restock', 'price_with_tax']
    assert {s['item'] for s in data['skipped']} == {
        'inventory.py::audit_log', 'inventory.py::describe'}
    assert data['files'] == [{'path': 'inventory.py', 'content': text}]


def test_M2_D3_syntax_error_is_a_400_with_file_line_column(
        client: testclient.TestClient) -> None:
    response = client.post('/v1/analyze', json=body(**{
        'ok.py': 'def f(x: int) -> int:\n  return x\n',
        'bad.py': 'def f(:\n'}))
    assert response.status_code == 400
    error = response.json()['error']
    assert error['code'] == 'invalid_source'
    assert error['issues'][0]['path'].startswith('bad.py:1:')
    assert 'definitions' not in response.json()


@pytest.mark.parametrize('payload', [
    {'files': []},
    {'files': [{'path': '../evil.py', 'content': 'x = 1'}]},
    {'files': [{'path': '/abs.py', 'content': 'x = 1'}]},
    {'files': [{'path': 'notpython.txt', 'content': 'x'}]},
    {'files': [{'path': 'a/../b.py', 'content': 'x = 1'}]},
    {'nothing': 'here'},
])
def test_M2_D3_bad_requests_are_400_not_500(
        client: testclient.TestClient, payload: dict[str, object]) -> None:
    response = client.post('/v1/analyze', json=payload)
    assert response.status_code == 400
    assert response.json()['error']['code'] in (
        'invalid_input', 'http_error')


def test_M2_D3_duplicate_paths_are_refused(
        client: testclient.TestClient) -> None:
    response = client.post('/v1/analyze', json={'files': [
        {'path': 'a.py', 'content': 'x = 1'},
        {'path': 'a.py', 'content': 'x = 2'}]})
    assert response.status_code == 400
    assert 'sent twice' in response.json()['error']['message']


def test_M2_D3_total_upload_size_is_capped(
        client: testclient.TestClient,
        monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(repo, 'MAX_TOTAL_BYTES', 50)
    response = client.post('/v1/analyze', json={'files': [
        {'path': 'a.py', 'content': 'x = 1\n' * 6},
        {'path': 'b.py', 'content': 'y = 2\n' * 6}]})
    assert response.status_code == 400
    assert response.json()['error']['code'] == 'too_large'


def test_M2_D3_nul_in_a_docstring_is_a_400_that_names_the_function(
        client: testclient.TestClient) -> None:
    src = 'def bad(x: int) -> int:\n  """NUL \\x00 here."""\n  return x\n'
    response = client.post('/v1/analyze', json=body(**{'bad.py': src}))
    assert response.status_code == 400
    error = response.json()['error']
    assert error['issues'][0]['path'] == 'bad.py:1:1'
    assert 'NUL' in error['issues'][0]['message']


def test_M2_D3_infinite_default_is_a_200_not_a_server_error(
        client: testclient.TestClient) -> None:
    src = 'def f(x: float = 1e999) -> float:\n  return x\n'
    response = client.post('/v1/analyze', json=body(**{'f.py': src}))
    assert response.status_code == 200


def test_M2_shared_secret_is_enforced_when_set(
        monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv('IMPORTER_TOKEN', 's3cret')
    client = testclient.TestClient(api.create_app())
    payload = body(**{'a.py': 'x = 1\n'})
    assert client.post('/v1/analyze', json=payload).status_code == 401
    assert client.post(
        '/v1/analyze', json=payload,
        headers={'Authorization': 'Bearer wrong'}).status_code == 401
    assert client.post(
        '/v1/analyze', json=payload,
        headers={'Authorization': 'Bearer s3cret'}).status_code == 200
    assert client.get('/healthz').status_code == 200


def test_M2_analyze_repo_uses_the_fetched_files(
        client: testclient.TestClient,
        monkeypatch: pytest.MonkeyPatch) -> None:
    seen: dict[str, str] = {}

    def fake_fetch(
            url: str, prefix: str = '', notes: list[str] | None = None,
    ) -> list[analyzer.SourceFile]:
        seen.update(url=url, prefix=prefix)
        return [analyzer.SourceFile(
            'pkg/m.py', 'def f(x: int) -> int:\n  return x\n')]

    monkeypatch.setattr(repo, 'fetch_python_files', fake_fetch)
    response = client.post('/v1/analyze-repo', json={
        'url': 'https://github.com/o/r', 'path': 'pkg'})
    assert response.status_code == 200
    assert seen == {'url': 'https://github.com/o/r', 'prefix': 'pkg'}
    assert response.json()['definitions'][0]['source'] == {
        'kind': 'python', 'file': 'pkg/m.py', 'function': 'f'}


def test_M2_D3_analyze_repo_rejects_non_github_urls(
        client: testclient.TestClient) -> None:
    for url in ('https://evil.com/x/y', 'http://169.254.169.254/', 'x'):
        response = client.post('/v1/analyze-repo', json={'url': url})
        assert response.status_code == 400
        assert response.json()['error']['code'] == 'invalid_source'


def test_M7_T1_analyze_returns_the_candidates(
        client: testclient.TestClient) -> None:
    response = client.post('/v1/analyze', json=body(**{
        'm.py': 'def _hidden(x: int) -> int:\n    return x\n'}))
    assert response.status_code == 200
    [candidate] = response.json()['candidates']
    assert candidate['item'] == 'm.py::_hidden'
    assert candidate['kind'] == 'private'
    assert candidate['draft']['name'] == 'hidden'
    assert candidate['unknown'] == []
