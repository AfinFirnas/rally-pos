"""Phase 12: 3rd-party ticket holder verification endpoints (migration 009).

Public / booth:
  GET  /api/events/{event_id}/ticketing                 is verification on? (no secrets)
  GET  /api/events/{event_id}/participants/lookup?code= POS pass scan: the visitor
                                                        plus a FRESH ticket lookup
  GET  /api/events/{event_id}/participants/search?q=    POS visitor search by name

Organizer:
  GET  /api/admin/events/{event_id}/ticketing-config    config, secrets masked
  PUT  /api/admin/events/{event_id}/ticketing-config    save (SSRF-checked, secrets encrypted)
  POST /api/admin/events/{event_id}/ticketing-config/test   live lookup preview
  GET  /api/admin/events/{event_id}/ticketing-config/logs   latest 20 masked logs
  POST /api/admin/ticketing-config/test                 Phase 15: test an unsaved config
                                                        before its event exists
"""

from __future__ import annotations

import uuid
from typing import Any

from fastapi import APIRouter, Depends, HTTPException, Query, status
from psycopg import Connection, Cursor, errors as pg_errors

from ...database import get_db
from ... import limits, rate_limit
from ...identity.cashier import require_event_in_scope
from ...identity.dependencies import require_booth_or_cashier, require_organizer
from ...identity.privacy import ANONYMOUS_HANDLE
from ...identity.roles import is_organizer
from ...schemas import (
    EventParticipantOut,
    EventTicketingStatusOut,
    ParticipantLookupResponse,
    TicketingConfigIn,
    TicketingConfigOut,
    TicketingLogOut,
    TicketingLogsResponse,
    TicketingPresaveTestRequest,
    TicketingTestRequest,
    TicketingTestResponse,
    VisitorSearchHit,
    VisitorSearchResponse,
)
from ...services.ticketing import verification_service
from ...services.ticketing.crypto import SecretDecryptError, SecretStoreUnavailable
from ...services.ticketing.service import default_config_row, recent_logs, row_to_config
from ...sales.booths_repo import fetch_user_booth
from ...sales.cashier_view import pass_for_viewer
from ...sales.sales_repo import with_event_total
from ..attendance import find_pass, is_open_event, ticket_needed, with_attendee_badge
from ..repo import event_not_found, require_event
from ..ticket_verification import verify_participant_pass
from ..visibility import fetch_anonymous_ids, participant_for_booth
from ..visitor_search import MIN_QUERY_LENGTH, is_full_code, search_visitors
from ..ticketing_config import (
    PROVIDER_LABELS,
    config_out,
    load_row,
    load_row_if_migrated,
    migration_missing,
    resolve_input,
    test_response,
    unprocessable,
    upsert_config_row,
)

events_router = APIRouter(prefix="/api/events", tags=["ticketing"])
admin_router = APIRouter(prefix="/api/admin", tags=["ticketing-admin"])

Row = dict[str, Any]

PARTICIPANT_NOT_FOUND = 'Visitor QR "{code}" is not registered in this event.'


def _event_or_404(cur: Cursor[Row], event_id: str) -> Row:
    """The event, with a 404 (not a database error) for a malformed id."""
    try:
        event_uuid = str(uuid.UUID(event_id))
    except ValueError as exc:
        raise event_not_found() from exc
    return require_event(cur, event_uuid)


def _event_uuid(conn: Connection[Row], event_id: str) -> str:
    with conn.cursor() as cur:
        return str(_event_or_404(cur, event_id)["id"])


# ----------------------------------------------------------------------------
# Public / booth endpoints
# ----------------------------------------------------------------------------
@events_router.get("/{event_id}/ticketing", response_model=EventTicketingStatusOut)
def get_event_ticketing_status(
    event_id: str,
    conn: Connection[dict[str, Any]] = Depends(get_db),
) -> EventTicketingStatusOut:
    event_uuid = _event_uuid(conn, event_id)
    row = load_row_if_migrated(conn, event_uuid)
    enabled = bool(row and row["enabled"])
    provider = row["provider_type"] if enabled and row else None
    return EventTicketingStatusOut(
        event_id=event_uuid,
        enabled=enabled,
        provider_type=provider,
        provider_label=PROVIDER_LABELS.get(provider or ""),
    )


def _pos_username(cur: Cursor[Row], user_id: Any, viewer: Row) -> str:
    """The visitor's name as a cashier may see it."""
    cur.execute("SELECT username FROM public.users WHERE id = %s", (user_id,))
    row = cur.fetchone()
    if not is_organizer(viewer) and fetch_anonymous_ids(cur, [user_id]):
        return ANONYMOUS_HANDLE
    return str(row["username"]) if row else "Visitor"


