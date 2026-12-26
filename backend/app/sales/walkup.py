"""Walk-up sales and single-use Claim Receipt tokens (Phase 10, migration 006).

A walk-up sale is a POS sale without a visitor. It is booked against the
booth at once (booth sales, tenant lifetime sales) and gets a claim token:

    claim_token       secrets.token_urlsafe(24): 32 URL-safe chars, 192 bits
    claim_expires_at  sale time + CLAIM_TTL

A signed-in visitor who opens /claim/<token> before it expires binds the sale
to their event pass (POST /api/orders/claim): their Dual-IDR balances and the
booth stamp are applied then. The booth can revoke a sniped claim
(POST /api/orders/{id}/revoke-claim), which reverses the visitor credit and
issues a fresh token.
"""

from __future__ import annotations

import secrets
from datetime import datetime, timedelta
from typing import Any

from fastapi import HTTPException, status

from ..identity.privacy import ANONYMOUS_HANDLE

# Long enough to sign up and find the emailed code (10 minutes) while standing
# at the booth. The first claim wins; the booth can revoke a wrong one.
CLAIM_TTL = timedelta(minutes=15)
CLAIM_TOKEN_BYTES = 24

WALK_UP_LABEL = "Walk-Up"
UNCLAIMED_LABEL = "Unclaimed"

MIGRATION_006_MISSING = (
    "Walk-up sales and dynamic QRIS are not available yet: "
    "apply sql/migrations/006_phase10_tier1_qris_claim.sql."
)

CLAIM_NOT_FOUND_MESSAGE = "This claim link is not valid. Ask the booth to show the Claim QR again."
CLAIM_TAKEN_MESSAGE = "This receipt was already claimed by another visitor. Ask the booth for help."
CLAIM_EXPIRED_MESSAGE = "This Claim QR has expired. Ask the booth to show a fresh one."
CLAIM_VOIDED_MESSAGE = "This sale was voided by the booth, so there is nothing to claim."
NOT_WALK_UP_MESSAGE = "Only walk-up sales have a claim receipt."


def new_claim_token() -> str:
    return secrets.token_urlsafe(CLAIM_TOKEN_BYTES)


def claim_expiry(now: datetime) -> datetime:
    return now + CLAIM_TTL


def check_in_required_message(event_name: str) -> str:
    return (
        f"CHECK_IN_REQUIRED: Check in to {event_name} with your Event Ticket Code first, "
        "then open this claim link again. The receipt stays reserved until the QR expires."
    )


def migration_006_missing() -> HTTPException:
    return HTTPException(status_code=status.HTTP_503_SERVICE_UNAVAILABLE, detail=MIGRATION_006_MISSING)


def public_handle(user: dict[str, Any] | None) -> str:
    """Leaderboard-style handle: the live stream reaches every viewer of the event."""
    if not user:
        return "Visitor"
    if user.get("anonymous_leaderboard"):
        return ANONYMOUS_HANDLE
    return str(user.get("username") or "Visitor")


def merge_flag_reasons(existing: str | None, extra: str | None) -> str | None:
    parts: list[str] = []
    for text in (existing, extra):
        for part in (text or "").split("; "):
            part = part.strip()
            if part and part not in parts:
                parts.append(part)
    return "; ".join(parts) or None
