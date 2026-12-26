"""Organizer Void PIN: constant-time comparison, and the in-process limiter
that name checks use. Wrong PINs are counted in rate_limit (limits.VOID_PIN)."""

from __future__ import annotations

import hmac
import math
import threading
import time
from collections import deque
from collections.abc import Callable

from ..rate_limit import wait_text

INVALID_VOID_PIN_MESSAGE = "INVALID_VOID_PIN: Invalid Organizer Admin PIN."
VOID_PIN_UNREADABLE_MESSAGE = (
    "This event's Void PIN can't be checked right now. Ask the organizer to set a new one in Edit Event."
)


def void_pin_locked_message(retry_after_seconds: int) -> str:
    return (
        "VOID_PIN_LOCKED: Too many incorrect Void PIN attempts. "
        f"Try again in {wait_text(retry_after_seconds)}."
    )


def void_pin_matches(provided: str, expected: str | None) -> bool:
    """Constant-time PIN check (no early exit on the first differing digit)."""
    return hmac.compare_digest(
        (provided or "").encode("utf-8"),
        (expected or "").encode("utf-8"),
    )


class SlidingWindowLimiter:
    """Per-key sliding window over FAILED attempts only (in-process, thread-safe).

    `retry_after(key)` is None while fewer than `max_failures` failures happened
    in the last `window_seconds`; otherwise it is the whole seconds until the
    oldest of them leaves the window.
    """

    def __init__(
        self,
        max_failures: int,
        window_seconds: float,
        clock: Callable[[], float] = time.monotonic,
    ) -> None:
        self.max_failures = max_failures
        self.window_seconds = window_seconds
        self._clock = clock
        self._failures: dict[str, deque[float]] = {}
        self._lock = threading.Lock()

    def _prune(self, key: str, now: float) -> deque[float] | None:
        bucket = self._failures.get(key)
        if bucket is None:
            return None
        while bucket and now - bucket[0] >= self.window_seconds:
            bucket.popleft()
        if not bucket:
            del self._failures[key]
            return None
        return bucket

    def retry_after(self, key: str) -> int | None:
        with self._lock:
            now = self._clock()
            bucket = self._prune(key, now)
            if bucket is None or len(bucket) < self.max_failures:
                return None
            return max(1, math.ceil(self.window_seconds - (now - bucket[0])))

    def record_failure(self, key: str) -> None:
        with self._lock:
            now = self._clock()
            bucket = self._prune(key, now)
            if bucket is None:
                bucket = self._failures[key] = deque()
            bucket.append(now)

    def reset(self, key: str | None = None) -> None:
        with self._lock:
            if key is None:
                self._failures.clear()
            else:
                self._failures.pop(key, None)
