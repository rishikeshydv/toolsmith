"""Small scheduling utilities."""

import datetime
from pathlib import Path
from typing import Callable, Literal, Optional


def days_between(start: datetime.date, end: datetime.date) -> int:
    """Return the number of days from start to end."""
    return (end - start).days


def next_weekday(
    day: datetime.date,
    weekday: Literal["mon", "tue", "wed", "thu", "fri"] = "mon",
) -> datetime.date:
    """Find the next given weekday after a date.

    Args:
        day: The date to start from.
        weekday: Which weekday to look for.
    """
    names = ["mon", "tue", "wed", "thu", "fri"]
    delta = (names.index(weekday) - day.weekday()) % 7 or 7
    return day + datetime.timedelta(days=delta)


def export_calendar(
    events: list[dict[str, str]], destination: Path, include_all_day: bool = True
) -> int:
    """Write events to a calendar file and return how many were written.

    Args:
        events: Each event as a mapping of field name to text.
        destination: File to write.
        include_all_day: Whether all-day events are included.
    """
    destination.write_text("\n".join(e.get("title", "") for e in events))
    return len(events)


def schedule_meeting(
    title: str, attendees: Optional[list[str]] = None, duration_minutes: int = 30
) -> dict[str, str]:
    """Create a meeting and return its details."""
    return {"title": title, "duration": str(duration_minutes)}


def parse_ics(raw: bytes) -> list[str]:
    """Read an .ics file. The bytes type has no JSON equivalent."""
    return raw.decode().splitlines()


def on_change(handler: Callable[[], None]) -> None:
    """Register a callback. Callables cannot be sent as JSON."""
    handler()
