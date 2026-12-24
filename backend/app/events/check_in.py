"""Event check-in: claim an Event Ticket Code (or a 3rd-party ticket) for a pass.

Two flows share the same building blocks:

* Event Ticket Code (``check_in_with_event_code``): the event's own codes. A
  merchant code also registers a booth for the caller's global brand.
* External ticket (``check_in_with_external_ticket``, Phase 12): when the event
  verifies tickets with a provider such as KYUUCON and the code is not one of
  its own Event Ticket Codes.
"""

from __future__ import annotations

import uuid
from dataclasses import dataclass
from datetime import datetime, timezone
from typing import Any

from fastapi import HTTPException, status
from psycopg import Connection, Cursor, errors as pg_errors

from ..identity.roles import BUYER, MERCHANT, STAFF, attach_roles_one, grant_role
from .codes import generate_cryptographic_qr_code
from ..services.ticketing import VerificationOutcome, load_enabled_config, raise_for_outcome, verification_service
from ..sales.booths_repo import (
    attach_total_buyers_one,
    booth_number_taken,
    fetch_brand,
    fetch_user_booth,
    is_booth_number_violation,
)
from .repo import SELECTED_EVENT_NOT_FOUND, fetch_event, require_event
from .rules import TICKET_CLAIMABLE_ROLES

Row = dict[str, Any]

EXTERNAL_TICKET_TAKEN_MESSAGE = "This ticket is already linked to another attendee's pass for this event."


@dataclass(frozen=True)
class CheckInResult:
    event: Row
    role_type: str
    participant: Row
    tenant: Row | None
    tenant_event: Row | None
    is_new_brand: bool
    check_in_stamp: Row
    ticket_uid: Row | None
    user: Row | None
    is_new_join: bool


@dataclass(frozen=True)
class ExternalCheckInResult:
    event: Row
    participant: Row
    check_in_stamp: Row
    user: Row | None
    is_new_join: bool
    outcome: VerificationOutcome


# ----------------------------------------------------------------------------
# Building blocks
# ----------------------------------------------------------------------------
def ensure_pass_and_checkin_stamp(
    cur: Cursor[Row], *, event_id: str, user_id: str, now: datetime
) -> tuple[Row, Row, bool]:
    """The caller's EV-XXXXXX pass (row-locked, created if missing) and Stamp #1.

    Returns (participant, check_in_stamp, is_new_participant).
    """
    cur.execute(
        "SELECT * FROM public.event_participants WHERE event_id = %s AND user_id = %s FOR UPDATE",
        (event_id, user_id),
    )
    participant = cur.fetchone()
    is_new_participant = False
    while participant is None:
        # Nothing is inserted when the code is taken (try another one) or when
        # another request just created this visitor's pass (use that one).
        cur.execute(
            """
            INSERT INTO public.event_participants (
                id, event_id, user_id, qr_code,
                actual_spent_idr, leaderboard_idr, streak_expires_at,
                created_at, updated_at
            )
            VALUES (%s, %s, %s, %s, 0, 0, NULL, %s, %s)
            ON CONFLICT DO NOTHING
            RETURNING *
            """,
            (str(uuid.uuid4()), event_id, user_id, generate_cryptographic_qr_code(), now, now),
        )
        participant = cur.fetchone()
        is_new_participant = participant is not None
        if participant is None:
            cur.execute(
                "SELECT * FROM public.event_participants WHERE event_id = %s AND user_id = %s FOR UPDATE",
                (event_id, user_id),
            )
            participant = cur.fetchone()

    cur.execute(
        """
        SELECT * FROM public.stamps
        WHERE event_id = %s AND participant_id = %s AND stamp_type = 'checkin'
        LIMIT 1
        """,
        (event_id, participant["id"]),
    )
    check_in_stamp = cur.fetchone()
    if not check_in_stamp:
        cur.execute(
            """
            INSERT INTO public.stamps (id, event_id, participant_id, tenant_event_id, stamp_type, unlocked_at)
            VALUES (%s, %s, %s, NULL, 'checkin', %s)
            RETURNING *
            """,
            (str(uuid.uuid4()), event_id, participant["id"], now),
        )
        check_in_stamp = cur.fetchone()
    return participant, check_in_stamp, is_new_participant


def joined_events_count(cur: Cursor[Row], user_id: str) -> int:
    """Distinct events the user joined, as a visitor or with a booth."""
    cur.execute(
        """
        SELECT COUNT(DISTINCT eid)::INT AS cnt
        FROM (
            SELECT event_id AS eid FROM public.event_participants WHERE user_id = %s
            UNION
            SELECT te.event_id AS eid
            FROM public.tenant_events te
            JOIN public.tenants t ON t.id = te.tenant_id
            WHERE t.owner_user_id = %s
        ) sub
        """,
        (user_id, user_id),
    )
    return int(cur.fetchone()["cnt"])


