"""Transport + error handling shared by the HTTP ticketing adapters.

Retry policy (KYUUCON 2026 spec):
  * NEVER retry 400, 401, 403, 404, 413 or 429. Re-sending a rejected lookup
    (400/404) counts toward KYUUCON's 15-minute CLIENT_TEMP_LOCKED lockout.
  * 502/503/504 and network errors / timeouts get at most ONE retry, after a
    short random jitter, and only while the time budget (2 x timeout) allows.
  * Redirects are never followed (SSRF: a 30x is treated as an upstream error).
  * At most MAX_RESPONSE_BYTES of an answer are read; a longer or compressed
    one counts as unreadable, so an endpoint cannot fill the server's memory.
"""

from __future__ import annotations

import asyncio
import json
import random
import time
from collections.abc import Callable
from dataclasses import dataclass
from datetime import datetime, timezone
from email.utils import parsedate_to_datetime
from typing import Any, Protocol

import httpx

from ..models import TicketVerificationResult

RETRYABLE_STATUSES = frozenset({502, 503, 504})
NEVER_RETRY_STATUSES = frozenset({400, 401, 403, 404, 413, 429})
MAX_ATTEMPTS = 2
MAX_RESPONSE_BYTES = 256 * 1024
DEFAULT_LOCK_SECONDS = {"CLIENT_TEMP_LOCKED": 900, "DAILY_QUOTA_EXCEEDED": 3600}
FALLBACK_LOCK_SECONDS = 60
MAX_LOCK_SECONDS = 86400


class TicketingAdapter(Protocol):
    provider_label: str

    async def lookup(self, client: httpx.AsyncClient, ticket_code: str) -> TicketVerificationResult: ...


@dataclass
class UpstreamResponse:
    status_code: int | None
    headers: httpx.Headers
    body: Any
    latency_ms: int
    attempts: int
    network_error: str | None = None
    raw_size: int = 0


def int_or_none(value: Any) -> int | None:
    try:
        return int(str(value).strip())
    except (TypeError, ValueError):
        return None


def parse_retry_after(value: str | None, *, now: datetime | None = None) -> int | None:
    if not value:
        return None
    seconds = int_or_none(value)
    if seconds is None:
        try:
            when = parsedate_to_datetime(value)
        except (TypeError, ValueError):
            return None
        if when.tzinfo is None:
            when = when.replace(tzinfo=timezone.utc)
        seconds = int((when - (now or datetime.now(timezone.utc))).total_seconds())
    return max(1, min(MAX_LOCK_SECONDS, seconds))


def error_code(body: Any) -> str | None:
    if not isinstance(body, dict):
        return None
    err = body.get("error")
    if isinstance(err, dict) and isinstance(err.get("code"), str):
        return err["code"][:64]
    if isinstance(err, str) and err.isupper():
        return err[:64]
    code = body.get("code")
    return code[:64] if isinstance(code, str) else None


def request_id(headers: httpx.Headers, body: Any) -> str | None:
    rid = headers.get("x-request-id")
    if not rid and isinstance(body, dict):
        candidate = body.get("requestId") or body.get("request_id")
        rid = candidate if isinstance(candidate, str) else None
    return rid[:128] if rid else None


def quota_fields(resp: UpstreamResponse) -> dict[str, Any]:
    return {
        "http_status": resp.status_code,
        "latency_ms": resp.latency_ms,
        "attempts": resp.attempts,
        "upstream_request_id": request_id(resp.headers, resp.body),
        "rate_limit_remaining": int_or_none(resp.headers.get("x-ratelimit-remaining")),
        "daily_quota_remaining": int_or_none(resp.headers.get("x-daily-quota-remaining")),
    }


async def _read_capped(response: httpx.Response) -> bytes | None:
    """The body, or None when it is larger than an answer may be."""
    if response.headers.get("content-encoding", "identity").strip().lower() not in {"", "identity"}:
        return None
    content = bytearray()
    async for chunk in response.aiter_bytes():
        content += chunk
        if len(content) > MAX_RESPONSE_BYTES:
            return None
    return bytes(content)


