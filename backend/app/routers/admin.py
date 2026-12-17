from __future__ import annotations

import random
import uuid
from datetime import datetime, timedelta, timezone
from typing import Annotated, Any

from fastapi import APIRouter, Depends, HTTPException, Query, status
from psycopg import Connection, errors as pg_errors

from ..database import get_db
from ..live_events import commit_and_publish
from ..ledger import format_idr, generate_ticket_code
from ..ledger_page import LEDGER_DEFAULT_LIMIT, LEDGER_MAX_LIMIT, fetch_ledger_page
from ..schemas import (
    ActivateColdBountyRequest,
    ActivateColdBountyResponse,
    CreateEventRequest,
    CreateEventTicketsRequest,
    EventEnvelope,
    EventOut,
    RotateHiddenBountyRequest,
    TenantEventEnvelope,
    TenantEventOut,
    TenantEventsListResponse,
    TicketsListResponse,
    TicketUidOut,
    ToggleHiddenBountyRequest,
    TransactionEnvelope,
    TransactionOut,
    UpdateEventRequest,
    check_event_date_range,
    UpdateEventStatusRequest,
    UpdateEventStatusResponse,
    EventChatMessageOut,
    LedgerPageResponse,
    LedgerStatusFilter,
)
from ..roles import organizer_owned_booth_ids
from .ticketing import insert_new_event_config, prepare_new_event_config
from ..security import require_organizer
from ..tenant_stats import attach_total_buyers, attach_total_buyers_one, attach_transaction_items_one

router = APIRouter(prefix="/api/organizer", tags=["organizer"])


SCHEDULE_COLUMNS = ("start_date", "end_date", "event_time", "venue_location")
MIGRATION_008_MISSING = (
    "Event date, time and location are not available yet: "
    "apply sql/migrations/008_event_schedule_location.sql."
)


def _migration_008_missing() -> HTTPException:
    return HTTPException(status_code=status.HTTP_503_SERVICE_UNAVAILABLE, detail=MIGRATION_008_MISSING)


@router.post("/events", response_model=EventEnvelope, status_code=status.HTTP_201_CREATED)
def create_event(
    payload: CreateEventRequest,
    current_user: dict[str, Any] = Depends(require_organizer),
    conn: Connection[dict[str, Any]] = Depends(get_db),
) -> EventEnvelope:
    now = datetime.now(timezone.utc)
    zones = payload.venue_zones or ["Main Stage", "Photo Zone A", "Photo Zone B", "Cosplay Lounge"]
    new_event_id = str(uuid.uuid4())

    # Phase 15: validate the optional ticketing API config BEFORE writing
    # anything (SSRF guards, key checks, encryption); a bad config is a 422
    # and no event is created.
    ticketing_columns = (
        prepare_new_event_config(payload.ticketing_verification, new_event_id)
        if payload.ticketing_verification is not None
        else None
    )

    row: dict[str, Any] = {
        "id": new_event_id,
        "name": payload.name.strip(),
        "description": payload.description.strip(),
        "status": "draft",
        "min_stamp_spend_idr": payload.min_stamp_spend_idr,
        "admin_void_pin": payload.admin_void_pin.strip(),
        "cold_bounty_multiplier": payload.cold_bounty_multiplier,
        "hidden_bounty_bonus_idr": payload.hidden_bounty_bonus_idr,
        "venue_zones": zones,
        "meetup_locations": payload.meetup_locations,
        "event_date": now,
        "started_at": None,
        "ended_at": None,
        "created_by": current_user["id"],
        "created_at": now,
        "updated_at": now,
    }
    # Schedule columns are only written when set, so a database without
    # migration 008 still accepts events created without them.
    for col in SCHEDULE_COLUMNS:
        value = getattr(payload, col)
        if value is not None:
            row[col] = value

    insert_sql = (
        f"INSERT INTO public.events ({', '.join(row)}) "
        f"VALUES ({', '.join(['%s'] * len(row))}) RETURNING *"
    )
    try:
        # One transaction: the event and its ticketing config land together,
        # or neither does.
        with conn.transaction():
            with conn.cursor() as cur:
                cur.execute(insert_sql, tuple(row.values()))
                event = cur.fetchone()
                if ticketing_columns is not None:
                    saved = insert_new_event_config(cur, new_event_id, ticketing_columns)
                    event = {
                        **event,
                        "ticketing_provider_type": saved["provider_type"],
                        "ticketing_enabled": bool(saved["enabled"]),
                    }
    except pg_errors.UndefinedColumn as exc:
        raise _migration_008_missing() from exc

    return EventEnvelope(event=EventOut.model_validate(event))


