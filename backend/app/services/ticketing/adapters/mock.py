"""Mock KYUUCON 2026 upstream for Demo Mode, organizer dry runs and tests.

MockTicketingAdapter is the real KyuuconAdapter (same body, headers, HMAC,
retry and parsing code) wired to an in-process httpx.MockTransport instead
of the network, so a mock lookup exercises every line a live one does.

Sample codes (mirrored in frontend/src/lib/ticketVerification.ts):

    KYC26-VALID-0001       PAID, holder Akira Kazama, PRE SALE Day 1 Pass
    KYC26-UNASSIGNED-0002  PAID, holderAssigned: false, PRE SALE Day 2 Pass
    KYC26-UNPAID-0003      UNPAID
    KYC26-NOTFOUND-404     404 NOT_FOUND (as is any other unknown code)
    KYC26-WRONGDAY-0004    PAID, ON SITE Day 3 Pass (PASS_MISMATCH when the
                           accepted pass list is set)
    KYC26-INACTIVE-0005    INACTIVE (refunded)
    KYC26-OUTAGE-0503      503 (exercises the bounded retry + failure policy)
"""

from __future__ import annotations

import hashlib
import hmac
import json
import secrets
from dataclasses import replace
from typing import Any

import httpx

from ..models import TicketingConfig, TicketVerificationResult
from .kyuucon import KyuuconAdapter, canonical_string

MOCK_ENDPOINT = "https://mock.kyuucon.invalid/v1/external/tickets/lookup"
MOCK_API_KEY = "mock-demo-key"

_DAY1 = {"id": "kyuucon-presale-day1", "title": "PRE SALE Day 1 Pass", "category": "presale"}
_DAY2 = {"id": "kyuucon-presale-day2", "title": "PRE SALE Day 2 Pass", "category": "presale"}
_DAY3 = {"id": "kyuucon-onsite-day3", "title": "ON SITE Day 3 Pass", "category": "onsite"}

MOCK_TICKETS: dict[str, dict[str, Any]] = {
    "KYC26-VALID-0001": {
        "valid": True,
        "ticketStatus": "PAID",
        "holderAssigned": True,
        "holder": {"name": "Akira Kazama", "pairwiseId": "kh_mock_akira0001"},
        "event": _DAY1,
        "checkIn": {"scanned": False},
    },
    "KYC26-UNASSIGNED-0002": {
        "valid": True,
        "ticketStatus": "PAID",
        "holderAssigned": False,
        "event": _DAY2,
        "checkIn": {"scanned": False},
    },
    "KYC26-UNPAID-0003": {"valid": False, "ticketStatus": "UNPAID", "event": _DAY1},
    "KYC26-WRONGDAY-0004": {
        "valid": True,
        "ticketStatus": "PAID",
        "holderAssigned": True,
        "holder": {"name": "Rin Tohsaka", "pairwiseId": "kh_mock_rin0004"},
        "event": _DAY3,
        "checkIn": {"scanned": False},
    },
    "KYC26-INACTIVE-0005": {"valid": False, "ticketStatus": "INACTIVE", "event": _DAY2},
}
MOCK_OUTAGE_CODE = "KYC26-OUTAGE-0503"
MOCK_ACCEPTED_EVENT_IDS = ("kyuucon-presale-day1", "kyuucon-presale-day2", "kyuucon-presale-2day")


def mock_kyuucon_handler(signing_secret: str | None = None):
    """An httpx MockTransport handler that behaves like the KYUUCON API."""

    def handler(request: httpx.Request) -> httpx.Response:
        request_id = f"mock-{secrets.token_hex(6)}"
        headers = {
            "X-Request-Id": request_id,
            "X-RateLimit-Remaining": "119",
            "X-Daily-Quota-Remaining": "9876",
            "Cache-Control": "no-store, private, max-age=0",
        }

        def error(status: int, code: str) -> httpx.Response:
            body = {"error": {"code": code, "message": code.replace("_", " ").lower()}, "requestId": request_id}
            return httpx.Response(status, json=body, headers=headers)

        if not request.headers.get("authorization", "").startswith("Bearer "):
            return error(401, "UNAUTHORIZED")
        raw = request.content
        if len(raw) > 4096:
            return error(413, "PAYLOAD_TOO_LARGE")
        if signing_secret:
            ts = request.headers.get("x-kyuu-timestamp", "")
            nonce = request.headers.get("x-kyuu-nonce", "")
            expected = "v1=" + hmac.new(
                signing_secret.encode("utf-8"),
                canonical_string(request.url.path, ts, nonce, raw).encode("utf-8"),
                hashlib.sha256,
            ).hexdigest()
            if not hmac.compare_digest(expected, request.headers.get("x-kyuu-signature", "")):
                return error(401, "INVALID_SIGNATURE")
        try:
            body = json.loads(raw)
        except ValueError:
            return error(400, "INVALID_JSON")
        if not isinstance(body, dict) or set(body) - {"ticketCode", "eventId", "fields"}:
            return error(400, "UNKNOWN_FIELD")
        code = str(body.get("ticketCode", ""))
        if code == MOCK_OUTAGE_CODE:
            return error(503, "SERVICE_UNAVAILABLE")
        ticket = MOCK_TICKETS.get(code)
        if ticket is None:
            return error(404, "TICKET_NOT_FOUND")
        locked_event = body.get("eventId")
        if locked_event and ticket.get("event", {}).get("id") != locked_event:
            return error(404, "TICKET_NOT_FOUND")
        return httpx.Response(200, json={"data": ticket, "requestId": request_id}, headers=headers)

    return handler


class MockTicketingAdapter:
    provider_label = "Mock KYUUCON"

    def __init__(self, config: TicketingConfig) -> None:
        mock_config = replace(
            config,
            endpoint_url=MOCK_ENDPOINT,
            api_key=config.api_key or MOCK_API_KEY,
        )
        self._inner = KyuuconAdapter(mock_config, check_ssrf=False)
        self._inner.provider_label = self.provider_label
        self._signing_secret = mock_config.signing_secret if mock_config.hmac_enabled else None

    async def lookup(self, client: httpx.AsyncClient, ticket_code: str) -> TicketVerificationResult:
        transport = httpx.MockTransport(mock_kyuucon_handler(self._signing_secret))
        async with httpx.AsyncClient(transport=transport) as mock_client:
            return await self._inner.lookup(mock_client, ticket_code)
