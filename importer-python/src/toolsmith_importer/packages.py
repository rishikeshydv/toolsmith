"""Which libraries a server has, and which the sandbox can never provide.

A server pins its Python requirements by pip name (`PyYAML==6.0`), but code
imports them by import name (`import yaml`). This module maps one to the
other, so that an import can be judged against the pins.
"""

import re
from collections.abc import Iterable

# Pip names (lowercase, with `-`, `_` and `.` all written as `_`) whose import
# name is not the same word.
_IMPORT_NAMES = {
    'pyyaml': 'yaml',
    'scikit_learn': 'sklearn',
    'scikit_image': 'skimage',
    'pillow': 'PIL',
    'opencv_python': 'cv2',
    'opencv_python_headless': 'cv2',
    'opencv_contrib_python': 'cv2',
    'opencv_contrib_python_headless': 'cv2',
    'beautifulsoup4': 'bs4',
    'python_dateutil': 'dateutil',
    'attrs': 'attr',
    'protobuf': 'google',
    'pyjwt': 'jwt',
    'python_dotenv': 'dotenv',
    'psycopg2_binary': 'psycopg2',
    'psycopg_binary': 'psycopg',
    'mysqlclient': 'MySQLdb',
    'pycryptodome': 'Crypto',
    'pycryptodomex': 'Cryptodome',
    'python_jose': 'jose',
    'python_magic': 'magic',
    'python_slugify': 'slugify',
    'pyserial': 'serial',
    'dnspython': 'dns',
    'websocket_client': 'websocket',
    'ruamel_yaml': 'ruamel',
    'msgpack_python': 'msgpack',
    'pymupdf': 'fitz',
    'pyopenssl': 'OpenSSL',
    'python_multipart': 'multipart',
    'faiss_cpu': 'faiss',
    'tensorflow_cpu': 'tensorflow',
    'google_cloud_storage': 'google',
    'google_cloud_bigquery': 'google',
    'google_api_python_client': 'googleapiclient',
}

# Agent frameworks and the agent platform's own packages: the sandbox runs one
# function with the standard library and the pinned packages, with no running
# agent, so code written against these needs the agent's own runtime. A name
# matches itself and anything that continues it with `_` (`langchain_core`).
_AGENT_FRAMEWORKS = frozenset({
    'penguiflow', 'langchain', 'langgraph', 'crewai', 'autogen',
    'llama_index', 'pydantic_ai', 'agents', 'agentiv',
})

_NAME = re.compile(r'^\s*([A-Za-z0-9][A-Za-z0-9._-]*)')


def import_names(requirements: Iterable[str]) -> frozenset[str]:
    """Turns pinned requirements into the names code imports them by.

    Names are lowercase except where the library's import name is not (for
    example `PIL`); compare with `is_available`, which ignores case.

    Args:
        requirements: Requirement lines such as `numpy==1.26.0` or
          `PyYAML>=6`. Lines that are not a plain package name (URLs,
          options) are ignored.

    Returns:
        The import names, for example {'numpy', 'yaml'}.
    """
    found: set[str] = set()
    for line in requirements:
        match = _NAME.match(line)
        if match is None or line.lstrip().startswith(('-', 'git+')):
            continue
        pip_name = re.sub(r'[-_.]+', '_', match.group(1)).lower()
        found.add(_IMPORT_NAMES.get(pip_name, pip_name).lower())
        # `pillow` is imported as PIL, but the pip name itself is also kept:
        # a package may ship a module of the same name.
        found.add(pip_name)
    return frozenset(found)


def is_available(library: str, available: frozenset[str]) -> bool:
    """Tells whether an imported library is among the available names."""
    return library.lower() in available


def is_agent_framework(library: str) -> bool:
    """Tells whether a library is an agent framework the sandbox lacks."""
    name = library.lower()
    return any(
        name == framework or name.startswith(framework + '_')
        for framework in _AGENT_FRAMEWORKS)
