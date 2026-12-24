"""Organizer event management: create, edit, open/close events, issue ticket codes."""

from __future__ import annotations

import uuid
from datetime import datetime, timezone
from typing import Any

from fastapi import APIRouter, Depends, HTTPException, status
from psycopg import Connection, Cursor, errors as pg_errors

from ...database import get_db
from ...identity.dependencies import require_organizer
from ...repositories.standings_repository import standings_present
from ...sales.rules import format_idr
from ...sales.scoring import (
    DEFAULT_MAX_POINTABLE_SPEND_PER_BOOTH,
    DEFAULT_SPEND_POINT_STEP,
    DEFAULT_STAMP_BONUS_POINTS,
)
from ...services.standings_service import MIGRATION_017_MISSING, rescore_event
from ..attendance import TICKET_REQUIRED
from ..codes import generate_ticket_code
from ...schemas import (
    CreateEventRequest,
    CreateEventTicketsRequest,
    EventChatMessageOut,
    EventEnvelope,
    EventOut,
    TicketsListResponse,
    TicketUidOut,
    UpdateEventRequest,
    UpdateEventStatusRequest,
    UpdateEventStatusResponse,
    check_event_date_range,
)
from ..repo import event_exists, event_not_found, has_admin_announcement, insert_admin_announcement, require_event
from ..ticketing_config import insert_new_event_config, prepare_new_event_config, with_ticketing_badge

router = APIRouter(prefix="/api/organizer", tags=["organizer"])

Row = dict[str, Any]

SCHEDULE_COLUMNS = ("start_date", "end_date", "event_time", "venue_location")
# Migration 014. Same values as the column defaults.
SCORING_DEFAULTS: Row = {
    "stamp_bonus_points": DEFAULT_STAMP_BONUS_POINTS,
    "spend_point_step": DEFAULT_SPEND_POINT_STEP,
    "max_pointable_spend_per_booth": DEFAULT_MAX_POINTABLE_SPEND_PER_BOOTH,
}
DEFAULT_VENUE_ZONES = ["Main Stage", "Photo Zone A", "Photo Zone B", "Cosplay Lounge"]
MIGRATION_008_MISSING = (
    "Event date, time and location are not available yet: "
    "apply sql/migrations/008_event_schedule_location.sql."
)
MIGRATION_014_MISSING = (
    "Leaderboard scoring settings are not available yet: "
    "apply sql/migrations/014_phase17a_scoring_and_supporters.sql."
)
MAX_GENERATED_TICKETS = 50
DEFAULT_GENERATED_TICKETS = 10


def _event_column_missing(exc: pg_errors.UndefinedColumn) -> HTTPException:
    """503 naming the migration that adds the missing events column (017, 014 or 008)."""
    if "check_in_mode" in str(exc):
        detail = MIGRATION_017_MISSING
    elif any(col in str(exc) for col in SCORING_DEFAULTS):
        detail = MIGRATION_014_MISSING
    else:
        detail = MIGRATION_008_MISSING
    return HTTPException(status_code=status.HTTP_503_SERVICE_UNAVAILABLE, detail=detail)


# ----------------------------------------------------------------------------
# Create / edit
# ----------------------------------------------------------------------------
def _new_event_row(payload: CreateEventRequest, *, event_id: str, created_by: Any, now: datetime) -> Row:
    row: Row = {
        "id": event_id,
        "name": payload.name.strip(),
        "description": payload.description.strip(),
        "status": "draft",
        "min_stamp_spend_idr": payload.min_stamp_spend_idr,
        "admin_void_pin": payload.admin_void_pin.strip(),
        "cold_bounty_multiplier": payload.cold_bounty_multiplier,
        "hidden_bounty_bonus_idr": payload.hidden_bounty_bonus_idr,
        "venue_zones": payload.venue_zones or DEFAULT_VENUE_ZONES,
        "meetup_locations": payload.meetup_locations,
        "event_date": now,
        "started_at": None,
        "ended_at": None,
        "created_by": created_by,
        "created_at": now,
        "updated_at": now,
    }
    # Schedule columns are only written when set, so a database without
    # migration 008 still accepts events created without them.
    for col in SCHEDULE_COLUMNS:
        value = getattr(payload, col)
        if value is not None:
            row[col] = value
    # Same for scoring (migration 014): the column defaults cover the rest.
    for col, default in SCORING_DEFAULTS.items():
        value = getattr(payload, col)
        if value != default:
            row[col] = value
    return row


