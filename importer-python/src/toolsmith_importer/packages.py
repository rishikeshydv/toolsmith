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
    'google_auth': 'google',
    'googleapis_common_protos': 'google',
    'pyzmq': 'zmq',
    'pynacl': 'nacl',
    'gitpython': 'git',
    'grpcio': 'grpc',
    'grpcio_tools': 'grpc_tools',
    'python_snappy': 'snappy',
    'python_levenshtein': 'Levenshtein',
    'pyusb': 'usb',
    'pyhumps': 'humps',
    'python_json_logger': 'pythonjsonlogger',
    'mysql_connector_python': 'mysql',
    'azure_storage_blob': 'azure',
    'azure_identity': 'azure',
}

# Agent frameworks and the agent platform's own packages: the sandbox runs one
# function with the standard library and the pinned packages, with no running
# agent, so code written against these needs the agent's own runtime. Only
# these exact top-level names match (compared in lowercase): a name that
# merely starts like one (`agents_utils`) is an ordinary library.
_AGENT_FRAMEWORKS = frozenset({
    'penguiflow', 'penguiflow_a2a', 'penguiflow_admin',
    'langchain', 'langchain_core', 'langchain_community', 'langchain_openai',
    'langchain_anthropic', 'langchain_text_splitters', 'langchain_classic',
    'langchain_experimental', 'langchain_google_genai',
    'langchain_google_vertexai', 'langchain_aws', 'langchain_mcp_adapters',
    'langgraph', 'langgraph_sdk', 'langgraph_checkpoint',
    'crewai', 'crewai_tools',
    'autogen', 'autogen_core', 'autogen_agentchat', 'autogen_ext',
    'llama_index', 'pydantic_ai', 'agents', 'agentiv', 'agentiv_common',
})

_NAME = re.compile(r'^\s*([A-Za-z0-9][A-Za-z0-9._-]*)')
_URL = re.compile(r'^[A-Za-z][A-Za-z0-9+.-]*://|^git\+|^\./|^\.\./|^/')
_EGG = re.compile(r'[#&]egg=([A-Za-z0-9][A-Za-z0-9._-]*)')
_INCLUDES = ('-r', '--requirement', '-c', '--constraint')


def is_include(line: str) -> bool:
    """Tells whether a requirement line pulls in another file (`-r x.txt`)."""
    return line.strip().split(' ', 1)[0].split('=', 1)[0] in _INCLUDES


def _pip_name(line: str) -> str | None:
    """Reads the package name from one requirement line, or None."""
    text = line.strip()
    if not text or text.startswith('#'):
        return None
    if text.startswith(('-e ', '--editable')):
        # An editable install names its package only through `#egg=`.
        found = _EGG.search(text)
        return found.group(1) if found else None
    if text.startswith('-'):
        return None
    if _URL.match(text):
        found = _EGG.search(text)
        return found.group(1) if found else None
    match = _NAME.match(text)
    return match.group(1) if match else None


def import_names(requirements: Iterable[str]) -> frozenset[str]:
    """Turns pinned requirements into the names code imports them by.

    Names are lowercase except where the library's import name is not (for
    example `PIL`); compare with `is_available`, which ignores case.

    Args:
        requirements: Requirement lines such as `numpy==1.26.0` or
          `PyYAML>=6`. Lines that are not a plain package name (URLs,
          options, `-r` includes) are ignored. A URL, `name @ url` or `-e`
          line is read through its name or its `#egg=` fragment.

    Returns:
        The import names, for example {'numpy', 'yaml'}.
    """
    found: set[str] = set()
    for line in requirements:
        name = _pip_name(line)
        if name is None:
            continue
        pip_name = re.sub(r'[-_.]+', '_', name).lower()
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
    return library.lower() in _AGENT_FRAMEWORKS