def resolve_or_create_brand(
    cur: Cursor[Row],
    *,
    current_user: Row,
    tenant_id: str | None,
    brand_name: str | None,
    brand_description: str | None,
    now: datetime,
) -> tuple[Row, bool]:
    """Pick the caller's global brand for a new booth, creating one only if they have none.

    Returns (brand_row, is_new_brand).
    """
    user_id = str(current_user["id"])
    if tenant_id:
        cur.execute("SELECT * FROM public.tenants WHERE id = %s AND owner_user_id = %s", (tenant_id, user_id))
        brand = cur.fetchone()
        if not brand:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail="That brand was not found on your account.",
            )
        return brand, False

    # Returning merchant: reuse the most recently active brand (and its menu).
    cur.execute(
        """
        SELECT * FROM public.tenants
        WHERE owner_user_id = %s
        ORDER BY updated_at DESC, created_at DESC
        LIMIT 1
        """,
        (user_id,),
    )
    brand = cur.fetchone()
    if brand:
        return brand, False

    clean_name = (brand_name or "").strip() or f'{current_user["username"]}\'s Booth'
    if len(clean_name) < 2:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail="Brand name must be at least 2 characters.",
        )
    clean_description = (brand_description or "").strip() or "Independent creator booth at the event."
    cur.execute(
        """
        INSERT INTO public.tenants (
            id, owner_user_id, brand_name, description, default_stamp_image_url, created_at, updated_at
        )
        VALUES (%s, %s, %s, %s, NULL, %s, %s)
        RETURNING *
        """,
        (str(uuid.uuid4()), user_id, clean_name, clean_description, now, now),
    )
    return cur.fetchone(), True


def _next_free_booth_number(taken: set[str]) -> str:
    idx = len(taken) + 1
    while f"E-{idx:02d}" in taken:
        idx += 1
    return f"E-{idx:02d}"


def _pick_booth_number(cur: Cursor[Row], *, event_id: str, requested: str | None) -> str:
    cur.execute("SELECT booth_number FROM public.tenant_events WHERE event_id = %s", (event_id,))
    taken = {r["booth_number"].upper() for r in cur.fetchall()}
    clean = (requested or "").strip().upper()
    if clean and clean in taken:
        raise booth_number_taken(clean)
    return clean or _next_free_booth_number(taken)


def _insert_booth(cur: Cursor[Row], *, event: Row, brand: Row, booth_number: str, now: datetime) -> Row:
    try:
        cur.execute(
            """
            INSERT INTO public.tenant_events (
                id, tenant_id, event_id, booth_number, stamp_image_url,
                event_sales_idr, unique_stamps_count,
                is_cold_bounty, cold_bounty_expires_at, cold_bounty_multiplier,
                is_hidden_bounty, hidden_bounty_bonus_idr, created_at, updated_at
            )
            VALUES (%s, %s, %s, %s, NULL, 0, 0, FALSE, NULL, NULL, FALSE, %s, %s, %s)
            RETURNING *
            """,
            (
                str(uuid.uuid4()),
                brand["id"],
                event["id"],
                booth_number,
                int(event["hidden_bounty_bonus_idr"]),
                now,
                now,
            ),
        )
    except pg_errors.UniqueViolation as exc:
        # A concurrent check-in claimed the same booth number first.
        if is_booth_number_violation(exc):
            raise booth_number_taken(booth_number) from exc
        raise
    return cur.fetchone()


def _grant_ticket_roles(cur: Cursor[Row], *, user_id: str, event_id: str, ticket_role: str) -> None:
    """Idempotent. Merchant access is global, like the Phase 1 is_merchant flag;
    staff tickets grant access to this event only."""
    grant_role(cur, user_id=user_id, role=BUYER)
    if ticket_role == MERCHANT:
        grant_role(cur, user_id=user_id, role=MERCHANT)
    elif ticket_role == STAFF:
        grant_role(cur, user_id=user_id, role=STAFF, event_id=event_id)