@router.post("/events", response_model=EventEnvelope, status_code=status.HTTP_201_CREATED)
def create_event(
    payload: CreateEventRequest,
    current_user: dict[str, Any] = Depends(require_organizer),
    conn: Connection[dict[str, Any]] = Depends(get_db),
) -> EventEnvelope:
    now = datetime.now(timezone.utc)
    new_event_id = str(uuid.uuid4())

    # Phase 15: validate the optional ticketing API config BEFORE writing
    # anything (SSRF guards, key checks, encryption); a bad config is a 422
    # and no event is created.
    ticketing_columns = (
        prepare_new_event_config(payload.ticketing_verification, new_event_id)
        if payload.ticketing_verification is not None
        else None
    )

    row = _new_event_row(payload, event_id=new_event_id, created_by=current_user["id"], now=now)
    try:
        # One transaction: the event and its ticketing config land together,
        # or neither does.
        with conn.transaction():
            with conn.cursor() as cur:
                if payload.check_in_mode is not None:
                    row["check_in_mode"] = payload.check_in_mode
                elif ticketing_columns is not None and ticketing_columns.get("enabled") and standings_present(cur):
                    row["check_in_mode"] = TICKET_REQUIRED
                cur.execute(
                    f"INSERT INTO public.events ({', '.join(row)}) "
                    f"VALUES ({', '.join(['%s'] * len(row))}) RETURNING *",
                    tuple(row.values()),
                )
                event = cur.fetchone()
                if ticketing_columns is not None:
                    saved = insert_new_event_config(cur, new_event_id, ticketing_columns)
                    event = with_ticketing_badge(event, saved["provider_type"], bool(saved["enabled"]))
    except pg_errors.UndefinedColumn as exc:
        raise _event_column_missing(exc) from exc

    return EventEnvelope(event=EventOut.model_validate(event))


def _event_changes(payload: UpdateEventRequest) -> Row:
    changes: Row = {}
    if payload.meetup_locations is not None:
        changes["meetup_locations"] = payload.meetup_locations
    for col in SCHEDULE_COLUMNS:
        if col in payload.model_fields_set:
            changes[col] = getattr(payload, col)
    for col in ("check_in_mode", "stamp_bonus_points", "spend_point_step"):
        if getattr(payload, col) is not None:
            changes[col] = getattr(payload, col)
    if "max_pointable_spend_per_booth" in payload.model_fields_set:
        changes["max_pointable_spend_per_booth"] = payload.max_pointable_spend_per_booth
    return changes


def _check_schedule(changes: Row, existing: Row) -> None:
    """Validate the resulting date range; a one-day event stores no end date."""
    if "start_date" not in changes and "end_date" not in changes:
        return
    start = changes.get("start_date", existing.get("start_date"))
    end = changes.get("end_date", existing.get("end_date"))
    try:
        check_event_date_range(start, end)
    except ValueError as exc:
        raise HTTPException(status_code=status.HTTP_422_UNPROCESSABLE_ENTITY, detail=str(exc)) from exc
    if end is not None and end == start:
        changes["end_date"] = None


def _update_event_row(cur: Cursor[Row], event_id: str, changes: Row, now: datetime) -> Row:
    assignments = ", ".join(f"{col} = %s" for col in changes)
    cur.execute(
        f"""
        UPDATE public.events
        SET {assignments}, updated_at = %s
        WHERE id = %s
        RETURNING *
        """,
        (*changes.values(), now, event_id),
    )
    return cur.fetchone()


@router.patch("/events/{event_id}", response_model=EventEnvelope)
def update_event(
    event_id: str,
    payload: UpdateEventRequest,
    _: dict[str, Any] = Depends(require_organizer),
    conn: Connection[dict[str, Any]] = Depends(get_db),
) -> EventEnvelope:
    now = datetime.now(timezone.utc)
    changes = _event_changes(payload)
    try:
        with conn.transaction():
            with conn.cursor() as cur:
                existing = require_event(cur, event_id, for_update=True)
                if not changes:
                    return EventEnvelope(event=EventOut.model_validate(existing))
                _check_schedule(changes, existing)
                updated_event = _update_event_row(cur, event_id, changes, now)
                if not SCORING_DEFAULTS.keys().isdisjoint(changes):
                    rescore_event(cur, updated_event)
    except pg_errors.UndefinedColumn as exc:
        raise _event_column_missing(exc) from exc

    return EventEnvelope(event=EventOut.model_validate(updated_event))


