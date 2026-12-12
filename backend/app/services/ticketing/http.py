"""Shared httpx.AsyncClient (connection pooling) and the sync -> async bridge.

The client is opened in the FastAPI lifespan on the server's event loop.
Route handlers are sync (psycopg runs in worker threads), so they submit the
lookup coroutine to that loop with run_coroutine_threadsafe and wait for it.
Outside the server (scripts, direct-call tests) a short-lived client on a
private event loop is used instead.
"""

from __future__ import annotations

import asyncio
import threading
from collections.abc import Awaitable, Callable
from typing import TypeVar

import httpx

T = TypeVar("T")

USER_AGENT = "RallyPOS-TicketVerification/1.0"
_LIMITS = httpx.Limits(max_connections=50, max_keepalive_connections=20, keepalive_expiry=30.0)

_shared_client: httpx.AsyncClient | None = None
_shared_loop: asyncio.AbstractEventLoop | None = None
_transport_override: httpx.AsyncBaseTransport | None = None
_lock = threading.Lock()


def _new_client() -> httpx.AsyncClient:
    return httpx.AsyncClient(
        transport=_transport_override,
        limits=_LIMITS,
        follow_redirects=False,
        trust_env=False,
        headers={"User-Agent": USER_AGENT},
    )


async def startup() -> None:
    """Lifespan hook: open the pooled client on the running loop."""
    global _shared_client, _shared_loop
    with _lock:
        if _shared_client is None:
            _shared_client = _new_client()
            _shared_loop = asyncio.get_running_loop()


async def shutdown() -> None:
    global _shared_client, _shared_loop
    with _lock:
        client, _shared_client, _shared_loop = _shared_client, None, None
    if client is not None:
        await client.aclose()


def set_transport_override(transport: httpx.AsyncBaseTransport | None) -> None:
    """Tests: route every upstream call through e.g. httpx.MockTransport."""
    global _transport_override
    _transport_override = transport


def run_with_client(fn: Callable[[httpx.AsyncClient], Awaitable[T]], *, timeout_s: float = 30.0) -> T:
    """Run `fn(client)` from synchronous code and return its result."""
    client, loop = _shared_client, _shared_loop
    if client is not None and loop is not None and loop.is_running():
        try:
            running = asyncio.get_running_loop()
        except RuntimeError:
            running = None
        if running is not loop:
            future = asyncio.run_coroutine_threadsafe(fn(client), loop)
            return future.result(timeout=timeout_s)

    async def _once() -> T:
        async with _new_client() as temp:
            return await fn(temp)

    return asyncio.run(_once())
