"""Reads the Python files of a public GitHub repository, safely.

Only `https://github.com/<owner>/<repo>` URLs are accepted, and the download
always comes from `codeload.github.com`, so a caller cannot point the service
at an arbitrary address. The archive is read in memory: nothing from it is
written to disk and no code in it is run.
"""

import io
import posixpath
import re
import tarfile
import urllib.error
import urllib.request
from collections.abc import Sequence

from toolsmith_importer import analyzer

_URL = re.compile(
    r'^https://github\.com/([A-Za-z0-9_.-]+)/([A-Za-z0-9_.-]+?)(?:\.git)?/?$')
MAX_DOWNLOAD_BYTES = 25 * 1024 * 1024
MAX_UNPACKED_BYTES = 200 * 1024 * 1024
MAX_FILES = 200
MAX_FILE_BYTES = 1024 * 1024
# All Python source in one import, whether uploaded or read from a repository.
MAX_TOTAL_BYTES = 10 * 1024 * 1024
TIMEOUT_SECONDS = 20
_SKIPPED_DIRS = frozenset({
    '.git', '.github', '.venv', 'venv', 'env', 'node_modules',
    'site-packages', '__pycache__', 'build', 'dist', '.tox', '.mypy_cache',
})


class RepoError(Exception):
    """The repository could not be read; the message says why."""


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    """Refuses redirects so the request cannot leave codeload.github.com."""

    def redirect_request(self, *args: object, **kwargs: object) -> None:
        # Returning None makes urllib refuse the redirect.
        del args, kwargs  # Unused; the signature is fixed by the base class.


def parse_url(url: str) -> tuple[str, str]:
    """Splits a GitHub repository URL into owner and repository name.

    Args:
        url: A URL such as `https://github.com/psf/requests`.

    Returns:
        A tuple (owner, repo).

    Raises:
        RepoError: The URL is not a plain public GitHub repository URL.
    """
    match = _URL.match(url.strip())
    if not match:
        raise RepoError(
            'only public repositories on https://github.com/<owner>/<repo> '
            'are supported')
    owner, repo = match.groups()
    if repo in ('.', '..') or owner in ('.', '..'):
        raise RepoError('invalid repository name')
    return owner, repo


def _download(owner: str, repo: str) -> bytes:
    opener = urllib.request.build_opener(_NoRedirect)
    request = urllib.request.Request(
        f'https://codeload.github.com/{owner}/{repo}/tar.gz/HEAD',
        headers={'User-Agent': 'toolsmith-importer'})
    try:
        with opener.open(request, timeout=TIMEOUT_SECONDS) as response:
            data: bytes = response.read(MAX_DOWNLOAD_BYTES + 1)
    except urllib.error.HTTPError as e:
        if e.code == 404:
            raise RepoError(
                f'{owner}/{repo} was not found; it may be private or '
                'misspelled') from e
        if 300 <= e.code < 400:
            raise RepoError(
                f'{owner}/{repo} has moved; use its current URL') from e
        raise RepoError(f'GitHub answered with status {e.code}') from e
    except (urllib.error.URLError, TimeoutError) as e:
        raise RepoError(f'could not reach GitHub: {e}') from e
    if len(data) > MAX_DOWNLOAD_BYTES:
        raise RepoError('the repository is larger than 25 MB')
    return data


def _wanted(parts: Sequence[str], prefix: str) -> bool:
    if any(p in _SKIPPED_DIRS for p in parts[:-1]):
        return False
    return not prefix or posixpath.join(*parts).startswith(prefix)


def read_python_files(  # pylint: disable=too-many-branches,too-many-statements
        archive: bytes,
        prefix: str = '',
        notes: list[str] | None = None,
) -> list[analyzer.SourceFile]:
    """Pulls the `.py` files out of a repository archive.

    Args:
        archive: The `.tar.gz` bytes GitHub serves for a repository.
        prefix: If given, only files whose path starts with this folder are
          read, for example `src/mypkg/`.
        notes: If given, files left out on purpose (ignored folders,
          symbolic links) are described here as plain sentences.

    Returns:
        The files, with paths relative to the repository root.

    Raises:
        RepoError: The archive is not valid, is too large once unpacked,
          has too many Python files, or contains none.
    """
    if prefix and not prefix.endswith('/'):
        prefix += '/'  # So "src" does not also match "src2/".
    files: list[analyzer.SourceFile] = []
    declared = 0
    total = 0
    ignored_folders = 0
    links = 0
    try:
        with tarfile.open(fileobj=io.BytesIO(archive), mode='r:gz') as tar:
            for member in tar:
                declared += max(member.size, 0)
                if declared > MAX_UNPACKED_BYTES:
                    raise RepoError('the repository is too large to read')
                if not member.name.endswith('.py'):
                    continue
                if re.search('[\ud800-\udfff\x00]', member.name):
                    # tarfile keeps undecodable bytes as lone surrogates,
                    # which cannot be stored or sent back as JSON.
                    if notes is not None:
                        notes.append(
                            'a Python file whose name is not valid text '
                            'was left out')
                    continue
                if member.issym() or member.islnk():
                    links += 1  # Never followed; said so in the notes.
                    continue
                if not member.isreg():
                    continue
                # Drop the "<repo>-<sha>/" folder GitHub puts at the top.
                parts = posixpath.normpath(member.name).split('/')[1:]
                if not parts or '..' in parts or parts[0] == '':
                    continue
                if any(p in _SKIPPED_DIRS for p in parts[:-1]):
                    ignored_folders += 1
                    continue
                if not _wanted(parts, prefix):
                    continue
                if member.size > MAX_FILE_BYTES:
                    raise RepoError(
                        f"{'/'.join(parts)} is larger than 1 MB")
                if len(files) >= MAX_FILES:
                    raise RepoError(
                        f'more than {MAX_FILES} Python files; point at a '
                        'sub-folder with "path"')
                extracted = tar.extractfile(member)
                if extracted is None:
                    continue
                try:
                    with extracted:
                        text = extracted.read().decode('utf-8')
                except UnicodeDecodeError as e:
                    raise RepoError(
                        f"{'/'.join(parts)} is not valid UTF-8 text") from e
                total += member.size
                if total > MAX_TOTAL_BYTES:
                    raise RepoError(
                        'the Python files add up to more than 10 MB; point '
                        'at a sub-folder with "path"')
                files.append(analyzer.SourceFile('/'.join(parts), text))
    except (tarfile.TarError, EOFError, OSError) as e:
        raise RepoError(f'the archive could not be read: {e}') from e
    if notes is not None:
        if ignored_folders:
            notes.append(
                f'{ignored_folders} Python file(s) in folders such as build, '
                'dist, env, venv and node_modules were not read')
        if links:
            notes.append(
                f'{links} Python symbolic link(s) were not followed')
    if not files:
        raise RepoError('no Python files were found')
    return files


def fetch_python_files(
        url: str,
        prefix: str = '',
        notes: list[str] | None = None,
) -> list[analyzer.SourceFile]:
    """Downloads a public GitHub repository and returns its Python files.

    Args:
        url: A `https://github.com/<owner>/<repo>` URL.
        prefix: Optional folder to restrict to, such as `src/`.
        notes: If given, things that were left out on purpose are appended
          here as plain sentences.

    Returns:
        The Python files, relative to the repository root.

    Raises:
        RepoError: The URL is unsupported, the download failed, or the
          contents are unusable.
    """
    owner, repo = parse_url(url)
    return read_python_files(_download(owner, repo), prefix, notes)