@router.patch("/events/{event_id}", response_model=EventEnvelope)
def update_event(
    event_id: str,
    payload: UpdateEventRequest,
    _: dict[str, Any] = Depends(require_organizer),
    conn: Connection[dict[str, Any]] = Depends(get_db),
) -> EventEnvelope:
    now = datetime.now(timezone.utc)
    sent = payload.model_fields_set
    updates: dict[str, Any] = {}
    if payload.meetup_locations is not None:
        updates["meetup_locations"] = payload.meetup_locations
    for col in SCHEDULE_COLUMNS:
        if col in sent:
            updates[col] = getattr(payload, col)

    try:
        with conn.transaction():
            with conn.cursor() as cur:
                cur.execute(
                    "SELECT * FROM public.events WHERE id = %s FOR UPDATE",
                    (event_id,),
                )
                existing = cur.fetchone()
                if not existing:
                    raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Event not found.")
                if not updates:
                    return EventEnvelope(event=EventOut.model_validate(existing))

                if "start_date" in updates or "end_date" in updates:
                    start = updates.get("start_date", existing.get("start_date"))
                    end = updates.get("end_date", existing.get("end_date"))
                    try:
                        check_event_date_range(start, end)
                    except ValueError as exc:
                        raise HTTPException(
                            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY, detail=str(exc)
                        ) from exc
                    if end is not None and end == start:
                        updates["end_date"] = None

                assignments = ", ".join(f"{col} = %s" for col in updates)
                cur.execute(
                    f"""
                    UPDATE public.events
                    SET {assignments}, updated_at = %s
                    WHERE id = %s
                    RETURNING *
                    """,
                    (*updates.values(), now, event_id),
                )
                updated_event = cur.fetchone()
    except pg_errors.UndefinedColumn as exc:
        raise _migration_008_missing() from exc

    return EventEnvelope(event=EventOut.model_validate(updated_event))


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
            cur.execute("SELECT * FROM public.events WHERE id = %s FOR UPDATE", (event_id,))
            existing = cur.fetchone()
            if not existing:
                raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Event not found.")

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

            welcome_announcement = None
            if payload.status == "active":
                cur.execute(
                    """
                    SELECT id FROM public.event_chat_messages
                    WHERE event_id = %s AND message_type = 'admin_announcement'
                    LIMIT 1
                    """,
                    (event_id,),
                )
                if not cur.fetchone():
                    min_spend = format_idr(int(updated_event["min_stamp_spend_idr"]))
                    text = (
                        f'Welcome to {updated_event["name"]}! Collect booth stamps ({min_spend}+ per booth) '
                        "and visit 3 booths in 60 minutes for a 1.25x streak boost!"
                    )
                    cur.execute(
                        """
                        INSERT INTO public.event_chat_messages (
                            id, event_id, sender_user_id, sender_username, sender_role,
                            message_type, announcement_text, target_character,
                            target_location, target_activity, interested_user_ids,
                            is_pinned, created_at
                        )
                        VALUES (%s, %s, %s, %s, 'organizer', 'admin_announcement', %s, NULL, NULL, NULL, '{}'::UUID[], TRUE, %s)
                        RETURNING *
                        """,
                        (
                            str(uuid.uuid4()),
                            event_id,
                            current_user["id"],
                            current_user["username"],
                            text,
                            now,
                        ),
                    )
                    welcome_announcement = cur.fetchone()

    return UpdateEventStatusResponse(
        event=EventOut.model_validate(updated_event),
        welcome_announcement=(
            EventChatMessageOut.model_validate(welcome_announcement)
            if welcome_announcement
            else None
        ),
    )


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
    now = datetime.now(timezone.utc)
    created_rows: list[dict[str, Any]] = []

    with conn.transaction():
        with conn.cursor() as cur:
            cur.execute("SELECT id FROM public.events WHERE id = %s", (event_id,))
            if not cur.fetchone():
                raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Event not found.")

            cur.execute("SELECT UPPER(uid_code) AS code FROM public.ticket_uids")
            existing_set = {row["code"] for row in cur.fetchall()}

            if payload.mode == "generate":
                count = max(1, min(50, payload.count or 10))
                assert payload.role_type is not None
                for _ in range(count):
                    code = generate_ticket_code(payload.role_type, existing_set)
                    cur.execute(
                        """
                        INSERT INTO public.ticket_uids (id, event_id, uid_code, role_type, claimed_by_user_id, claimed_at, created_at)
                        VALUES (%s, %s, %s, %s, NULL, NULL, %s)
                        RETURNING *
                        """,
                        (str(uuid.uuid4()), event_id, code, payload.role_type, now),
                    )
                    created_rows.append(cur.fetchone())
            else:
                for item in payload.tickets or []:
                    clean_code = item.uid_code.strip().upper()
                    if not clean_code or clean_code in existing_set:
                        continue
                    existing_set.add(clean_code)
                    cur.execute(
                        """
                        INSERT INTO public.ticket_uids (id, event_id, uid_code, role_type, claimed_by_user_id, claimed_at, created_at)
                        VALUES (%s, %s, %s, %s, NULL, NULL, %s)
                        RETURNING *
                        """,
                        (str(uuid.uuid4()), event_id, clean_code, item.role_type, now),
                    )
                    created_rows.append(cur.fetchone())

    return TicketsListResponse(tickets=[TicketUidOut.model_validate(t) for t in created_rows])


