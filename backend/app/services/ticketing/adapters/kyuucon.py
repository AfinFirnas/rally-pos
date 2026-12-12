"""KYUUCON 2026 External Ticket Lookup API adapter.

    POST https://kyuucon-api.jagadsaga.group/v1/external/tickets/lookup
    Content-Type: application/json
    Authorization: Bearer <api_key>                 (never in the query string)
    X-Kyuu-Timestamp / X-Kyuu-Nonce / X-Kyuu-Signature   (when HMAC is on)

Signature: v1=<lowercase hex HMAC-SHA256(signing_secret, canonical)> with

    canonical = "POST\\n{url_path}\\n{timestamp}\\n{nonce}\\n{sha256_hex(raw_body)}"

over the exact UTF-8 body bytes sent on the wire.

Body (the API rejects unknown fields with 400):
    ticketCode   always, trimmed + uppercased
    eventId      only for a single-event lock (exactly one accepted event id);
                 multi-pass configs omit it and check data.event.id locally
    fields       only when 1-12 scopes are configured

Responses are Cache-Control: no-store, so nothing here caches: every call is
a fresh upstream lookup.
"""

from __future__ import annotations

import hashlib
import hmac
import json
import re
import secrets
import time
from collections.abc import Callable
from typing import Any
from urllib.parse import urlsplit

import httpx

from ..models import TicketingConfig, TicketVerificationResult
from ..ssrf import Resolver, ensure_public_url
from .base import (
    UpstreamResponse,
    apply_pass_filter,
    quota_fields,
    rejected_locally,
    send_with_retry,
    upstream_failure,
)

MAX_BODY_BYTES = 4096
MAX_FIELDS = 12
TICKET_CODE_RE = re.compile(r"^[A-Z0-9]+(?:-[A-Z0-9]+)*$")
TICKET_CODE_MIN = 6
TICKET_CODE_MAX = 64
NONCE_RE = re.compile(r"^[A-Za-z0-9_-]{24,36}$")
INVALID_FORMAT_MESSAGE = "Ticket code format is not valid (letters, digits and dashes, 6-64 characters)."