# ----------------------------------------------------------------------------
# Event Ticket Code flow
# ----------------------------------------------------------------------------
def _lock_ticket_code(cur: Cursor[Row], *, event: Row, code: str, user_id: str, require_merchant_role: bool) -> Row:
    """The event's ticket row for this code (single-claim lock), or a 4xx."""
    cur.execute(
        """
        SELECT * FROM public.ticket_uids
        WHERE event_id = %s AND UPPER(uid_code) = %s
        FOR UPDATE
        """,
        (event["id"], code),
    )
    ticket = cur.fetchone()
    if not ticket:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f'Event Ticket Code "{code}" is invalid for {event["name"]}.',
        )
    ticket_role = str(ticket["role_type"])
    if ticket_role not in TICKET_CLAIMABLE_ROLES:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="This Event Ticket Code cannot be claimed at check-in. Ask the organizer for access.",
        )
    if require_merchant_role and ticket_role != MERCHANT:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="This Event Ticket Code is an Attendee ticket. Please enter a Booth Event Ticket Code.",
        )
    if ticket["claimed_by_user_id"] is not None and str(ticket["claimed_by_user_id"]) != user_id:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="This Event Ticket Code has already been claimed by another attendee.",
        )
    return ticket


def check_in_with_event_code(
    conn: Connection[Row],
    *,
    event_id: str,
    current_user: Row,
    uid_code: str,
    booth_number: str | None = None,
    tenant_id: str | None = None,
    brand_name: str | None = None,
    brand_description: str | None = None,
    require_merchant_role: bool = False,
) -> CheckInResult:
    """Claim one of the event's own Event Ticket Codes. Run inside a transaction."""
    code = uid_code.strip().upper()
    if not code:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Please enter your Event Ticket Code.")

    now = datetime.now(timezone.utc)
    user_id = str(current_user["id"])

    with conn.cursor() as cur:
        event = require_event(cur, event_id, detail=SELECTED_EVENT_NOT_FOUND)
        if event["status"] != "active":
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="Only active events accept new Event Ticket Code check-ins.",
            )
        ticket = _lock_ticket_code(
            cur, event=event, code=code, user_id=user_id, require_merchant_role=require_merchant_role
        )
        ticket_role = str(ticket["role_type"])

        participant, check_in_stamp, is_new_participant = ensure_pass_and_checkin_stamp(
            cur, event_id=event_id, user_id=user_id, now=now
        )

        # Merchant ticket: register this event's booth for the caller's global brand.
        tenant_event = fetch_user_booth(cur, event_id=event_id, user_id=user_id, for_update=True)
        if require_merchant_role and tenant_event is not None and str(ticket["claimed_by_user_id"] or "") != user_id:
            # Join as Booth with a second, unused booth code: keep that code free
            # for another tenant instead of silently claiming it.
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail=(
                    f'You already have booth {tenant_event["booth_number"]} at {event["name"]}. '
                    "Open the Event Hub to manage it."
                ),
            )
        brand: Row | None = None
        is_new_tenant_event = False
        is_new_brand = False
        if ticket_role == MERCHANT and not tenant_event:
            is_new_tenant_event = True
            clean_booth_number = _pick_booth_number(cur, event_id=event_id, requested=booth_number)
            brand, is_new_brand = resolve_or_create_brand(
                cur,
                current_user=current_user,
                tenant_id=tenant_id,
                brand_name=brand_name,
                brand_description=brand_description,
                now=now,
            )
            tenant_event = _insert_booth(cur, event=event, brand=brand, booth_number=clean_booth_number, now=now)

        if tenant_event:
            tenant_event = attach_total_buyers_one(cur, tenant_event)
            if brand is None:
                brand = fetch_brand(cur, tenant_event["tenant_id"])

        cur.execute(
            """
            UPDATE public.ticket_uids
            SET claimed_by_user_id = COALESCE(claimed_by_user_id, %s),
                claimed_at = COALESCE(claimed_at, %s)
            WHERE id = %s
            RETURNING *
            """,
            (user_id, now, ticket["id"]),
        )
        claimed_ticket = cur.fetchone()

        events_count = joined_events_count(cur, user_id)
        _grant_ticket_roles(cur, user_id=user_id, event_id=event_id, ticket_role=ticket_role)
        new_view_mode = "merchant" if ticket_role == MERCHANT else current_user["active_view_mode"]
        cur.execute(
            """
            UPDATE public.users
            SET active_view_mode = %s,
                events_count = %s,
                updated_at = %s
            WHERE id = %s
            RETURNING *
            """,
            (new_view_mode, events_count, now, user_id),
        )
        updated_user = attach_roles_one(cur, cur.fetchone())

    return CheckInResult(
        event=event,
        role_type=ticket_role,
        participant=participant,
        tenant=brand,
        tenant_event=tenant_event,
        is_new_brand=is_new_brand,
        check_in_stamp=check_in_stamp,
        ticket_uid=claimed_ticket,
        user=updated_user,
        is_new_join=is_new_participant or is_new_tenant_event,
    )


