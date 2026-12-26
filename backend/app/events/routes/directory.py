"""Event reads: the events bootstrap and one event's detail.

What each caller gets is decided in ../visibility.py."""

from __future__ import annotations

import uuid
from collections import Counter, defaultdict
from typing import Annotated, Any

from fastapi import APIRouter, Depends, Query
from psycopg import Connection, Cursor

from ...database import get_db
from ...identity.cashier import CashierScope, cashier_scope, require_event_in_scope
from ...identity.dependencies import get_optional_user_or_cashier
from ...identity.roles import attach_roles, is_organizer
from ...repositories.standings_repository import event_standings_present, event_totals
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
from ...sales.cashier_view import booth_for_viewer, pass_for_viewer
from ...sales.line_items import attach_transaction_items
from ...sales.rules import compute_leaderboard_standing
from ..attendance import verified_attendee_ids, with_attendee_badge
from ..repo import SELECTED_EVENT_NOT_FOUND, event_not_found, require_event
from ..ticketing_config import attach_ticketing_badge, ticketing_badges
from ..visibility import (
    anonymous_user_ids,
    has_joined_event,
    joined_event_ids,
    menu_items_for_viewer,
    owned_booth_rows,
    sanitize_booth_for_viewer,
    sanitize_brand_for_viewer,
    sanitize_event_for_viewer,
    sanitize_meetup_for_viewer,
    sanitize_participant_for_viewer,
    users_for_viewer,
    visible_tickets,
    visible_transactions,
)

router = APIRouter(prefix="/api/events", tags=["events"])

Row = dict[str, Any]

# A helper checks recent payments; the whole list would add up to the booth's sales.
CASHIER_ORDER_LIMIT = 25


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


def _attach_standing(
    cur: Cursor[Row], participant_rows: list[Row], event_rows: list[Row], stamp_rows: list[Row]
) -> list[Row]:
    """Each pass with its place on the event leaderboard: total, stamps, rank
    and gap, the same figures as GET /api/events/{id}/leaderboard. Before
    migration 018 there are only stamps (the rest is None)."""
    stamps = Counter(str(s["participant_id"]) for s in stamp_rows)
    rows = [{**p, "stamps_count": stamps[str(p["id"])]} for p in participant_rows]
    if not event_standings_present(cur):
        return rows
    totals = event_totals(cur, (e["id"] for e in event_rows))
    by_event: dict[str, list[Row]] = defaultdict(list)
    for p in rows:
        total = totals.get((str(p["event_id"]), str(p["user_id"])), {"total_spend_idr": 0, "first_tx_at": None})
        by_event[str(p["event_id"])].append(
            {**p, "total_spend_idr": total["total_spend_idr"], "first_tx_at": total["first_tx_at"]}
        )
    placed = {str(p["id"]): p for passes in by_event.values() for p in compute_leaderboard_standing(passes)}
    return [placed[str(p["id"])] for p in rows]


def _attach_attendee_badges(cur: Cursor[Row], participant_rows: list[Row], viewer: Row) -> list[Row]:
    """Who has a ticket: known to the visitor themselves and to organizers."""
    mine = [p for p in participant_rows if is_organizer(viewer) or str(p["user_id"]) == str(viewer["id"])]
    verified = verified_attendee_ids(cur, mine)
    known = {str(p["id"]) for p in mine}
    return [
        {**p, "is_verified_attendee": str(p["id"]) in verified} if str(p["id"]) in known else p
        for p in participant_rows
    ]


def _with_visitor_counts(cur: Cursor[Row], event_rows: list[Row]) -> list[Row]:
    """How many visitors joined: public, unlike who they are."""
    cur.execute(
        """
        SELECT event_id, COUNT(*)::INT AS visitors
        FROM public.event_participants
        WHERE event_id = ANY(%s::UUID[])
        GROUP BY event_id
        """,
        ([str(e["id"]) for e in event_rows],),
    )
    visitors = {str(row["event_id"]): row["visitors"] for row in cur.fetchall()}
    return [{**e, "participants_count": visitors.get(str(e["id"]), 0)} for e in event_rows]


def _signed_out_bootstrap(conn: Connection[Row], scope_id: str | None) -> EventsBootstrapResponse:
    """Signed-out callers: the basics of the active events and nothing else."""
    with conn.cursor() as cur:
        cur.execute(
            """
            SELECT * FROM public.events
            WHERE status = 'active' AND (%(id)s::UUID IS NULL OR id = %(id)s::UUID)
            ORDER BY created_at DESC
            """,
            {"id": scope_id},
        )
        event_rows = _with_visitor_counts(cur, cur.fetchall())
    if scope_id is not None and not event_rows:
        raise event_not_found()
    badges = ticketing_badges(conn)
    return EventsBootstrapResponse(
        events=[
            EventOut.model_validate(attach_ticketing_badge(sanitize_event_for_viewer(e, None), badges))
            for e in event_rows
        ],
        participants=[],
        tenants=[],
        tenant_events=[],
        tenant_items=[],
        stamps=[],
        transactions=[],
        ticket_uids=[],
        meetups=[],
        users=[],
    )