@router.post("/events/{event_id}/cold-bounty", response_model=ActivateColdBountyResponse)
def activate_cold_bounty(
    event_id: str,
    payload: ActivateColdBountyRequest,
    current_user: dict[str, Any] = Depends(require_organizer),
    conn: Connection[dict[str, Any]] = Depends(get_db),
) -> ActivateColdBountyResponse:
    now = datetime.now(timezone.utc)
    expires_at = now + timedelta(minutes=payload.duration_minutes)

    with conn.transaction():
        with conn.cursor() as cur:
            cur.execute("SELECT id FROM public.events WHERE id = %s", (event_id,))
            if not cur.fetchone():
                raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Event not found.")

            excluded = organizer_owned_booth_ids(cur, event_id)
            target_ids = [i for i in payload.tenant_event_ids if str(i) not in excluded]

            cur.execute(
                """
                UPDATE public.tenant_events
                SET is_cold_bounty = TRUE,
                    cold_bounty_expires_at = %s,
                    cold_bounty_multiplier = %s,
                    updated_at = %s
                WHERE event_id = %s AND id = ANY(%s::UUID[])
                RETURNING *
                """,
                (expires_at, payload.multiplier, now, event_id, target_ids),
            )
            updated_booths = attach_total_buyers(cur, cur.fetchall())
            if not updated_booths:
                raise HTTPException(
                    status_code=status.HTTP_404_NOT_FOUND,
                    detail="No matching booths found for cold-booth bounty.",
                )

            cur.execute(
                "SELECT id, brand_name FROM public.tenants WHERE id = ANY(%s::UUID[])",
                ([str(te["tenant_id"]) for te in updated_booths],),
            )
            brand_names = {str(r["id"]): r["brand_name"] for r in cur.fetchall()}
            boosted_names = ", ".join(
                f'{te["booth_number"]} {brand_names.get(str(te["tenant_id"]), "Booth")}'
                for te in sorted(updated_booths, key=lambda te: te["booth_number"])
            )
            msg_text = (
                f"GOLD COLD-BOOTH BOUNTY LIVE ({payload.duration_minutes}m): "
                f"{boosted_names} now grant a {payload.multiplier}x Leaderboard Spend Boost!"
            )
            cur.execute(
                """
                INSERT INTO public.event_chat_messages (
                    id, event_id, sender_user_id, sender_username, sender_role,
                    message_type, announcement_text, target_character,
                    target_location, target_activity, interested_user_ids,
                    is_pinned, created_at
                )
                VALUES (%s, %s, %s, %s, 'organizer', 'admin_announcement', %s, NULL, NULL, NULL, '{}'::UUID[], TRUE, %s)
                RETURNING *
                """,
                (
                    str(uuid.uuid4()),
                    event_id,
                    current_user["id"],
                    current_user["username"],
                    msg_text,
                    now,
                ),
            )
            announcement = cur.fetchone()

    commit_and_publish(
        conn,
        event_id,
        [
            ("bounty.updated", {"tenant_event_ids": [str(te["id"]) for te in updated_booths]}),
            ("meetup.created", {"message_id": str(announcement["id"]), "message_type": "admin_announcement"}),
        ],
    )
    return ActivateColdBountyResponse(
        tenant_events=[TenantEventOut.model_validate(te) for te in updated_booths],
        announcement=EventChatMessageOut.model_validate(announcement) if announcement else None,
    )


