"""In-flight request coalescing (double-tap protection), never a cache.

Two identical lookups that overlap in time share ONE upstream call. The
entry is dropped the moment that call finishes, so the next scan always
performs a fresh lookup (KYUUCON answers with Cache-Control: no-store).
"""

from __future__ import annotations

import asyncio
from collections.abc import Awaitable, Callable, Hashable
from typing import Any, TypeVar

T = TypeVar("T")


class Singleflight:
    def __init__(self) -> None:
        self._calls: dict[tuple[int, Hashable], asyncio.Future[Any]] = {}

    def in_flight(self) -> int:
        return len(self._calls)

    async def do(self, key: Hashable, fn: Callable[[], Awaitable[T]]) -> tuple[T, bool]:
        """Returns (result, shared): shared is True for a coalesced duplicate."""
        loop = asyncio.get_running_loop()
        slot = (id(loop), key)
        existing = self._calls.get(slot)
        if existing is not None:
            return await asyncio.shield(existing), True

        future: asyncio.Future[Any] = loop.create_future()
        self._calls[slot] = future
        try:
            result = await fn()
        except BaseException as exc:
            if not future.done():
                future.set_exception(exc)
                future.exception()  # mark retrieved: no "never retrieved" warning
            raise
        else:
            if not future.done():
                future.set_result(result)
            return result, False
        finally:
            self._calls.pop(slot, None)
