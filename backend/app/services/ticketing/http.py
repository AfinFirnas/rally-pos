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

from .models import TicketingConfigError
from .ssrf import private_hosts_allowed, resolve_public

T = TypeVar("T")

USER_AGENT = "RallyPOS-TicketVerification/1.0"
# No keep-alive: connections are opened to an IP address, and a reused one could
# belong to another host name behind the same address.
_LIMITS = httpx.Limits(max_connections=50, max_keepalive_connections=0)

_shared_client: httpx.AsyncClient | None = None
_shared_loop: asyncio.AbstractEventLoop | None = None
_transport_override: httpx.AsyncBaseTransport | None = None
_lock = threading.Lock()


class PublicAddressTransport(httpx.AsyncHTTPTransport):
    """Connects to the very address that passed the SSRF check.

    Checking a host name and then letting the socket layer resolve it again
    leaves a gap for DNS rebinding. Host header, SNI and certificate checks
    still use the host name.
    """

    async def handle_async_request(self, request: httpx.Request) -> httpx.Response:
        if private_hosts_allowed():
            return await super().handle_async_request(request)
        host = request.url.host
        port = request.url.port or (443 if request.url.scheme == "https" else 80)
        try:
            address = (await resolve_public(host, port))[0]
        except TicketingConfigError as exc:
            raise httpx.ConnectError(str(exc), request=request) from exc
        pinned = httpx.Request(
            request.method,
            request.url.copy_with(host=address),
            headers=request.headers,
            stream=request.stream,
            extensions={**request.extensions, "sni_hostname": host},
        )
        return await super().handle_async_request(pinned)


def _new_client() -> httpx.AsyncClient:
    return httpx.AsyncClient(
        transport=_transport_override or PublicAddressTransport(limits=_LIMITS, trust_env=False),
        follow_redirects=False,
        trust_env=False,
        headers={"User-Agent": USER_AGENT, "Accept-Encoding": "identity"},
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