def _event_for_booth(cur: Cursor[Row], event_id: str, viewer: Row) -> Row:
    """The event, if the caller runs a booth there or is an organizer."""
    require_event_in_scope(viewer, event_id)
    event = _event_or_404(cur, event_id)
    if not is_organizer(viewer) and not fetch_user_booth(
        cur, event_id=str(event["id"]), user_id=str(viewer["id"])
    ):
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Only booths at this event can look up its visitors.",
        )
    return event


@events_router.get("/{event_id}/participants/search", response_model=VisitorSearchResponse)
def search_participants_for_pos(
    event_id: str,
    q: str = Query(max_length=64, description=f"At least {MIN_QUERY_LENGTH} characters of a name, or a whole code"),
    current_user: dict[str, Any] = Depends(require_booth_or_cashier),
    conn: Connection[dict[str, Any]] = Depends(get_db),
) -> VisitorSearchResponse:
    """The visitors a cashier may mean. A short query finds nobody, so the list
    of attendees cannot be read out letter by letter.

    A whole pass code or User QR finds its one pass, under the same limit on
    wrong codes as a scan.
    """
    query = q.strip()
    exact = is_full_code(query)
    misses = limits.PASS_LOOKUP_MISS.key(current_user["id"])
    rate_limit.take(conn, limits.VISITOR_SEARCH.key(current_user["id"]), *([misses] if exact else []))
    hits: list[VisitorSearchHit] = []
    with conn.cursor() as cur:
        event_uuid = str(_event_for_booth(cur, event_id, current_user)["id"])
        rows: list[Row] = []
        if exact:
            participant, _user = find_pass(cur, event_id=event_uuid, code=query.upper())
            if participant is not None:
                rows = [{**participant, "username": _pos_username(cur, participant["user_id"], current_user)}]
        elif len(query) >= MIN_QUERY_LENGTH:
            rows = search_visitors(cur, event_id=event_uuid, query=query, as_organizer=is_organizer(current_user))
        for row in rows:
            username = row.pop("username")
            seen = participant_for_booth(cur, row, current_user, scanned=exact)
            found = pass_for_viewer(EventParticipantOut.model_validate(seen), current_user)
            hits.append(VisitorSearchHit(participant=found, username=username))
    if exact and hits:
        rate_limit.give_back(conn, misses)
    return VisitorSearchResponse(results=hits)


@events_router.get("/{event_id}/participants/lookup", response_model=ParticipantLookupResponse)
def lookup_participant_for_pos(
    event_id: str,
    code: str = Query(min_length=1, max_length=64, description="User QR, EV-XXXXXX pass code or participant id"),
    current_user: dict[str, Any] = Depends(require_booth_or_cashier),
    conn: Connection[dict[str, Any]] = Depends(get_db),
) -> ParticipantLookupResponse:
    """POS scan: resolve a User QR or Visitor Pass and, on a ticket-only event
    that verifies tickets, run a fresh lookup so the cashier sees the holder
    before charging. Looking never creates a pass: the sale does.

    Always 200 for a known pass; `ticket_verification.allowed = false` means
    the visitor must not be attached (the sale can still go ahead as Walk-Up).

    A pass found by its id (picked from the visitor search instead of scanned)
    resolves too, but without the pass code or who the ticket belongs to.
    """
    clean = code.strip().upper()
    misses = limits.PASS_LOOKUP_MISS.key(current_user["id"])
    rate_limit.take(conn, limits.PASS_LOOKUP.key(current_user["id"]), misses)
    with conn.cursor() as cur:
        event = _event_for_booth(cur, event_id, current_user)
        event_uuid = str(event["id"])
        participant, user = find_pass(cur, event_id=event_uuid, code=clean)
        if participant is None and user is None:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND, detail=PARTICIPANT_NOT_FOUND.format(code=clean[:20])
            )
        username = _pos_username(cur, participant["user_id"] if participant else user["id"], current_user)

    rate_limit.give_back(conn, misses)

    if participant is None:
        if not is_open_event(event):
            raise ticket_needed(event)
        return ParticipantLookupResponse(username=username, joins_on_sale=True)

    verification, outcome = (
        (None, None)
        if is_open_event(event)
        else verify_participant_pass(participant, event_id=event_uuid, trigger_source="pos_pass_scan", conn=conn)
    )
    if outcome is not None and outcome.result.status == "VALID":
        # A VALID lookup refreshed the holder snapshot on the pass.
        with conn.cursor() as cur:
            cur.execute("SELECT * FROM public.event_participants WHERE id = %s", (participant["id"],))
            participant = cur.fetchone() or participant

    scanned = user is not None or clean == str(participant["qr_code"]).upper()
    if verification is not None and not (scanned or is_organizer(current_user)):
        verification = verification.model_copy(
            update={"holder_name": None, "ticket_tier": None, "ticket_code_masked": None}
        )
    with conn.cursor() as cur:
        badged = with_attendee_badge(cur, with_event_total(cur, participant))
        seen = participant_for_booth(cur, badged, current_user, scanned=scanned)
    return ParticipantLookupResponse(
        participant=pass_for_viewer(EventParticipantOut.model_validate(seen), current_user),
        username=username,
        ticket_verification=verification,
    )