def _cashier_booth(cur: Cursor[Row], viewer: Row, scope: CashierScope) -> tuple[Row, Row, TenantEventOut]:
    """The event, brand and booth a device in Cashier Mode works for."""
    [event] = _with_visitor_counts(cur, [require_event(cur, scope.event_id)])
    brand = fetch_brand(cur, scope.brand_id)
    cur.execute("SELECT * FROM public.tenant_events WHERE id = %s", (scope.booth_id,))
    booth = cur.fetchone()
    if brand is None or booth is None:
        raise event_not_found()
    return (
        sanitize_event_for_viewer(event, viewer),
        sanitize_brand_for_viewer(brand, viewer),
        booth_for_viewer(TenantEventOut.model_validate(booth), viewer),
    )


def _cashier_menu(cur: Cursor[Row], scope: CashierScope) -> list[TenantItemOut]:
    return [TenantItemOut.model_validate(i) for i in _fetch_menu_items(cur, [scope.brand_id]) if i["is_active"]]


def _cashier_bootstrap(conn: Connection[Row], viewer: Row, scope: CashierScope) -> EventsBootstrapResponse:
    """Cashier Mode: what one booth needs to sell and nothing else. Its latest
    orders with the visitors on them, and no sales, buyer or visitor totals."""
    with conn.cursor() as cur:
        event, brand, booth = _cashier_booth(cur, viewer, scope)
        items = _cashier_menu(cur, scope)
        cur.execute(
            "SELECT * FROM public.transactions WHERE tenant_event_id = %s ORDER BY created_at DESC LIMIT %s",
            (scope.booth_id, CASHIER_ORDER_LIMIT),
        )
        orders = attach_transaction_items(cur, cur.fetchall())
        pass_ids = sorted({str(tx["participant_id"]) for tx in orders if tx["participant_id"] is not None})
        cur.execute("SELECT * FROM public.event_participants WHERE id = ANY(%s::UUID[])", (pass_ids,))
        passes = cur.fetchall()
        cur.execute(
            """
            SELECT * FROM public.stamps
            WHERE tenant_event_id = %s AND participant_id = ANY(%s::UUID[])
            ORDER BY unlocked_at ASC
            """,
            (scope.booth_id, pass_ids),
        )
        stamps = cur.fetchall()
        cur.execute(
            "SELECT * FROM public.users WHERE id = ANY(%s::UUID[]) AND id <> %s ORDER BY created_at ASC",
            (sorted({str(p["user_id"]) for p in passes}), viewer["id"]),
        )
        buyers = attach_roles(cur, cur.fetchall())

    anonymous = anonymous_user_ids([viewer, *buyers])
    seen_in = {str(p["user_id"]): {scope.event_id} for p in passes}
    return EventsBootstrapResponse(
        events=[EventOut.model_validate(attach_ticketing_badge(event, ticketing_badges(conn)))],
        participants=[
            pass_for_viewer(
                EventParticipantOut.model_validate(
                    sanitize_participant_for_viewer(p, viewer, anonymous=str(p["user_id"]) in anonymous)
                ),
                viewer,
            )
            for p in passes
        ],
        tenants=[TenantOut.model_validate(brand)],
        tenant_events=[booth],
        tenant_items=items,
        stamps=[StampOut.model_validate(s) for s in stamps],
        transactions=[TransactionOut.model_validate(tx) for tx in orders],
        ticket_uids=[],
        meetups=[],
        users=[UserOut.model_validate(u) for u in users_for_viewer([viewer, *buyers], seen_in, viewer)],
    )


def _cashier_event_detail(conn: Connection[Row], viewer: Row, scope: CashierScope) -> EventDetailResponse:
    with conn.cursor() as cur:
        event, brand, booth = _cashier_booth(cur, viewer, scope)
        items = _cashier_menu(cur, scope)
    tenant = TenantOut.model_validate(brand)
    return EventDetailResponse(
        event=EventOut.model_validate(event),
        tenants=[tenant],
        tenant_events=[booth],
        tenant_items=items,
        participants_count=event["participants_count"],
        my_participant=None,
        my_tenant=tenant,
        my_tenant_event=booth,
    )


