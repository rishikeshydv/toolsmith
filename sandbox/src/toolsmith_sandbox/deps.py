"""Pinned third-party packages for tools, built outside the sandbox.

A server may list exact pins (`name==1.2.3`). Before a tool runs, the worker
makes sure a folder holding exactly those packages exists, then mounts it
read-only inside the sandbox. The folder is named by the SHA-256 of the sorted
pins, so the same pins always give the same folder and a build is done once.

Only wheels are installed (`--only-binary :all:`), so no package's setup code
runs on this machine, and `--no-deps` is used so the folder holds exactly
what was pinned: list every package, as `pip freeze` would.
"""

import hashlib
import os
import pathlib
import re
import shutil
import subprocess
import sys
import tempfile
import threading
from collections.abc import Sequence

MAX_REQUIREMENTS = 100
BUILD_TIMEOUT_SECONDS = 240
_PIN = re.compile(
    r'^[A-Za-z0-9][A-Za-z0-9._-]{0,99}==[A-Za-z0-9][A-Za-z0-9.!+_-]{0,99}$')
_COMPLETE = '.complete'

# Process-wide on purpose: it serializes builds across request threads so two
# calls with the same pins never install into the same folder at once.
_build_lock = threading.Lock()


class DependencyError(Exception):
    """The pins are invalid or the packages could not be installed."""


def _root() -> pathlib.Path:
    """Returns the (created) folder that holds every built package set."""
    configured = os.environ.get('SANDBOX_DEPS_DIR')
    root = (pathlib.Path(configured) if configured
            else pathlib.Path(tempfile.gettempdir()) / 'toolsmith-deps')
    root.mkdir(parents=True, exist_ok=True)
    return root.resolve()


def normalize(requirements: Sequence[str]) -> list[str]:
    """Checks the pins and returns them trimmed, sorted and without repeats.

    Args:
        requirements: Strings like `idna==3.7`.

    Returns:
        The sorted pins.

    Raises:
        DependencyError: Too many pins, a pin that is not exact, or one
          package pinned to two versions.
    """
    if len(requirements) > MAX_REQUIREMENTS:
        raise DependencyError(
            f'at most {MAX_REQUIREMENTS} requirements are allowed')
    pins: dict[str, str] = {}
    for raw in requirements:
        pin = raw.strip()
        if not _PIN.match(pin):
            raise DependencyError(
                f'{pin[:60]!r} is not an exact pin like name==1.2.3')
        name = re.sub(r'[-_.]+', '-', pin.split('==')[0].lower())
        if pins.get(name, pin) != pin:
            raise DependencyError(f'{name} is pinned to two versions')
        pins[name] = pin
    return sorted(pins.values())


def deps_id(requirements: Sequence[str]) -> str:
    """Returns the folder name for these pins (SHA-256 of the sorted pins)."""
    return hashlib.sha256(
        '\n'.join(normalize(requirements)).encode()).hexdigest()


def _install(pins: list[str], target: pathlib.Path) -> None:
    """Installs exactly these wheels into `target`, with a time limit.

    Args:
        pins: Normalized exact pins.
        target: Folder to install into.

    Raises:
        DependencyError: The install timed out or failed.
    """
    uv = shutil.which('uv')
    if uv:
        command = [
            uv, 'pip', 'install', '--python', sys.executable, '--target',
            str(target), '--no-deps', '--only-binary', ':all:', *pins]
    else:
        command = [
            sys.executable, '-m', 'pip', 'install', '--target', str(target),
            '--no-deps', '--only-binary=:all:', '--disable-pip-version-check',
            *pins]
    env = {k: v for k, v in os.environ.items()
           if k in ('PATH', 'HOME', 'UV_CACHE_DIR', 'PIP_CACHE_DIR',
                    'HTTPS_PROXY', 'HTTP_PROXY', 'SSL_CERT_FILE')}
    try:
        done = subprocess.run(
            command, env=env, capture_output=True, text=True,
            timeout=BUILD_TIMEOUT_SECONDS, check=False)
    except subprocess.TimeoutExpired as e:
        raise DependencyError('installing the packages took too long') from e
    if done.returncode != 0:
        detail = (done.stderr or done.stdout).strip().splitlines()[-3:]
        raise DependencyError(
            f'the packages could not be installed: {" ".join(detail)[:500]}')


def ensure(requirements: Sequence[str]) -> pathlib.Path | None:
    """Makes sure the folder for these pins exists and returns its path.

    Args:
        requirements: Exact pins; may be empty.

    Returns:
        The folder to put on the import path, or None if there are no pins.

    Raises:
        DependencyError: The pins are invalid or could not be installed.
    """
    pins = normalize(requirements)
    if not pins:
        return None
    name = deps_id(pins)
    final = _root() / name
    if (final / _COMPLETE).exists():
        return final / 'site'
    with _build_lock:
        if (final / _COMPLETE).exists():
            return final / 'site'
        shutil.rmtree(final, ignore_errors=True)
        building = pathlib.Path(tempfile.mkdtemp(
            prefix=f'{name}.tmp-', dir=_root()))
        try:
            (building / 'site').mkdir()
            _install(pins, building / 'site')
            (building / _COMPLETE).write_text(
                '\n'.join(pins), encoding='utf-8')
            building.rename(final)
        finally:
            shutil.rmtree(building, ignore_errors=True)
    return final / 'site'
