"""Check-in endpoints: join an event as a visitor, or register a booth."""

from __future__ import annotations

from contextlib import AbstractContextManager
from typing import Any

from fastapi import APIRouter, Depends, HTTPException, Request, status
from psycopg import Connection

from ... import limits, rate_limit
from ...database import get_db
from ...identity.dependencies import get_current_user
from ...identity.roles import BUYER
from ...schemas import (
    CheckInRequest,
    CheckInResponse,
    EventOut,
    EventParticipantOut,
    LinkBoothRequest,
    LinkBoothResponse,
    StampOut,
    TenantEventOut,
    TenantOut,
    TicketUidOut,
    UserOut,
)
from ..check_in import CheckInResult, ExternalCheckInResult, check_in_with_event_code, check_in_with_external_ticket
from ..ticket_verification import verification_out
from ..visibility import sanitize_event_for_viewer

router = APIRouter(prefix="/api/events", tags=["events"])

# Every answer that tells a guesser something about a code.
_CODE_REJECTED = frozenset({400, 403, 404, 409})


def _limit_code_guesses(
    conn: Connection[dict[str, Any]], request: Request, current_user: dict[str, Any]
) -> AbstractContextManager[None]:
    rate_limit.take(conn, limits.CHECK_IN_USER.key(current_user["id"]), message=_too_many_codes)
    return rate_limit.count_failures(
        conn,
        limits.TICKET_CODE_USER.key(current_user["id"]),
        limits.TICKET_CODE_ADDRESS.key(rate_limit.client_ip(request)),
        is_failure=lambda exc: exc.status_code in _CODE_REJECTED,
        message=_too_many_codes,
    )


def _too_many_codes(retry_after: int) -> str:
    return (
        f"Too many ticket codes tried. Please wait {rate_limit.wait_text(retry_after)}, "
        "or ask the event staff for help."
    )


def _ticketed(participant: dict[str, Any], *, verified: bool = True) -> EventParticipantOut:
    """The caller's pass right after a ticket check-in, with its attendee badge."""
    return EventParticipantOut.model_validate({**participant, "is_verified_attendee": verified})


def _external_response(res: ExternalCheckInResult, viewer: dict[str, Any]) -> CheckInResponse:
    return CheckInResponse(
        event=EventOut.model_validate(sanitize_event_for_viewer(res.event, viewer)),
        role_type=BUYER,
        participant=_ticketed(res.participant, verified=res.participant.get("last_verified_at") is not None),
        tenant=None,
        tenant_event=None,
        is_new_brand=False,
        check_in_stamp=StampOut.model_validate(res.check_in_stamp),
        ticket_uid=None,
        user=UserOut.model_validate(res.user) if res.user else None,
        is_new_join=res.is_new_join,
        ticket_verification=verification_out(res.outcome),
    )


def _check_in_response(res: CheckInResult, viewer: dict[str, Any]) -> CheckInResponse:
    return CheckInResponse(
        event=EventOut.model_validate(sanitize_event_for_viewer(res.event, viewer)),
        role_type=res.role_type,
        participant=_ticketed(res.participant),
        tenant=TenantOut.model_validate(res.tenant) if res.tenant else None,
        tenant_event=TenantEventOut.model_validate(res.tenant_event) if res.tenant_event else None,
        is_new_brand=res.is_new_brand,
        check_in_stamp=StampOut.model_validate(res.check_in_stamp),
        ticket_uid=TicketUidOut.model_validate(res.ticket_uid) if res.ticket_uid else None,
        user=UserOut.model_validate(res.user) if res.user else None,
        is_new_join=res.is_new_join,
    )


@router.post("/{event_id}/check-in", response_model=CheckInResponse)
def check_in_event(
    event_id: str,
    payload: CheckInRequest,
    request: Request,
    current_user: dict[str, Any] = Depends(get_current_user),
    conn: Connection[dict[str, Any]] = Depends(get_db),
) -> CheckInResponse:
    with _limit_code_guesses(conn, request, current_user):
        external = check_in_with_external_ticket(
            conn, event_id=event_id, current_user=current_user, uid_code=payload.uid_code
        )
        if external is not None:
            return _external_response(external, current_user)

        with conn.transaction():
            res = check_in_with_event_code(
                conn,
                event_id=event_id,
                current_user=current_user,
                uid_code=payload.uid_code,
                booth_number=payload.booth_number,
                tenant_id=payload.tenant_id,
                brand_name=payload.brand_name,
                brand_description=payload.brand_description,
            )
    return _check_in_response(res, current_user)


@router.post("/{event_id}/link-booth", response_model=LinkBoothResponse)
def link_booth(
    event_id: str,
    payload: LinkBoothRequest,
    request: Request,
    current_user: dict[str, Any] = Depends(get_current_user),
    conn: Connection[dict[str, Any]] = Depends(get_db),
) -> LinkBoothResponse:
    with _limit_code_guesses(conn, request, current_user), conn.transaction():
        res = check_in_with_event_code(
            conn,
            event_id=event_id,
            current_user=current_user,
            uid_code=payload.uid_code,
            booth_number=payload.booth_number,
            tenant_id=payload.tenant_id,
            brand_name=payload.brand_name,
            brand_description=payload.brand_description,
            require_merchant_role=True,
        )
        if not res.tenant_event or not res.tenant:
            raise HTTPException(
                status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
                detail="Tenant booth could not be provisioned for this ticket.",
            )

    return LinkBoothResponse(
        user=UserOut.model_validate(res.user),
        tenant=TenantOut.model_validate(res.tenant),
        tenant_event=TenantEventOut.model_validate(res.tenant_event),
        is_new_brand=res.is_new_brand,
        participant=_ticketed(res.participant),
        check_in_stamp=StampOut.model_validate(res.check_in_stamp),
        ticket_uid=TicketUidOut.model_validate(res.ticket_uid) if res.ticket_uid else None,
    )