async def send_with_retry(
    client: httpx.AsyncClient,
    build_request: Callable[[float], httpx.Request],
    *,
    timeout_ms: int,
    sleep: Callable[[float], Any] = asyncio.sleep,
) -> UpstreamResponse:
    """Send, retrying once on 502/503/504/network errors within budget.

    `build_request(timeout_seconds)` is called per attempt so signed requests
    get a fresh timestamp + nonce.
    """
    timeout_s = timeout_ms / 1000
    started = time.monotonic()
    deadline = started + timeout_s * 2
    attempts = 0
    last_error: str | None = None
    while True:
        attempts += 1
        remaining = deadline - time.monotonic()
        per_attempt = max(0.05, min(timeout_s, remaining))
        try:
            response = await client.send(build_request(per_attempt), follow_redirects=False, stream=True)
            try:
                content = await _read_capped(response)
            finally:
                await response.aclose()
        except httpx.TimeoutException:
            last_error = "timeout"
            status_code = None
        except httpx.TransportError:
            last_error = "network error"
            status_code = None
        else:
            status_code = response.status_code
            body: Any = None
            if content:
                try:
                    body = json.loads(content)
                except ValueError:
                    body = None
            result = UpstreamResponse(
                status_code=status_code,
                headers=response.headers,
                body=body,
                latency_ms=int((time.monotonic() - started) * 1000),
                attempts=attempts,
                raw_size=len(content or b""),
            )
            if status_code not in RETRYABLE_STATUSES:
                return result

        retry_ok = attempts < MAX_ATTEMPTS and (deadline - time.monotonic()) > 0.25
        if not retry_ok:
            if status_code is not None:
                return result
            return UpstreamResponse(
                status_code=None,
                headers=httpx.Headers(),
                body=None,
                latency_ms=int((time.monotonic() - started) * 1000),
                attempts=attempts,
                network_error=last_error,
            )
        await sleep(random.uniform(0.05, 0.2))


def upstream_failure(resp: UpstreamResponse, provider: str) -> TicketVerificationResult | None:
    """Map every non-200 answer to a result, or None when the caller should parse a 200."""
    base = quota_fields(resp)
    code = error_code(resp.body)
    if resp.status_code is None:
        what = "timed out" if resp.network_error == "timeout" else "could not be reached"
        return TicketVerificationResult(
            valid=False,
            status="UPSTREAM_ERROR",
            warning_message=f"{provider} {what}. Try again in a moment.",
            **base,
        )
    status_code = resp.status_code
    if status_code == 200:
        return None
    if status_code == 404:
        return TicketVerificationResult(
            valid=False,
            status="NOT_FOUND",
            upstream_error_code=code,
            warning_message="Ticket code not found.",
            **base,
        )
    if status_code == 429:
        retry_after = parse_retry_after(resp.headers.get("retry-after")) or DEFAULT_LOCK_SECONDS.get(
            code or "", FALLBACK_LOCK_SECONDS
        )
        reason = {
            "CLIENT_TEMP_LOCKED": f"{provider} temporarily locked this client after repeated invalid lookups.",
            "RATE_LIMIT_EXCEEDED": f"{provider} rate limit reached.",
            "DAILY_QUOTA_EXCEEDED": f"{provider} daily lookup quota is used up.",
        }.get(code or "", f"{provider} is throttling lookups.")
        return TicketVerificationResult(
            valid=False,
            status="TEMP_LOCKED",
            upstream_error_code=code or "TOO_MANY_REQUESTS",
            retry_after_seconds=retry_after,
            warning_message=f"{reason} Lookups paused for {retry_after}s.",
            **base,
        )
    messages = {
        400: f"{provider} rejected the request format (400). Check the integration settings.",
        401: f"{provider} rejected the API key (401). Re-enter the key in Ticket Verification settings.",
        403: f"{provider} refused this API key for ticket lookups (403).",
        413: f"{provider} rejected the request as too large (413).",
    }
    if 300 <= status_code < 400:
        message = f"{provider} answered with a redirect ({status_code}); redirects are not followed."
    elif status_code >= 500:
        message = f"{provider} is unavailable ({status_code}). Try again in a moment."
    else:
        message = messages.get(status_code, f"{provider} returned an unexpected status ({status_code}).")
    return TicketVerificationResult(
        valid=False,
        status="UPSTREAM_ERROR",
        upstream_error_code=code,
        warning_message=message,
        **base,
    )


def rejected_locally(message: str) -> TicketVerificationResult:
    """Pre-flight rejection: nothing was sent upstream."""
    return TicketVerificationResult(valid=False, status="NOT_FOUND", warning_message=message)


def apply_pass_filter(
    result: TicketVerificationResult, accepted_event_ids: tuple[str, ...]
) -> TicketVerificationResult:
    if result.status != "VALID" or not accepted_event_ids:
        return result
    if result.external_event_id in accepted_event_ids:
        return result
    label = result.external_event_title or result.external_event_id or "this pass"
    return result.with_updates(
        valid=False,
        status="PASS_MISMATCH",
        warning_message=f"{label} is not accepted for this event.",
    )
