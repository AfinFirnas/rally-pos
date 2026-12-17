"""Fresh lookups of the 3rd-party ticket a Visitor Pass was checked in with.

Used by check-in, the POS pass scan and checkout (domains B and C), so the
API shape of a verification result is built in one place.
"""

from __future__ import annotations

from datetime import datetime, timezone
from typing import Any

from psycopg import Connection

from ..schemas import TicketVerificationOut
from ..services.ticketing import (
    TICKET_NOT_LINKED_MESSAGE,
    VerificationOutcome,
    load_enabled_config,
    outcome_message,
    verification_service,
)
from ..services.ticketing.models import TicketingConfig


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def verification_out(outcome: VerificationOutcome) -> TicketVerificationOut:
    r = outcome.result
    return TicketVerificationOut(
        enabled=True,
        allowed=outcome.allowed,
        valid=r.valid,
        status=r.status,
        ticket_status=r.ticket_status,
        holder_assigned=r.holder_assigned,
        holder_name=r.holder_name,
        ticket_tier=r.ticket_tier,
        external_event_id=r.external_event_id,
        external_event_title=r.external_event_title,
        check_in_scanned=r.check_in_scanned,
        warning_message=r.warning_message,
        message=None if outcome.allowed else outcome_message(outcome),
        ticket_code_masked=outcome.ticket_code_masked,
        checked_at=_now_iso(),
    )


def not_linked_verification() -> TicketVerificationOut:
    return TicketVerificationOut(
        enabled=True,
        allowed=False,
        valid=False,
        status="NOT_FOUND",
        message=TICKET_NOT_LINKED_MESSAGE,
        checked_at=_now_iso(),
    )


def verify_participant_pass(
    participant: dict[str, Any],
    *,
    event_id: str,
    trigger_source: str,
    config: TicketingConfig | None = None,
    conn: Connection[dict[str, Any]] | None = None,
) -> tuple[TicketVerificationOut | None, VerificationOutcome | None]:
    """Fresh lookup of the external ticket a pass was checked in with.

    (None, None) when the event does not verify tickets.
    """
    config = config or load_enabled_config(event_id, conn)
    if config is None:
        return None, None
    code = participant.get("external_ticket_code")
    if not code:
        return not_linked_verification(), None
    outcome = verification_service.verify_ticket_holder(
        event_id=event_id,
        ticket_code=str(code),
        trigger_source=trigger_source,
        participant=participant,
        config=config,
    )
    return verification_out(outcome), outcome
