"""A self-contained tool whose input is a model class from another file."""

from __future__ import annotations

from ..inputs import SlugInput


def slug_for(args: SlugInput) -> str:
    """Turns a title into a lowercase, dash-separated slug."""
    text = "".join(c if c.isalnum() else "-" for c in args.title.lower())
    return "-".join(part for part in text.split("-") if part)[: args.max_length]
