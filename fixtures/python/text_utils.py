"""Helpers for cleaning and summarising text."""

import re
from collections import Counter


def slugify(text: str, separator: str = "-", max_length: int | None = None) -> str:
    """Turn a title into a URL-friendly slug.

    Args:
        text: The title to convert.
        separator: Character placed between words.
        max_length: Cut the slug to this many characters, if given.

    Returns:
        The slug, in lower case.
    """
    words = re.findall(r"[a-z0-9]+", text.lower())
    slug = separator.join(words)
    return slug[:max_length] if max_length else slug


def word_count(text: str) -> int:
    """Count the words in a piece of text."""
    return len(text.split())


def top_words(
    text: str, limit: int = 5, ignore: list[str] | None = None
) -> dict[str, int]:
    """Find the most common words.

    Args:
        text: The text to scan.
        limit: How many words to return.
        ignore: Words to leave out, such as "the" and "a".
    """
    skip = set(ignore or [])
    counts = Counter(w for w in text.lower().split() if w not in skip)
    return dict(counts.most_common(limit))


async def fetch_title(url: str, timeout: float = 5.0) -> str:
    """Fetch a web page and return its title.

    Args:
        url: Address of the page.
        timeout: Seconds to wait before giving up.
    """
    raise NotImplementedError


def truncate(text, length=80):
    """Shorten text. Has no type hints, so it is not imported."""
    return text[:length]


def _normalise(text: str) -> str:
    """Private helper; not imported."""
    return " ".join(text.split())


def join_all(*parts: str) -> str:
    """Join any number of strings. *args cannot become named inputs."""
    return "".join(parts)


class TextStats:
    """Methods are not imported."""

    def summary(self) -> str:
        return "stats"
