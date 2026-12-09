"""Stock helpers. Only the names in __all__ are public."""

from dataclasses import dataclass

__all__ = ["restock", "price_with_tax"]


@dataclass
class Item:
    sku: str
    quantity: int


def restock(sku: str, quantity: int) -> bool:
    """Add stock for a product.

    Args:
        sku: The product code.
        quantity: How many units arrived.
    """
    return quantity > 0


def price_with_tax(price: float, rate: float = 0.2) -> float:
    """Add tax to a price."""
    return round(price * (1 + rate), 2)


def audit_log(entry: str) -> None:
    """Typed, but not listed in __all__, so it is not imported."""


def describe(item: Item) -> str:
    """Not in __all__, and Item is a user-defined type."""
    return f"{item.sku} x{item.quantity}"
