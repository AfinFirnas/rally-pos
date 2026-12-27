"""What every response and request goes through before the routes: security
headers, a request size limit, and errors that never show internals.

Plain ASGI middleware on purpose: the live event stream must not be buffered.
"""

from __future__ import annotations

import logging
import re
from dataclasses import dataclass

from fastapi import HTTPException, status
from starlette.datastructures import Headers, MutableHeaders
from starlette.responses import JSONResponse
from starlette.types import ASGIApp, Message, Receive, Scope, Send

logger = logging.getLogger("rallypos.errors")

# The largest JSON the app sends: a ticket import of thousands of codes, or a
# booth profile with two images as data URLs.
MAX_BODY_BYTES = 2_000_000
BODY_TOO_LARGE_MESSAGE = "This request is too large."
UNEXPECTED_ERROR_MESSAGE = "Something went wrong on our side. Please try again."

HSTS = "max-age=31536000"
# The API only answers with data and photo files; nothing in it may load or frame anything.
API_CSP = "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'"
SECURITY_HEADERS = {
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Referrer-Policy": "no-referrer",
    "Permissions-Policy": "camera=(), microphone=(), geolocation=(), payment=(), usb=()",
    # Sessions, receipts and pass codes do not belong in any cache.
    "Cache-Control": "no-store",
}


class SecurityHeadersMiddleware:
    """Adds the headers unless a route set its own value."""

    def __init__(self, app: ASGIApp, *, hsts: bool, csp_exempt_paths: frozenset[str] = frozenset()) -> None:
        self.app = app
        self.headers = {**SECURITY_HEADERS, **({"Strict-Transport-Security": HSTS} if hsts else {})}
        # /docs loads its scripts from a CDN. It only exists in development.
        self.csp_exempt_paths = csp_exempt_paths

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return

        async def send_with_headers(message: Message) -> None:
            if message["type"] == "http.response.start":
                headers = MutableHeaders(scope=message)
                for name, value in self.headers.items():
                    headers.setdefault(name, value)
                if scope["path"] not in self.csp_exempt_paths:
                    headers.setdefault("Content-Security-Policy", API_CSP)
            await send(message)

        await self.app(scope, receive, send_with_headers)


@dataclass(frozen=True)
class BodyLimit:
    """The limit of one route that takes more than MAX_BODY_BYTES."""

    method: str
    path: re.Pattern[str]
    max_bytes: int
    message: str


class BodyLimitMiddleware:
    """413 for a body over MAX_BODY_BYTES, announced or not.

    `exempt_prefix` is the local photo upload, which checks the exact size its
    signed link was made for. `larger` are the routes with a limit of their own.
    """

    def __init__(
        self,
        app: ASGIApp,
        *,
        exempt_prefix: str,
        larger: tuple[BodyLimit, ...] = (),
        max_bytes: int = MAX_BODY_BYTES,
    ) -> None:
        self.app = app
        self.exempt_prefix = exempt_prefix
        self.larger = larger
        self.max_bytes = max_bytes

    def _limit(self, scope: Scope) -> tuple[int, str]:
        """(most bytes this request may have, what to answer above that)"""
        for limit in self.larger:
            if scope["method"] == limit.method and limit.path.fullmatch(scope["path"]):
                return limit.max_bytes, limit.message
        return self.max_bytes, BODY_TOO_LARGE_MESSAGE

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http" or scope["path"].startswith(self.exempt_prefix):
            await self.app(scope, receive, send)
            return

        max_bytes, too_large = self._limit(scope)
        announced = Headers(scope=scope).get("content-length", "")
        if announced.isdigit() and int(announced) > max_bytes:
            response = JSONResponse(
                {"error": too_large, "message": too_large, "detail": too_large},
                status_code=status.HTTP_413_CONTENT_TOO_LARGE,
            )
            await response(scope, receive, send)
            return

        received = 0

        async def limited_receive() -> Message:
            nonlocal received
            message = await receive()
            if message["type"] == "http.request":
                received += len(message.get("body", b""))
                if received > max_bytes:
                    raise HTTPException(status.HTTP_413_CONTENT_TOO_LARGE, detail=too_large)
            return message

        await self.app(scope, limited_receive, send)


class UnexpectedErrorMiddleware:
    """A crash is logged in full here and answered with one neutral sentence.

    It sits inside the CORS middleware: without CORS headers the browser would
    hide the answer, and the app would take the server for unreachable.
    """

    def __init__(self, app: ASGIApp) -> None:
        self.app = app

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return

        started = False

        async def track_start(message: Message) -> None:
            nonlocal started
            started = started or message["type"] == "http.response.start"
            await send(message)

        try:
            await self.app(scope, receive, track_start)
        except Exception:
            if started:
                raise
            # The path only: a query string can hold a claim token or a signed link.
            logger.exception("Unexpected error in %s %s", scope["method"], scope["path"])
            response = JSONResponse(
                {
                    "error": UNEXPECTED_ERROR_MESSAGE,
                    "message": UNEXPECTED_ERROR_MESSAGE,
                    "detail": UNEXPECTED_ERROR_MESSAGE,
                },
                status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            )
            await response(scope, receive, send)