@router.delete("/events/{event_id}/cold-bounty/{tenant_event_id}", response_model=TenantEventEnvelope)
def clear_cold_bounty(
    event_id: str,
    tenant_event_id: str,
    _: dict[str, Any] = Depends(require_organizer),
    conn: Connection[dict[str, Any]] = Depends(get_db),
) -> TenantEventEnvelope:
    with conn.transaction():
        with conn.cursor() as cur:
            cur.execute(
                """
                UPDATE public.tenant_events
                SET is_cold_bounty = FALSE,
                    cold_bounty_expires_at = NULL,
                    updated_at = %s
                WHERE id = %s AND event_id = %s
                RETURNING *
                """,
                (datetime.now(timezone.utc), tenant_event_id, event_id),
            )
            updated = cur.fetchone()
            if not updated:
                raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Booth not found.")
            updated = attach_total_buyers_one(cur, updated)

    commit_and_publish(conn, event_id, [("bounty.updated", {"tenant_event_ids": [str(updated["id"])]})])
    return TenantEventEnvelope(tenant_event=TenantEventOut.model_validate(updated))


@router.patch("/booths/{tenant_event_id}/hidden-bounty", response_model=TenantEventEnvelope)
def toggle_hidden_bounty(
    tenant_event_id: str,
    payload: ToggleHiddenBountyRequest,
    _: dict[str, Any] = Depends(require_organizer),
    conn: Connection[dict[str, Any]] = Depends(get_db),
) -> TenantEventEnvelope:
    with conn.transaction():
        with conn.cursor() as cur:
            if payload.is_hidden_bounty:
                cur.execute("SELECT event_id FROM public.tenant_events WHERE id = %s", (tenant_event_id,))
                row = cur.fetchone()
                if row and tenant_event_id in organizer_owned_booth_ids(cur, row["event_id"]):
                    raise HTTPException(
                        status_code=status.HTTP_400_BAD_REQUEST,
                        detail="Organizer booths cannot hold a hidden bounty.",
                    )
            cur.execute(
                """
                UPDATE public.tenant_events
                SET is_hidden_bounty = %s,
                    updated_at = %s
                WHERE id = %s
                RETURNING *
                """,
                (payload.is_hidden_bounty, datetime.now(timezone.utc), tenant_event_id),
            )
            updated = cur.fetchone()
            if not updated:
                raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Booth not found.")
            updated = attach_total_buyers_one(cur, updated)

    commit_and_publish(
        conn, updated["event_id"], [("bounty.updated", {"tenant_event_ids": [str(updated["id"])]})]
    )
    return TenantEventEnvelope(tenant_event=TenantEventOut.model_validate(updated))


