"""Inputs written as plain dataclasses: nothing to install to run them."""

from __future__ import annotations

import dataclasses


@dataclasses.dataclass
class SlugInput:
    """What a slug needs."""

    title: str
    max_length: int = 40
