"""Public event reads: the events bootstrap and one event's detail."""

from __future__ import annotations

import uuid
from collections import defaultdict
from typing import Annotated, Any

from fastapi import APIRouter, Depends, Query
from psycopg import Connection, Cursor

from ...database import get_db
from ...identity.dependencies import get_optional_current_user
from ...identity.roles import attach_roles
from ...schemas import (
    EventChatMessageOut,
    EventDetailResponse,
    EventOut,
    EventParticipantOut,
    EventsBootstrapResponse,
    StampOut,
    TenantEventOut,
    TenantItemOut,
    TenantOut,
    TicketUidOut,
    TransactionOut,
    UserOut,
)
from ...sales.booths_repo import attach_total_buyers, attach_total_buyers_one, fetch_brand, fetch_user_booth
from ...sales.line_items import attach_transaction_items
from ...sales.sales_repo import participant_points, with_points
from ...sales.scoring import score_participants, scoring_rules
from ..repo import SELECTED_EVENT_NOT_FOUND, event_not_found, require_event
from ..ticketing_config import attach_ticketing_badge, ticketing_badges
from ..visibility import (
    booth_event_ids_for_viewer,
    menu_items_for_viewer,
    sanitize_event_for_viewer,
    sanitize_participant_for_viewer,
    sanitize_user_for_viewer,
    visible_tickets,
    visible_transactions,
)

router = APIRouter(prefix="/api/events", tags=["events"])

Row = dict[str, Any]


def _parse_scope(event_id: str | None) -> str | None:
    if not event_id:
        return None
    try:
        return str(uuid.UUID(event_id))
    except ValueError as exc:
        raise event_not_found() from exc


def _fetch_brands(cur: Cursor[Row], brand_ids: list[str] | None) -> list[Row]:
    """All brands, or only the given ones."""
    if brand_ids is None:
        cur.execute("SELECT * FROM public.tenants ORDER BY brand_name ASC")
    else:
        cur.execute(
            "SELECT * FROM public.tenants WHERE id = ANY(%s::UUID[]) ORDER BY brand_name ASC",
            (brand_ids,),
        )
    return cur.fetchall()


def _fetch_menu_items(cur: Cursor[Row], brand_ids: list[str] | None) -> list[Row]:
    """All menu items, or only the given brands' ones."""
    if brand_ids is None:
        cur.execute("SELECT * FROM public.tenant_items ORDER BY sort_order ASC, created_at ASC")
    else:
        cur.execute(
            """
            SELECT * FROM public.tenant_items
            WHERE tenant_id = ANY(%s::UUID[])
            ORDER BY sort_order ASC, created_at ASC
            """,
            (brand_ids,),
        )
    return cur.fetchall()


def _attach_points(participant_rows: list[Row], event_rows: list[Row], tx_rows: list[Row]) -> list[Row]:
    """Each pass with its leaderboard points, scored by its own event's rules."""
    tx_by_event: dict[str, list[Row]] = defaultdict(list)
    for tx in tx_rows:
        tx_by_event[str(tx["event_id"])].append(tx)
    points: dict[str, int] = {}
    for event in event_rows:
        points.update(score_participants(tx_by_event[str(event["id"])], scoring_rules(event)))
    return [{**p, "leaderboard_points": points.get(str(p["id"]), 0)} for p in participant_rows]


