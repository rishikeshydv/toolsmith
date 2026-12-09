import io
import tarfile

import pytest

from toolsmith_importer import repo


def make_archive(
        entries: dict[str, bytes | None],
        links: dict[str, str] | None = None) -> bytes:
    """Builds a .tar.gz like GitHub's: everything under '<repo>-<sha>/'."""
    buffer = io.BytesIO()
    with tarfile.open(fileobj=buffer, mode='w:gz') as tar:
        for name, data in entries.items():
            if data is None:
                info = tarfile.TarInfo(f'repo-abc/{name}')
                info.type = tarfile.DIRTYPE
                tar.addfile(info)
                continue
            info = tarfile.TarInfo(f'repo-abc/{name}')
            info.size = len(data)
            tar.addfile(info, io.BytesIO(data))
        for name, target in (links or {}).items():
            info = tarfile.TarInfo(f'repo-abc/{name}')
            info.type = tarfile.SYMTYPE
            info.linkname = target
            tar.addfile(info)
    return buffer.getvalue()


@pytest.mark.parametrize('url', [
    'https://github.com/psf/requests',
    'https://github.com/psf/requests/',
    'https://github.com/psf/requests.git',
    'https://github.com/a-b/c_d.e',
])
def test_M2_repo_accepts_plain_github_urls(url: str) -> None:
    owner, name = repo.parse_url(url)
    assert owner and name


@pytest.mark.parametrize('url', [
    'http://github.com/psf/requests',
    'https://gitlab.com/psf/requests',
    'https://github.com.evil.com/psf/requests',
    'https://github.com@evil.com/psf/requests',
    'https://evil.com/https://github.com/psf/requests',
    'https://github.com/psf',
    'https://github.com/psf/requests/tree/main',
    'https://github.com/psf/requests?x=1',
    'https://github.com/../requests',
    'git@github.com:psf/requests.git',
    'file:///etc/passwd',
    'https://169.254.169.254/latest/meta-data',
    '',
])
def test_M2_repo_rejects_everything_else(url: str) -> None:
    with pytest.raises(repo.RepoError):
        repo.parse_url(url)


def test_M2_repo_reads_python_files_with_clean_paths() -> None:
    archive = make_archive({
        'pkg/': None,
        'pkg/util.py': b'def f(x: int) -> int:\n  return x\n',
        'README.md': b'# hi',
        'top.py': b'y = 1\n',
    })
    files = repo.read_python_files(archive)
    assert sorted(f.path for f in files) == ['pkg/util.py', 'top.py']


def test_M2_repo_skips_vendored_and_hidden_folders() -> None:
    archive = make_archive({
        'src/app.py': b'a = 1\n',
        '.git/hooks/pre-commit.py': b'x = 1\n',
        'node_modules/pkg/a.py': b'x = 1\n',
        '.venv/lib/site-packages/b.py': b'x = 1\n',
        'build/c.py': b'x = 1\n',
    })
    assert [f.path for f in repo.read_python_files(archive)] == ['src/app.py']


def test_M2_D4_repo_says_what_it_left_out_on_purpose() -> None:
    archive = make_archive(
        {
            'src/app.py': b'a = 1\n',
            'build/gen.py': b'x = 1\n',
            'dist/more.py': b'x = 1\n',
        },
        links={'src/alias.py': 'app.py'})
    notes: list[str] = []
    files = repo.read_python_files(archive, notes=notes)
    assert [f.path for f in files] == ['src/app.py']
    assert any('2 Python file(s) in folders' in n for n in notes)
    assert any('1 Python symbolic link(s)' in n for n in notes)


def test_M2_repo_prefix_limits_to_a_folder() -> None:
    archive = make_archive({
        'src/a.py': b'a = 1\n', 'src2/b.py': b'b = 1\n', 'c.py': b'c = 1\n'})
    assert [f.path for f in repo.read_python_files(archive, 'src')] == [
        'src/a.py']


def test_M2_repo_ignores_symlinks_instead_of_following_them() -> None:
    archive = make_archive(
        {'real.py': b'x = 1\n'}, links={'evil.py': '/etc/passwd'})
    assert [f.path for f in repo.read_python_files(archive)] == ['real.py']


def test_M2_repo_refuses_oversized_files(
        monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(repo, 'MAX_FILE_BYTES', 10)
    with pytest.raises(repo.RepoError, match='larger than 1 MB'):
        repo.read_python_files(make_archive({'big.py': b'x' * 11}))


def test_M2_repo_refuses_too_many_files(
        monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(repo, 'MAX_FILES', 2)
    archive = make_archive({f'f{i}.py': b'x = 1\n' for i in range(3)})
    with pytest.raises(repo.RepoError, match='more than 2'):
        repo.read_python_files(archive)


def test_M2_repo_refuses_too_much_total_python_source(
        monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(repo, 'MAX_TOTAL_BYTES', 20)
    archive = make_archive({f'f{i}.py': b'x = 1\n' * 2 for i in range(3)})
    with pytest.raises(repo.RepoError, match='10 MB'):
        repo.read_python_files(archive)


def test_M2_repo_refuses_huge_unpacked_size(
        monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(repo, 'MAX_UNPACKED_BYTES', 50)
    with pytest.raises(repo.RepoError, match='too large'):
        repo.read_python_files(make_archive({'a.py': b'x' * 60}))


def test_M2_repo_rejects_non_utf8_and_non_archives_and_empty() -> None:
    with pytest.raises(repo.RepoError, match='UTF-8'):
        repo.read_python_files(make_archive({'a.py': b'\xff\xfe\x00'}))
    with pytest.raises(repo.RepoError, match='could not be read'):
        repo.read_python_files(b'this is not an archive')
    with pytest.raises(repo.RepoError, match='no Python files'):
        repo.read_python_files(make_archive({'README.md': b'x'}))