# ----------------------------------------------------------------------------
# Lifecycle: draft -> active -> archived
# ----------------------------------------------------------------------------
def _welcome_text(event: Row) -> str:
    min_spend = format_idr(int(event["min_stamp_spend_idr"]))
    return (
        f'Welcome to {event["name"]}! Collect booth stamps ({min_spend}+ per booth) '
        "and visit 3 booths in 60 minutes for a 1.25x streak boost!"
    )


@router.patch("/events/{event_id}/status", response_model=UpdateEventStatusResponse)
def update_event_status(
    event_id: str,
    payload: UpdateEventStatusRequest,
    current_user: dict[str, Any] = Depends(require_organizer),
    conn: Connection[dict[str, Any]] = Depends(get_db),
) -> UpdateEventStatusResponse:
    now = datetime.now(timezone.utc)

    with conn.transaction():
        with conn.cursor() as cur:
            existing = require_event(cur, event_id, for_update=True)
            started_at = existing["started_at"] or now if payload.status == "active" else existing["started_at"]
            ended_at = now if payload.status == "archived" else existing["ended_at"]
            cur.execute(
                """
                UPDATE public.events
                SET status = %s,
                    started_at = %s,
                    ended_at = %s,
                    updated_at = %s
                WHERE id = %s
                RETURNING *
                """,
                (payload.status, started_at, ended_at, now, event_id),
            )
            updated_event = cur.fetchone()

            # The first opening posts a pinned welcome announcement, once.
            welcome_announcement = None
            if payload.status == "active" and not has_admin_announcement(cur, event_id):
                welcome_announcement = insert_admin_announcement(
                    cur, event_id=event_id, sender=current_user, text=_welcome_text(updated_event), now=now
                )

    return UpdateEventStatusResponse(
        event=EventOut.model_validate(updated_event),
        welcome_announcement=(
            EventChatMessageOut.model_validate(welcome_announcement) if welcome_announcement else None
        ),
    )


# ----------------------------------------------------------------------------
# Event Ticket Codes
# ----------------------------------------------------------------------------
def _insert_ticket_code(cur: Cursor[Row], *, event_id: str, code: str, role_type: str, now: datetime) -> Row:
    cur.execute(
        """
        INSERT INTO public.ticket_uids (id, event_id, uid_code, role_type, claimed_by_user_id, claimed_at, created_at)
        VALUES (%s, %s, %s, %s, NULL, NULL, %s)
        RETURNING *
        """,
        (str(uuid.uuid4()), event_id, code, role_type, now),
    )
    return cur.fetchone()


@router.post(
    "/events/{event_id}/tickets",
    response_model=TicketsListResponse,
    status_code=status.HTTP_201_CREATED,
)
def create_event_tickets(
    event_id: str,
    payload: CreateEventTicketsRequest,
    _: dict[str, Any] = Depends(require_organizer),
    conn: Connection[dict[str, Any]] = Depends(get_db),
) -> TicketsListResponse:
    # Generate random codes for one role, or import a list of codes (duplicates skipped).
    now = datetime.now(timezone.utc)
    created_rows: list[Row] = []

    with conn.transaction():
        with conn.cursor() as cur:
            if not event_exists(cur, event_id):
                raise event_not_found()

            cur.execute("SELECT UPPER(uid_code) AS code FROM public.ticket_uids")
            existing_codes = {row["code"] for row in cur.fetchall()}

            if payload.mode == "generate":
                count = max(1, min(MAX_GENERATED_TICKETS, payload.count or DEFAULT_GENERATED_TICKETS))
                assert payload.role_type is not None
                for _ in range(count):
                    code = generate_ticket_code(payload.role_type, existing_codes)
                    created_rows.append(
                        _insert_ticket_code(cur, event_id=event_id, code=code, role_type=payload.role_type, now=now)
                    )
            else:
                for item in payload.tickets or []:
                    code = item.uid_code.strip().upper()
                    if not code or code in existing_codes:
                        continue
                    existing_codes.add(code)
                    created_rows.append(
                        _insert_ticket_code(cur, event_id=event_id, code=code, role_type=item.role_type, now=now)
                    )

    return TicketsListResponse(tickets=[TicketUidOut.model_validate(t) for t in created_rows])