# ----------------------------------------------------------------------------
# External (3rd-party) ticket flow
# ----------------------------------------------------------------------------
def _external_ticket_candidate(
    conn: Connection[Row], *, event_id: str, code: str, user_id: str
) -> tuple[Row, Row | None, bool] | None:
    """(event, caller's existing pass, code taken by someone else), or None when
    the regular Event Ticket Code flow should handle the request."""
    try:
        with conn.transaction():
            with conn.cursor() as cur:
                event = fetch_event(cur, event_id)
                if not event or event["status"] != "active":
                    return None
                cur.execute(
                    "SELECT 1 FROM public.ticket_uids WHERE event_id = %s AND UPPER(uid_code) = %s LIMIT 1",
                    (event_id, code),
                )
                if cur.fetchone():
                    return None
                cur.execute(
                    "SELECT * FROM public.event_participants WHERE event_id = %s AND user_id = %s",
                    (event_id, user_id),
                )
                existing = cur.fetchone()
                cur.execute(
                    """
                    SELECT 1 FROM public.event_participants
                    WHERE event_id = %s AND UPPER(external_ticket_code) = %s AND user_id <> %s
                    LIMIT 1
                    """,
                    (event_id, code, user_id),
                )
                taken = cur.fetchone() is not None
    except (pg_errors.DataError, pg_errors.UndefinedColumn):
        return None  # bad event id / migration 009 missing: regular flow reports it
    return event, existing, taken


def check_in_with_external_ticket(
    conn: Connection[Row], *, event_id: str, current_user: Row, uid_code: str
) -> ExternalCheckInResult | None:
    """Phase 12: check in with a 3rd-party (e.g. KYUUCON) ticket code.

    Applies only when the event verifies tickets AND the code is not one of
    the event's own Event Ticket Codes. The ticket is looked up fresh, before
    any row lock; a VALID ticket creates (or re-links) the caller's attendee
    pass and stores the code + holder snapshot on it. Returns None when the
    regular Event Ticket Code flow should handle the request.
    """
    code = uid_code.strip().upper()
    user_id = str(current_user["id"])
    if not code:
        return None
    candidate = _external_ticket_candidate(conn, event_id=event_id, code=code, user_id=user_id)
    if candidate is None:
        return None
    event, existing, taken = candidate
    event_uuid = str(event["id"])
    config = load_enabled_config(event_uuid, conn)
    if config is None:
        return None
    if taken:  # checked before the lookup: no upstream quota spent
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail=EXTERNAL_TICKET_TAKEN_MESSAGE)

    outcome = verification_service.verify_ticket_holder(
        event_id=event_uuid,
        ticket_code=code,
        trigger_source="event_check_in",
        participant=existing,
        config=config,
    )
    raise_for_outcome(outcome)
    result = outcome.result
    verified = result.status == "VALID"
    now = datetime.now(timezone.utc)

    try:
        with conn.transaction():
            with conn.cursor() as cur:
                participant, check_in_stamp, is_new = ensure_pass_and_checkin_stamp(
                    cur, event_id=event_uuid, user_id=user_id, now=now
                )
                cur.execute(
                    """
                    UPDATE public.event_participants
                    SET external_ticket_code = %s,
                        holder_name = CASE WHEN %s THEN %s ELSE holder_name END,
                        holder_pairwise_id = CASE WHEN %s THEN %s ELSE holder_pairwise_id END,
                        ticket_tier = CASE WHEN %s THEN %s ELSE ticket_tier END,
                        last_verified_at = CASE WHEN %s THEN %s ELSE last_verified_at END,
                        updated_at = %s
                    WHERE id = %s
                    RETURNING *
                    """,
                    (
                        code,
                        verified, result.holder_name,
                        verified, result.holder_pairwise_id,
                        verified, result.ticket_tier,
                        verified, now,
                        now,
                        participant["id"],
                    ),
                )
                participant = cur.fetchone()
                grant_role(cur, user_id=user_id, role=BUYER)
                cur.execute(
                    """
                    UPDATE public.users
                    SET events_count = %s, updated_at = %s
                    WHERE id = %s
                    RETURNING *
                    """,
                    (joined_events_count(cur, user_id), now, user_id),
                )
                updated_user = attach_roles_one(cur, cur.fetchone())
    except pg_errors.UniqueViolation as exc:
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail=EXTERNAL_TICKET_TAKEN_MESSAGE) from exc

    return ExternalCheckInResult(
        event=event,
        participant=participant,
        check_in_stamp=check_in_stamp,
        user=updated_user,
        is_new_join=is_new,
        outcome=outcome,
    )