def sha256_hex(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def canonical_string(url_path: str, timestamp: str, nonce: str, raw_body: bytes) -> str:
    return f"POST\n{url_path}\n{timestamp}\n{nonce}\n{sha256_hex(raw_body)}"


def compute_signature(signing_secret: str, url_path: str, timestamp: str, nonce: str, raw_body: bytes) -> str:
    digest = hmac.new(
        signing_secret.encode("utf-8"),
        canonical_string(url_path, timestamp, nonce, raw_body).encode("utf-8"),
        hashlib.sha256,
    ).hexdigest()
    return f"v1={digest}"


def new_nonce() -> str:
    nonce = secrets.token_urlsafe(24)  # 32 chars of [A-Za-z0-9_-]
    assert NONCE_RE.fullmatch(nonce)
    return nonce


def preflight_ticket_code(raw: str | None) -> str | None:
    """Normalized code, or None if it is obviously not a ticket code.

    Garbage never reaches KYUUCON, where a 400/404 counts toward the
    15-minute CLIENT_TEMP_LOCKED lockout.
    """
    code = (raw or "").strip().upper()
    if not (TICKET_CODE_MIN <= len(code) <= TICKET_CODE_MAX) or not TICKET_CODE_RE.fullmatch(code):
        return None
    return code


def _str_or_none(value: Any, limit: int = 160) -> str | None:
    if isinstance(value, str) and value.strip():
        return value.strip()[:limit]
    return None


def parse_lookup_success(resp: UpstreamResponse, accepted_event_ids: tuple[str, ...]) -> TicketVerificationResult:
    """Interpret a 200 lookup body (`{"data": {...}}` or the bare object)."""
    base = quota_fields(resp)
    payload = resp.body
    data = payload.get("data") if isinstance(payload, dict) and isinstance(payload.get("data"), dict) else payload
    if not isinstance(data, dict):
        return TicketVerificationResult(
            valid=False,
            status="UPSTREAM_ERROR",
            warning_message="Ticketing provider returned an unreadable response.",
            **base,
        )

    raw_status = data.get("ticketStatus")
    ticket_status = raw_status.strip().upper() if isinstance(raw_status, str) else None
    event = data.get("event") if isinstance(data.get("event"), dict) else {}
    event_id = _str_or_none(event.get("id"), 120)
    event_title = _str_or_none(event.get("title"))
    tier = event_title or _str_or_none(event.get("category"))
    common = {
        "external_event_id": event_id,
        "external_event_title": event_title,
        "ticket_tier": tier,
        **base,
    }

    # UNPAID / INACTIVE: holder and checkIn are treated as absent.
    if ticket_status in ("UNPAID", "INACTIVE"):
        message = (
            "Ticket has not been paid yet." if ticket_status == "UNPAID" else "Ticket is no longer active."
        )
        return TicketVerificationResult(
            valid=False, status=ticket_status, ticket_status=ticket_status, warning_message=message, **common
        )

    if data.get("valid") is True and ticket_status == "PAID":
        holder_assigned = data.get("holderAssigned") is True
        holder = data.get("holder") if holder_assigned and isinstance(data.get("holder"), dict) else {}
        check_in = data.get("checkIn") if isinstance(data.get("checkIn"), dict) else None
        scanned = None
        if check_in is not None:
            value = check_in.get("scanned", check_in.get("checkedIn"))
            scanned = value if isinstance(value, bool) else None
        result = TicketVerificationResult(
            valid=True,
            status="VALID",
            ticket_status="PAID",
            holder_assigned=holder_assigned,
            holder_name=_str_or_none(holder.get("name") or holder.get("displayName"), 120),
            holder_pairwise_id=_str_or_none(holder.get("pairwiseId"), 120),
            check_in_scanned=scanned,
            warning_message=None if holder_assigned else "Ticket is paid but no holder name is assigned yet.",
            **common,
        )
        return apply_pass_filter(result, accepted_event_ids)

    return TicketVerificationResult(
        valid=False,
        status="INACTIVE" if ticket_status == "PAID" else "NOT_FOUND",
        ticket_status="PAID" if ticket_status == "PAID" else None,
        warning_message="Ticket is not valid.",
        **common,
    )


class KyuuconAdapter:
    provider_label = "KYUUCON"

    def __init__(
        self,
        config: TicketingConfig,
        *,
        resolver: Resolver | None = None,
        check_ssrf: bool = True,
        clock: Callable[[], float] = time.time,
        nonce_factory: Callable[[], str] = new_nonce,
    ) -> None:
        self.config = config
        self._resolver = resolver
        self._check_ssrf = check_ssrf
        self._clock = clock
        self._nonce_factory = nonce_factory

    # ------------------------------------------------------------ request parts
    @property
    def url_path(self) -> str:
        return urlsplit(self.config.endpoint_url.strip()).path or "/"

    def build_body(self, ticket_code: str) -> bytes:
        body: dict[str, Any] = {"ticketCode": ticket_code.strip().upper()}
        accepted = self.config.accepted_event_ids
        if len(accepted) == 1:  # single-event lock
            body["eventId"] = accepted[0]
        fields = [f for f in self.config.requested_fields if f][:MAX_FIELDS]
        if fields:
            body["fields"] = fields
        raw = json.dumps(body, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
        if len(raw) > MAX_BODY_BYTES:
            raise ValueError("KYUUCON lookup body exceeds 4 KB.")
        return raw

    def build_headers(self, raw_body: bytes) -> dict[str, str]:
        headers = {"Content-Type": "application/json", "Accept": "application/json"}
        if self.config.api_key:
            headers["Authorization"] = f"Bearer {self.config.api_key}"
        if self.config.hmac_enabled and self.config.signing_secret:
            timestamp = str(int(self._clock()))
            nonce = self._nonce_factory()
            headers["X-Kyuu-Timestamp"] = timestamp
            headers["X-Kyuu-Nonce"] = nonce
            headers["X-Kyuu-Signature"] = compute_signature(
                self.config.signing_secret, self.url_path, timestamp, nonce, raw_body
            )
        return headers

    # ------------------------------------------------------------------- lookup
    async def lookup(self, client: httpx.AsyncClient, ticket_code: str) -> TicketVerificationResult:
        code = preflight_ticket_code(ticket_code)
        if code is None:
            return rejected_locally(INVALID_FORMAT_MESSAGE)
        if not self.config.api_key:
            return TicketVerificationResult(
                valid=False,
                status="UPSTREAM_ERROR",
                warning_message=f"{self.provider_label} API key is not configured.",
            )
        if self._check_ssrf:
            await ensure_public_url(self.config.endpoint_url, require_https=True, resolver=self._resolver)

        raw_body = self.build_body(code)
        url = self.config.endpoint_url.strip()

        def build(timeout_s: float) -> httpx.Request:
            return client.build_request(
                "POST",
                url,
                content=raw_body,
                headers=self.build_headers(raw_body),
                timeout=httpx.Timeout(timeout_s),
            )

        resp = await send_with_retry(client, build, timeout_ms=self.config.timeout_ms)
        failure = upstream_failure(resp, self.provider_label)
        if failure is not None:
            return failure
        return parse_lookup_success(resp, self.config.accepted_event_ids)