@router.get("", response_model=EventsBootstrapResponse)
def list_events_bootstrap(
    viewer: dict[str, Any] | None = Depends(get_optional_current_user),
    conn: Connection[dict[str, Any]] = Depends(get_db),
    event_id: Annotated[
        str | None,
        Query(
            description=(
                "Scope the bootstrap to one event (live refresh): only that event's rows, "
                "its booths' brands/menus and the users they reference."
            ),
        ),
    ] = None,
) -> EventsBootstrapResponse:
    scope_id = _parse_scope(event_id)

    def scoped(table_sql: str, order_sql: str, column: str = "event_id") -> list[Row]:
        if scope_id is None:
            cur.execute(f"SELECT * FROM {table_sql} ORDER BY {order_sql}")
        else:
            cur.execute(f"SELECT * FROM {table_sql} WHERE {column} = %s ORDER BY {order_sql}", (scope_id,))
        return cur.fetchall()

    with conn.cursor() as cur:
        events_rows = scoped("public.events", "created_at DESC", column="id")
        if scope_id is not None and not events_rows:
            raise event_not_found()

        participant_rows = scoped("public.event_participants", "created_at ASC")
        tenant_event_rows = attach_total_buyers(cur, scoped("public.tenant_events", "booth_number ASC"))
        tenant_rows = _fetch_brands(
            cur, None if scope_id is None else sorted({str(te["tenant_id"]) for te in tenant_event_rows})
        )
        item_rows = menu_items_for_viewer(
            _fetch_menu_items(cur, None if scope_id is None else [str(t["id"]) for t in tenant_rows]),
            tenant_rows,
            viewer,
        )
        stamp_rows = scoped("public.stamps", "unlocked_at ASC")
        tx_rows = scoped("public.transactions", "created_at DESC")
        # From every sale, before the viewer filter below: points are public.
        participant_rows = _attach_points(participant_rows, events_rows, tx_rows)
        ticket_rows = scoped("public.ticket_uids", "created_at DESC")
        meetup_rows = scoped("public.event_chat_messages", "is_pinned DESC, created_at DESC")

        # Only users the returned rows reference (never the whole user table).
        related_ids = (
            {str(p["user_id"]) for p in participant_rows}
            | {str(t["owner_user_id"]) for t in tenant_rows}
            | {str(m["sender_user_id"]) for m in meetup_rows}
            | ({str(viewer["id"])} if viewer else set())
        )
        cur.execute(
            "SELECT * FROM public.users WHERE id = ANY(%s::UUID[]) ORDER BY created_at ASC",
            (sorted(related_ids),),
        )
        user_rows = attach_roles(cur, cur.fetchall())

        viewer_booth_event_ids = booth_event_ids_for_viewer(tenant_rows, tenant_event_rows, viewer)
        visible_txs = attach_transaction_items(
            cur,
            visible_transactions(
                tx_rows,
                viewer=viewer,
                participant_rows=participant_rows,
                brand_rows=tenant_rows,
                tenant_event_rows=tenant_event_rows,
            ),
        )

    # Phase 15: provider badge per event (public info, as GET .../ticketing).
    badges = ticketing_badges(conn)

    return EventsBootstrapResponse(
        events=[
            EventOut.model_validate(attach_ticketing_badge(sanitize_event_for_viewer(e, viewer), badges))
            for e in events_rows
        ],
        participants=[
            EventParticipantOut.model_validate(sanitize_participant_for_viewer(p, viewer, viewer_booth_event_ids))
            for p in participant_rows
        ],
        tenants=[TenantOut.model_validate(t) for t in tenant_rows],
        tenant_events=[TenantEventOut.model_validate(te) for te in tenant_event_rows],
        tenant_items=[TenantItemOut.model_validate(i) for i in item_rows],
        stamps=[StampOut.model_validate(s) for s in stamp_rows],
        transactions=[TransactionOut.model_validate(tx) for tx in visible_txs],
        ticket_uids=[TicketUidOut.model_validate(t) for t in visible_tickets(ticket_rows, viewer)],
        meetups=[EventChatMessageOut.model_validate(m) for m in meetup_rows],
        users=[UserOut.model_validate(sanitize_user_for_viewer(u, viewer)) for u in user_rows],
    )


@router.get("/{event_id}", response_model=EventDetailResponse)
def get_event_detail(
    event_id: str,
    viewer: dict[str, Any] | None = Depends(get_optional_current_user),
    conn: Connection[dict[str, Any]] = Depends(get_db),
) -> EventDetailResponse:
    with conn.cursor() as cur:
        event = require_event(cur, event_id, detail=SELECTED_EVENT_NOT_FOUND)

        cur.execute(
            "SELECT * FROM public.tenant_events WHERE event_id = %s ORDER BY booth_number ASC",
            (event_id,),
        )
        tenant_events = attach_total_buyers(cur, cur.fetchall())

        brand_ids = sorted({str(te["tenant_id"]) for te in tenant_events})
        brands: list[Row] = []
        items: list[Row] = []
        if brand_ids:
            brands = _fetch_brands(cur, brand_ids)
            items = menu_items_for_viewer(_fetch_menu_items(cur, brand_ids), brands, viewer)

        cur.execute(
            "SELECT COUNT(*)::INT AS cnt FROM public.event_participants WHERE event_id = %s",
            (event_id,),
        )
        participants_count = int(cur.fetchone()["cnt"])

        my_participant = None
        my_tenant_event = None
        my_tenant = None
        if viewer is not None:
            cur.execute(
                "SELECT * FROM public.event_participants WHERE event_id = %s AND user_id = %s",
                (event_id, viewer["id"]),
            )
            my_participant = cur.fetchone()
            if my_participant:
                points = participant_points(cur, event=event, participant_id=my_participant["id"])
                my_participant = with_points(my_participant, points)
            my_tenant_event = fetch_user_booth(cur, event_id=event_id, user_id=str(viewer["id"]))
            if my_tenant_event:
                my_tenant_event = attach_total_buyers_one(cur, my_tenant_event)
                my_tenant = fetch_brand(cur, my_tenant_event["tenant_id"])

    return EventDetailResponse(
        event=EventOut.model_validate(sanitize_event_for_viewer(event, viewer)),
        tenants=[TenantOut.model_validate(t) for t in brands],
        tenant_events=[TenantEventOut.model_validate(te) for te in tenant_events],
        tenant_items=[TenantItemOut.model_validate(i) for i in items],
        participants_count=participants_count,
        my_participant=EventParticipantOut.model_validate(my_participant) if my_participant else None,
        my_tenant=TenantOut.model_validate(my_tenant) if my_tenant else None,
        my_tenant_event=TenantEventOut.model_validate(my_tenant_event) if my_tenant_event else None,
    )