@router.get("", response_model=EventsBootstrapResponse)
def list_events_bootstrap(
    viewer: dict[str, Any] | None = Depends(get_optional_user_or_cashier),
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
    if viewer is None:
        return _signed_out_bootstrap(conn, scope_id)
    cashier = cashier_scope(viewer)
    if cashier is not None:
        if scope_id is not None:
            require_event_in_scope(viewer, scope_id)
        return _cashier_bootstrap(conn, viewer, cashier)
    organizer = is_organizer(viewer)
    viewer_id = str(viewer["id"])

    def scoped(table_sql: str, order_sql: str, column: str = "event_id") -> list[Row]:
        if scope_id is None:
            cur.execute(f"SELECT * FROM {table_sql} ORDER BY {order_sql}")
        else:
            cur.execute(f"SELECT * FROM {table_sql} WHERE {column} = %s ORDER BY {order_sql}", (scope_id,))
        return cur.fetchall()

    with conn.cursor() as cur:
        event_rows = scoped("public.events", "created_at DESC", column="id")
        participant_rows = scoped("public.event_participants", "created_at ASC")
        tenant_event_rows = attach_total_buyers(cur, scoped("public.tenant_events", "booth_number ASC"))
        tenant_rows = _fetch_brands(
            cur, None if scope_id is None else sorted({str(te["tenant_id"]) for te in tenant_event_rows})
        )
        own_booths = owned_booth_rows(tenant_rows, tenant_event_rows, viewer)
        own_booth_ids = {str(te["id"]) for te in own_booths}
        joined = joined_event_ids(participant_rows, own_booths, viewer)

        # Drafts are the organizers' business until they go live.
        if not organizer:
            event_rows = [e for e in event_rows if e["status"] != "draft" or str(e["id"]) in joined]
        if scope_id is not None and not event_rows:
            raise event_not_found()
        event_rows = _with_visitor_counts(cur, event_rows)

        stamp_rows = scoped("public.stamps", "unlocked_at ASC")
        tx_rows = scoped("public.transactions", "created_at DESC")
        # From every stamp, before the viewer filters below: standings are public.
        participant_rows = _attach_standing(cur, participant_rows, event_rows, stamp_rows)
        ticket_rows = visible_tickets(scoped("public.ticket_uids", "created_at DESC"), viewer)
        meetup_rows = scoped("public.event_chat_messages", "is_pinned DESC, created_at DESC")

        visible_txs = visible_transactions(
            tx_rows, viewer=viewer, participant_rows=participant_rows, own_booth_ids=own_booth_ids
        )
        if not organizer:
            shown_events = {str(e["id"]) for e in event_rows}
            tenant_event_rows = [te for te in tenant_event_rows if str(te["event_id"]) in shown_events]
            shown_brands = {str(te["tenant_id"]) for te in tenant_event_rows}
            tenant_rows = [
                t for t in tenant_rows if str(t["id"]) in shown_brands or str(t["owner_user_id"]) == viewer_id
            ]
            participant_rows = [p for p in participant_rows if str(p["event_id"]) in joined]
            own_passes = {str(p["id"]) for p in participant_rows if str(p["user_id"]) == viewer_id}
            stamp_rows = [
                s
                for s in stamp_rows
                if str(s["participant_id"]) in own_passes or str(s["tenant_event_id"]) in own_booth_ids
            ]
            meetup_rows = [
                m
                for m in meetup_rows
                if str(m["event_id"]) in joined
                or (m["message_type"] == "admin_announcement" and str(m["event_id"]) in shown_events)
            ]

        participant_rows = _attach_attendee_badges(cur, participant_rows, viewer)

        item_rows = menu_items_for_viewer(
            _fetch_menu_items(cur, None if scope_id is None else [str(t["id"]) for t in tenant_rows]),
            tenant_rows,
            viewer,
        )

        # Only users the returned rows reference (never the whole user table).
        seen_in: dict[str, set[str]] = defaultdict(set)
        for row, column in [(p, "user_id") for p in participant_rows] + [(m, "sender_user_id") for m in meetup_rows]:
            seen_in[str(row[column])].add(str(row["event_id"]))
        related_ids = {viewer_id, *seen_in}
        if organizer:
            related_ids |= {str(t["owner_user_id"]) for t in tenant_rows}
        cur.execute(
            "SELECT * FROM public.users WHERE id = ANY(%s::UUID[]) ORDER BY created_at ASC",
            (sorted(related_ids),),
        )
        user_rows = attach_roles(cur, cur.fetchall())
        anonymous = anonymous_user_ids(user_rows)
        visible_txs = attach_transaction_items(cur, visible_txs)

    # Phase 15: provider badge per event (public info, as GET .../ticketing).
    badges = ticketing_badges(conn)

    return EventsBootstrapResponse(
        events=[
            EventOut.model_validate(attach_ticketing_badge(sanitize_event_for_viewer(e, viewer), badges))
            for e in event_rows
        ],
        participants=[
            EventParticipantOut.model_validate(
                sanitize_participant_for_viewer(p, viewer, anonymous=str(p["user_id"]) in anonymous)
            )
            for p in participant_rows
        ],
        tenants=[TenantOut.model_validate(sanitize_brand_for_viewer(t, viewer)) for t in tenant_rows],
        tenant_events=[
            TenantEventOut.model_validate(sanitize_booth_for_viewer(te, viewer, own_booth_ids))
            for te in tenant_event_rows
        ],
        tenant_items=[TenantItemOut.model_validate(i) for i in item_rows],
        stamps=[StampOut.model_validate(s) for s in stamp_rows],
        transactions=[TransactionOut.model_validate(tx) for tx in visible_txs],
        ticket_uids=[TicketUidOut.model_validate(t) for t in ticket_rows],
        meetups=[
            EventChatMessageOut.model_validate(sanitize_meetup_for_viewer(m, viewer, anonymous)) for m in meetup_rows
        ],
        users=[UserOut.model_validate(u) for u in users_for_viewer(user_rows, seen_in, viewer)],
    )


@router.get("/{event_id}", response_model=EventDetailResponse)
def get_event_detail(
    event_id: str,
    viewer: dict[str, Any] | None = Depends(get_optional_user_or_cashier),
    conn: Connection[dict[str, Any]] = Depends(get_db),
) -> EventDetailResponse:
    scope_id = _parse_scope(event_id)
    cashier = cashier_scope(viewer)
    if cashier is not None:
        require_event_in_scope(viewer, scope_id)
        return _cashier_event_detail(conn, viewer, cashier)
    with conn.cursor() as cur:
        event = require_event(cur, scope_id, detail=SELECTED_EVENT_NOT_FOUND)
        hidden = event["status"] != "active" if viewer is None else event["status"] == "draft"
        if hidden and not has_joined_event(cur, scope_id, viewer):
            raise event_not_found(SELECTED_EVENT_NOT_FOUND)
        [event] = _with_visitor_counts(cur, [event])

        tenant_events: list[Row] = []
        brands: list[Row] = []
        items: list[Row] = []
        my_participant = None
        my_tenant_event = None
        my_tenant = None
        if viewer is not None:
            cur.execute(
                "SELECT * FROM public.tenant_events WHERE event_id = %s ORDER BY booth_number ASC",
                (scope_id,),
            )
            tenant_events = attach_total_buyers(cur, cur.fetchall())
            brand_ids = sorted({str(te["tenant_id"]) for te in tenant_events})
            if brand_ids:
                brands = _fetch_brands(cur, brand_ids)
                items = menu_items_for_viewer(_fetch_menu_items(cur, brand_ids), brands, viewer)

            cur.execute(
                "SELECT * FROM public.event_participants WHERE event_id = %s ORDER BY created_at ASC", (scope_id,)
            )
            passes = cur.fetchall()
            if any(str(p["user_id"]) == str(viewer["id"]) for p in passes):
                cur.execute("SELECT participant_id FROM public.stamps WHERE event_id = %s", (scope_id,))
                passes = _attach_standing(cur, passes, [event], cur.fetchall())
                my_participant = with_attendee_badge(
                    cur, next(p for p in passes if str(p["user_id"]) == str(viewer["id"]))
                )
            my_tenant_event = fetch_user_booth(cur, event_id=scope_id, user_id=str(viewer["id"]))
            if my_tenant_event:
                my_tenant_event = attach_total_buyers_one(cur, my_tenant_event)
                my_tenant = fetch_brand(cur, my_tenant_event["tenant_id"])
        own_booth_ids = {str(te["id"]) for te in owned_booth_rows(brands, tenant_events, viewer)}

    return EventDetailResponse(
        event=EventOut.model_validate(sanitize_event_for_viewer(event, viewer)),
        tenants=[TenantOut.model_validate(sanitize_brand_for_viewer(t, viewer)) for t in brands],
        tenant_events=[
            TenantEventOut.model_validate(sanitize_booth_for_viewer(te, viewer, own_booth_ids))
            for te in tenant_events
        ],
        tenant_items=[TenantItemOut.model_validate(i) for i in items],
        participants_count=event["participants_count"],
        my_participant=EventParticipantOut.model_validate(my_participant) if my_participant else None,
        my_tenant=TenantOut.model_validate(my_tenant) if my_tenant else None,
        my_tenant_event=TenantEventOut.model_validate(my_tenant_event) if my_tenant_event else None,
    )
