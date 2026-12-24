"""Small stand-ins shared by the test modules (tests/ is on sys.path under pytest)."""

from __future__ import annotations

from types import SimpleNamespace
from typing import Any


def fake_request(host: str = "203.0.113.7") -> Any:
    """The only part of a Request the sign-in and limit code reads: the caller's address."""
    return SimpleNamespace(client=SimpleNamespace(host=host))