# ----------------------------------------------------------------------------
# Organizer endpoints
# ----------------------------------------------------------------------------
@admin_router.post("/ticketing-config/test", response_model=TicketingTestResponse)
def test_presave_ticketing_config(
    payload: TicketingPresaveTestRequest,
    _: dict[str, Any] = Depends(require_organizer),
) -> TicketingTestResponse:
    """Phase 15: "Test Connection" inside Create New Event, before the event
    exists. Same validation and adapters as the per-event test; nothing is
    stored (no log row, no lock) and secrets are only used in memory."""
    draft_id = str(uuid.uuid4())
    _cols, config = resolve_input(payload.config, default_config_row(draft_id), for_save=False)
    outcome = verification_service.verify_ticket_holder(
        event_id=draft_id,
        ticket_code=payload.ticket_code,
        trigger_source="admin_test",
        participant=None,
        config=config,
        persist_lock=False,
        record=False,
    )
    return test_response(outcome, config, tested_saved=False)


@admin_router.get("/events/{event_id}/ticketing-config", response_model=TicketingConfigOut)
def get_ticketing_config(
    event_id: str,
    _: dict[str, Any] = Depends(require_organizer),
    conn: Connection[dict[str, Any]] = Depends(get_db),
) -> TicketingConfigOut:
    return config_out(load_row(conn, _event_uuid(conn, event_id)))


@admin_router.put("/events/{event_id}/ticketing-config", response_model=TicketingConfigOut)
def put_ticketing_config(
    event_id: str,
    payload: TicketingConfigIn,
    _: dict[str, Any] = Depends(require_organizer),
    conn: Connection[dict[str, Any]] = Depends(get_db),
) -> TicketingConfigOut:
    event_uuid = _event_uuid(conn, event_id)
    row = load_row(conn, event_uuid)
    columns, _runtime = resolve_input(payload, row, for_save=True)
    with conn.transaction():
        with conn.cursor() as cur:
            saved = upsert_config_row(cur, event_uuid, columns)
    conn.commit()
    return config_out(saved)


@admin_router.post("/events/{event_id}/ticketing-config/test", response_model=TicketingTestResponse)
def test_ticketing_config(
    event_id: str,
    payload: TicketingTestRequest,
    _: dict[str, Any] = Depends(require_organizer),
    conn: Connection[dict[str, Any]] = Depends(get_db),
) -> TicketingTestResponse:
    """Live server-side lookup through the saved (or submitted, unsaved) adapter."""
    event_uuid = _event_uuid(conn, event_id)
    row = load_row(conn, event_uuid)
    if payload.config is not None:
        _cols, config = resolve_input(payload.config, row, for_save=False)
    else:
        try:
            config = row_to_config(row)
        except (SecretDecryptError, SecretStoreUnavailable) as exc:
            raise unprocessable(str(exc)) from exc

    outcome = verification_service.verify_ticket_holder(
        event_id=event_uuid,
        ticket_code=payload.ticket_code,
        trigger_source="admin_test",
        participant=None,
        config=config,
        # A 429 lock belongs to the saved credentials: only record it when the
        # test used them (not an unsaved endpoint or API key).
        persist_lock=payload.config is None
        or (config.endpoint_url == row.get("endpoint_url") and payload.config.api_key is None),
    )
    return test_response(outcome, config, tested_saved=payload.config is None)


@admin_router.get("/events/{event_id}/ticketing-config/logs", response_model=TicketingLogsResponse)
def get_ticketing_logs(
    event_id: str,
    _: dict[str, Any] = Depends(require_organizer),
    conn: Connection[dict[str, Any]] = Depends(get_db),
) -> TicketingLogsResponse:
    event_uuid = _event_uuid(conn, event_id)
    try:
        with conn.transaction():
            with conn.cursor() as cur:
                rows = recent_logs(cur, event_uuid)
    except pg_errors.UndefinedTable as exc:
        raise migration_missing() from exc
    return TicketingLogsResponse(logs=[TicketingLogOut.model_validate(r) for r in rows])
