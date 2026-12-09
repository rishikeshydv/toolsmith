"""Reads Google-style docstrings into a description and parameter notes."""

import dataclasses
import re

_SECTION = re.compile(
    r'^(Args|Arguments|Parameters|Returns?|Yields?|Raises?|Examples?|Notes?'
    r'|Attributes|See Also|Todo|Warnings?):\s*$')
_ARGS_SECTIONS = frozenset({'Args', 'Arguments', 'Parameters'})
_ENTRY = re.compile(r'^(\*{0,2}\w+)(?:\s*\([^)]*\))?\s*:\s*(.*)$')


@dataclasses.dataclass(frozen=True)
class ParsedDocstring:
    """What a docstring says about a function.

    Attributes:
        description: The text before the first section such as `Args:`, with
          wrapped lines joined and paragraphs kept apart.
        params: Maps a parameter name to its description from `Args:`.
    """

    description: str
    params: dict[str, str]


def _join_paragraphs(lines: list[str]) -> str:
    paragraphs: list[list[str]] = [[]]
    for line in lines:
        if line.strip():
            paragraphs[-1].append(line.strip())
        elif paragraphs[-1]:
            paragraphs.append([])
    return '\n\n'.join(' '.join(p) for p in paragraphs if p)


def parse(docstring: str | None) -> ParsedDocstring:
    """Splits a docstring into its description and `Args:` entries.

    Args:
        docstring: The cleaned docstring (as from `ast.get_docstring`), or
          None when the function has none.

    Returns:
        The parsed description and per-parameter notes. Both are empty when
        there is no docstring.
    """
    if not docstring:
        return ParsedDocstring('', {})

    lines = docstring.splitlines()
    description_lines: list[str] = []
    params: dict[str, str] = {}
    section: str | None = None
    current: str | None = None
    entry_indent: int | None = None
    continuation: dict[str, list[str]] = {}

    for line in lines:
        header = _SECTION.match(line)
        if header:
            section = header.group(1)
            current, entry_indent = None, None
            continue
        if section is None:
            description_lines.append(line)
            continue
        if section not in _ARGS_SECTIONS or not line.strip():
            continue
        indent = len(line) - len(line.lstrip())
        if entry_indent is None:
            entry_indent = indent
        match = _ENTRY.match(line.strip())
        if indent <= entry_indent and match:
            current = match.group(1).lstrip('*')
            params[current] = match.group(2).strip()
            continuation[current] = []
        elif current is not None:
            # Joined once at the end: re-joining on every line is quadratic.
            continuation[current].append(line.strip())

    for name, lines_after in continuation.items():
        if lines_after:
            params[name] = ' '.join(
                part for part in [params[name], *lines_after] if part)

    return ParsedDocstring(_join_paragraphs(description_lines), params)
