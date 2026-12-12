"""Map verification outcomes to user-facing messages and HTTP errors.

403  the ticket itself was rejected (UNPAID / INACTIVE / NOT_FOUND / PASS_MISMATCH)
503  the provider could not answer and failure_policy did not let it through;
     carries Retry-After when the provider asked lookups to pause. Callers
     raise this BEFORE consuming anything (e.g. a claim token), so a retry works.
"""

from __future__ import annotations

import math
from datetime import datetime, timezone

from fastapi import HTTPException, status

from .models import REJECTED_STATUSES, VerificationOutcome

TICKET_PREFIX = "Ticket not verified: "
TICKET_NOT_LINKED_MESSAGE = (
    "Ticket not verified: this pass has no event ticket linked yet. "
    "Check in with your ticket code to link it."
)
TICKET_SERVICE_UNAVAILABLE_MESSAGE = (
    "Ticket verification is temporarily unavailable. Nothing was charged or claimed; please retry in a moment."
)

_REASONS = {
    "UNPAID": "this ticket has not been paid yet.",
    "INACTIVE": "this ticket is no longer active (cancelled or refunded).",
    "NOT_FOUND": "the ticketing provider does not recognize this ticket code.",
}


def outcome_message(outcome: VerificationOutcome) -> str:
    result = outcome.result
    if result.status == "PASS_MISMATCH":
        label = result.external_event_title or result.external_event_id or "This pass"
        return f"{TICKET_PREFIX}{label} is not valid for this event day."
    if result.status in REJECTED_STATUSES:
        return TICKET_PREFIX + _REASONS.get(result.status, "the ticket was rejected.")
    return TICKET_SERVICE_UNAVAILABLE_MESSAGE


def retry_after_seconds(outcome: VerificationOutcome) -> int | None:
    if outcome.result.retry_after_seconds:
        return int(outcome.result.retry_after_seconds)
    if outcome.locked_until is not None:
        return max(1, math.ceil((outcome.locked_until - datetime.now(timezone.utc)).total_seconds()))
    return None


def raise_for_outcome(outcome: VerificationOutcome) -> None:
    if outcome.allowed:
        return
    if outcome.result.status in REJECTED_STATUSES:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail=outcome_message(outcome))
    headers = None
    wait = retry_after_seconds(outcome)
    if wait:
        headers = {"Retry-After": str(wait)}
    raise HTTPException(
        status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
        detail=TICKET_SERVICE_UNAVAILABLE_MESSAGE,
        headers=headers,
    )