@router.post("/events/{event_id}/hidden-bounty/rotate", response_model=TenantEventsListResponse)
def rotate_hidden_bounties(
    event_id: str,
    payload: RotateHiddenBountyRequest,
    _: dict[str, Any] = Depends(require_organizer),
    conn: Connection[dict[str, Any]] = Depends(get_db),
) -> TenantEventsListResponse:
    now = datetime.now(timezone.utc)
    with conn.transaction():
        with conn.cursor() as cur:
            excluded = organizer_owned_booth_ids(cur, event_id)
            cur.execute("SELECT id FROM public.tenant_events WHERE event_id = %s", (event_id,))
            booth_ids = [str(row["id"]) for row in cur.fetchall() if str(row["id"]) not in excluded]
            if not booth_ids:
                return TenantEventsListResponse(tenant_events=[])

            default_cnt = max(3, min(5, (len(booth_ids) + 1) // 2))
            target_count = min(len(booth_ids), payload.count or default_cnt)
            chosen_ids = random.sample(booth_ids, target_count)

            cur.execute(
                """
                UPDATE public.tenant_events
                SET is_hidden_bounty = (id = ANY(%s::UUID[])),
                    updated_at = %s
                WHERE event_id = %s
                RETURNING *
                """,
                (chosen_ids, now, event_id),
            )
            updated = attach_total_buyers(cur, cur.fetchall())

    commit_and_publish(conn, event_id, [("bounty.updated", {"tenant_event_ids": [str(te["id"]) for te in updated]})])
    return TenantEventsListResponse(tenant_events=[TenantEventOut.model_validate(te) for te in updated])


@router.post("/transactions/{transaction_id}/dismiss-flag", response_model=TransactionEnvelope)
def dismiss_transaction_flag(
    transaction_id: str,
    _: dict[str, Any] = Depends(require_organizer),
    conn: Connection[dict[str, Any]] = Depends(get_db),
) -> TransactionEnvelope:
    with conn.transaction():
        with conn.cursor() as cur:
            cur.execute(
                """
                UPDATE public.transactions
                SET is_flagged = FALSE
                WHERE id = %s
                RETURNING *
                """,
                (transaction_id,),
            )
            updated = cur.fetchone()
            if not updated:
                raise HTTPException(
                    status_code=status.HTTP_404_NOT_FOUND,
                    detail="Transaction not found.",
                )
            updated = attach_transaction_items_one(cur, updated)

    return TransactionEnvelope(transaction=TransactionOut.model_validate(updated))


@router.get("/ledger", response_model=LedgerPageResponse)
def get_master_ledger(
    _: dict[str, Any] = Depends(require_organizer),
    conn: Connection[dict[str, Any]] = Depends(get_db),
    event_id: Annotated[str | None, Query(description="Limit to one event (omit for all events).")] = None,
    status_filter: Annotated[LedgerStatusFilter, Query(alias="status")] = "all",
    q: Annotated[str | None, Query(max_length=80, description="Visitor, QR, booth, brand or event name.")] = None,
    limit: Annotated[int, Query(ge=1, le=LEDGER_MAX_LIMIT)] = LEDGER_DEFAULT_LIMIT,
    cursor: Annotated[str | None, Query(max_length=512)] = None,
) -> LedgerPageResponse:
    """Master Dual-IDR Ledger, newest first, `limit` rows per page.

    Pass the previous page's `next_cursor` as `cursor` to load more; `has_more`
    is false on the last page. `total_count` counts every row matching the
    filters (independent of the cursor).
    """
    with conn.cursor() as cur:
        return fetch_ledger_page(
            cur,
            event_id=event_id,
            status_filter=status_filter,
            search=q,
            limit=limit,
            cursor=cursor,
        )
