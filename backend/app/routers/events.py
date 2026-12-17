from __future__ import annotations

import uuid
from datetime import datetime, timezone
from typing import Annotated, Any

from fastapi import APIRouter, Depends, HTTPException, Query, status
from psycopg import Connection, Cursor, errors as pg_errors

from ..account import ANONYMOUS_HANDLE, is_anonymous_on_leaderboard
from ..database import get_db
from ..ledger import generate_cryptographic_qr_code
from ..roles import (
    BUYER,
    is_demo_ticket_code,
    MERCHANT,
    STAFF,
    TICKET_CLAIMABLE_ROLES,
    attach_roles,
    attach_roles_one,
    grant_role,
    is_organizer,
)
from ..schemas import (
    TicketVerificationOut,
    CheckInRequest,
    CheckInResponse,
    EventChatMessageOut,
    EventDetailResponse,
    EventOut,
    EventParticipantOut,
    EventsBootstrapResponse,
    LinkBoothRequest,
    LinkBoothResponse,
    StampOut,
    TenantEventOut,
    TenantItemOut,
    TenantOut,
    TicketUidOut,
    TransactionOut,
    UserOut,
)
from ..security import get_current_user, get_optional_current_user
from ..services.ticketing import load_enabled_config, raise_for_outcome, verification_service
from .ticketing import attach_ticketing_badge, ticketing_badges, verification_out
from ..tenant_stats import (
    attach_total_buyers,
    attach_total_buyers_one,
    attach_transaction_items,
    booth_number_taken,
    fetch_brand,
    fetch_user_booth,
    is_booth_number_violation,
)

router = APIRouter(prefix="/api/events", tags=["events"])


def _sanitize_participant_for_viewer(
    row: dict[str, Any],
    viewer: dict[str, Any] | None,
    booth_event_ids: frozenset[str] = frozenset(),
) -> dict[str, Any]:
    """Hide private pass fields from everyone but the pass owner and organizers.

    The pass code (qr_code) is the visitor's POS credential: besides its owner
    and organizers, only booths at the same event see it (their POS searches
    and scans it, exactly what GET /participants/lookup allows them).
    """
    copy = dict(row)
    is_owner = viewer is not None and str(row["user_id"]) == str(viewer["id"])
    if not (is_owner or is_organizer(viewer)):
        copy["actual_spent_idr"] = 0
        if str(row["event_id"]) not in booth_event_ids:
            copy["qr_code"] = ""
        # Phase 12: the verified ticket holder is shown to the pass owner, the
        # organizer and (via the POS lookup) the scanning booth only.
        for key in ("external_ticket_code", "holder_name", "holder_pairwise_id", "ticket_tier", "last_verified_at"):
            copy[key] = None
    return copy


def _sanitize_user_for_viewer(
    row: dict[str, Any],
    viewer: dict[str, Any] | None,
) -> dict[str, Any]:
    """Other people's rows never carry their email; users who opted out of the
    leaderboard also lose their handle and photo (their participant rows still
    rank, so a real name here would undo the opt-out)."""
    copy = dict(row)
    is_owner = viewer is not None and str(row["id"]) == str(viewer["id"])
    if not (is_owner or is_organizer(viewer)):
        copy["lifetime_actual_spent_idr"] = 0
        copy["email"] = ""
        if is_anonymous_on_leaderboard(row):
            copy["username"] = ANONYMOUS_HANDLE
            copy["avatar_url"] = None
    return copy


def _sanitize_event_for_viewer(
    row: dict[str, Any],
    viewer: dict[str, Any] | None,
) -> dict[str, Any]:
    copy = dict(row)
    if not is_organizer(viewer):
        copy["admin_void_pin"] = ""
    return copy


def _menu_items_for_viewer(
    item_rows: list[dict[str, Any]],
    brand_rows: list[dict[str, Any]],
    viewer: dict[str, Any] | None,
) -> list[dict[str, Any]]:
    """Phase 13 buyer privacy: a brand's menu (names, prices, stock_qty) is seller-private.

    Visitors see booths, never what a booth sells: they visit in person. Only
    the brand's owner gets its menu (Booth Setup + POS), and organizers get
    every menu because they may run any booth's POS terminal.
    """
    if viewer is None:
        return []
    if is_organizer(viewer):
        return item_rows
    viewer_id = str(viewer["id"])
    own_brand_ids = {str(b["id"]) for b in brand_rows if str(b["owner_user_id"]) == viewer_id}
    return [i for i in item_rows if str(i["tenant_id"]) in own_brand_ids]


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
    scope_id: str | None = None
    if event_id:
        try:
            scope_id = str(uuid.UUID(event_id))
        except ValueError as exc:
            raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Event not found.") from exc

    def scoped(table_sql: str, order_sql: str, column: str = "event_id") -> list[dict[str, Any]]:
        if scope_id is None:
            cur.execute(f"SELECT * FROM {table_sql} ORDER BY {order_sql}")
        else:
            cur.execute(f"SELECT * FROM {table_sql} WHERE {column} = %s ORDER BY {order_sql}", (scope_id,))
        return cur.fetchall()

    with conn.cursor() as cur:
        events_rows = scoped("public.events", "created_at DESC", column="id")
        if scope_id is not None and not events_rows:
            raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Event not found.")

        participant_rows = scoped("public.event_participants", "created_at ASC")
        tenant_event_rows = attach_total_buyers(cur, scoped("public.tenant_events", "booth_number ASC"))

        if scope_id is None:
            cur.execute("SELECT * FROM public.tenants ORDER BY brand_name ASC")
        else:
            cur.execute(
                "SELECT * FROM public.tenants WHERE id = ANY(%s::UUID[]) ORDER BY brand_name ASC",
                (sorted({str(te["tenant_id"]) for te in tenant_event_rows}),),
            )
        tenant_rows = cur.fetchall()

        if scope_id is None:
            cur.execute("SELECT * FROM public.tenant_items ORDER BY sort_order ASC, created_at ASC")
        else:
            cur.execute(
                """
                SELECT * FROM public.tenant_items
                WHERE tenant_id = ANY(%s::UUID[])
                ORDER BY sort_order ASC, created_at ASC
                """,
                ([str(t["id"]) for t in tenant_rows],),
            )
        item_rows = _menu_items_for_viewer(cur.fetchall(), tenant_rows, viewer)

        stamp_rows = scoped("public.stamps", "unlocked_at ASC")
        tx_rows = scoped("public.transactions", "created_at DESC")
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

        # Events where the viewer runs a booth: their POS needs those pass codes.
        if viewer is None:
            viewer_booth_event_ids: frozenset[str] = frozenset()
        else:
            own_brand_ids = {str(t["id"]) for t in tenant_rows if str(t["owner_user_id"]) == str(viewer["id"])}
            viewer_booth_event_ids = frozenset(
                str(te["event_id"]) for te in tenant_event_rows if str(te["tenant_id"]) in own_brand_ids
            )

        # Privacy-aware transaction visibility
        if viewer is None:
            visible_txs: list[dict[str, Any]] = []
        elif is_organizer(viewer):
            visible_txs = tx_rows
        else:
            viewer_id = str(viewer["id"])
            viewer_participant_ids = {
                str(p["id"]) for p in participant_rows if str(p["user_id"]) == viewer_id
            }
            viewer_brand_ids = {
                str(t["id"]) for t in tenant_rows if str(t["owner_user_id"]) == viewer_id
            }
            viewer_booth_ids = {
                str(te["id"]) for te in tenant_event_rows if str(te["tenant_id"]) in viewer_brand_ids
            }
            visible_txs = [
                tx
                for tx in tx_rows
                if str(tx["participant_id"]) in viewer_participant_ids
                or str(tx["tenant_event_id"]) in viewer_booth_ids
            ]
        visible_txs = attach_transaction_items(cur, visible_txs)

    # Phase 15: provider badge per event (public info, as GET .../ticketing).
    badges = ticketing_badges(conn)

    # Non-organizers only see their own claimed tickets or unclaimed demo codes
    if is_organizer(viewer):
        visible_tickets = ticket_rows
    else:
        viewer_id = str(viewer["id"]) if viewer else None
        visible_tickets = [
            t
            for t in ticket_rows
            if (t["claimed_by_user_id"] is None and is_demo_ticket_code(t["uid_code"]))
            or (viewer_id is not None and str(t["claimed_by_user_id"]) == viewer_id)
        ]

    return EventsBootstrapResponse(
        events=[
            EventOut.model_validate(attach_ticketing_badge(_sanitize_event_for_viewer(e, viewer), badges))
            for e in events_rows
        ],
        participants=[
            EventParticipantOut.model_validate(
                _sanitize_participant_for_viewer(p, viewer, viewer_booth_event_ids)
            )
            for p in participant_rows
        ],
        tenants=[TenantOut.model_validate(t) for t in tenant_rows],
        tenant_events=[TenantEventOut.model_validate(te) for te in tenant_event_rows],
        tenant_items=[TenantItemOut.model_validate(i) for i in item_rows],
        stamps=[StampOut.model_validate(s) for s in stamp_rows],
        transactions=[TransactionOut.model_validate(tx) for tx in visible_txs],
        ticket_uids=[TicketUidOut.model_validate(t) for t in visible_tickets],
        meetups=[EventChatMessageOut.model_validate(m) for m in meetup_rows],
        users=[UserOut.model_validate(_sanitize_user_for_viewer(u, viewer)) for u in user_rows],
    )


@router.get("/{event_id}", response_model=EventDetailResponse)
def get_event_detail(
    event_id: str,
    viewer: dict[str, Any] | None = Depends(get_optional_current_user),
    conn: Connection[dict[str, Any]] = Depends(get_db),
) -> EventDetailResponse:
    with conn.cursor() as cur:
        cur.execute("SELECT * FROM public.events WHERE id = %s", (event_id,))
        event = cur.fetchone()
        if not event:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail="Selected event was not found.",
            )

        cur.execute(
            "SELECT * FROM public.tenant_events WHERE event_id = %s ORDER BY booth_number ASC",
            (event_id,),
        )
        tenant_events = attach_total_buyers(cur, cur.fetchall())

        brand_ids = sorted({str(te["tenant_id"]) for te in tenant_events})
        brands: list[dict[str, Any]] = []
        items: list[dict[str, Any]] = []
        if brand_ids:
            cur.execute(
                "SELECT * FROM public.tenants WHERE id = ANY(%s::UUID[]) ORDER BY brand_name ASC",
                (brand_ids,),
            )
            brands = cur.fetchall()
            cur.execute(
                """
                SELECT * FROM public.tenant_items
                WHERE tenant_id = ANY(%s::UUID[])
                ORDER BY sort_order ASC, created_at ASC
                """,
                (brand_ids,),
            )
            items = _menu_items_for_viewer(cur.fetchall(), brands, viewer)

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
            my_tenant_event = fetch_user_booth(cur, event_id=event_id, user_id=str(viewer["id"]))
            if my_tenant_event:
                my_tenant_event = attach_total_buyers_one(cur, my_tenant_event)
                my_tenant = fetch_brand(cur, my_tenant_event["tenant_id"])

    return EventDetailResponse(
        event=EventOut.model_validate(_sanitize_event_for_viewer(event, viewer)),
        tenants=[TenantOut.model_validate(t) for t in brands],
        tenant_events=[TenantEventOut.model_validate(te) for te in tenant_events],
        tenant_items=[TenantItemOut.model_validate(i) for i in items],
        participants_count=participants_count,
        my_participant=EventParticipantOut.model_validate(my_participant) if my_participant else None,
        my_tenant=TenantOut.model_validate(my_tenant) if my_tenant else None,
        my_tenant_event=TenantEventOut.model_validate(my_tenant_event) if my_tenant_event else None,
    )


def _resolve_or_create_brand(
    cur: Cursor[dict[str, Any]],
    *,
    current_user: dict[str, Any],
    tenant_id: str | None,
    brand_name: str | None,
    brand_description: str | None,
    now: datetime,
) -> tuple[dict[str, Any], bool]:
    """Pick the caller's global brand for a new booth, creating one only if they have none.

    Returns (brand_row, is_new_brand).
    """
    user_id = str(current_user["id"])
    if tenant_id:
        cur.execute(
            "SELECT * FROM public.tenants WHERE id = %s AND owner_user_id = %s",
            (tenant_id, user_id),
        )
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


def _ensure_pass_and_checkin_stamp(
    cur: Cursor[dict[str, Any]], *, event_id: str, user_id: str, now: datetime
) -> tuple[dict[str, Any], dict[str, Any], bool]:
    """The caller's EV-XXXXXX pass (row-locked, created if missing) and Stamp #1.

    Returns (participant, check_in_stamp, is_new_participant).
    """
    cur.execute(
        "SELECT * FROM public.event_participants WHERE event_id = %s AND user_id = %s FOR UPDATE",
        (event_id, user_id),
    )
    participant = cur.fetchone()
    is_new_participant = False
    if not participant:
        is_new_participant = True
        cur.execute(
            "SELECT qr_code FROM public.event_participants WHERE event_id = %s",
            (event_id,),
        )
        existing_codes = {row["qr_code"] for row in cur.fetchall()}
        qr_code = generate_cryptographic_qr_code(existing_codes)

        cur.execute(
            """
            INSERT INTO public.event_participants (
                id, event_id, user_id, qr_code,
                actual_spent_idr, leaderboard_idr, streak_expires_at,
                created_at, updated_at
            )
            VALUES (%s, %s, %s, %s, 0, 0, NULL, %s, %s)
            RETURNING *
            """,
            (str(uuid.uuid4()), event_id, user_id, qr_code, now, now),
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


def _joined_events_count(cur: Cursor[dict[str, Any]], user_id: str) -> int:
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


def _execute_check_in(
    conn: Connection[dict[str, Any]],
    *,
    event_id: str,
    current_user: dict[str, Any],
    uid_code: str,
    booth_number: str | None = None,
    tenant_id: str | None = None,
    brand_name: str | None = None,
    brand_description: str | None = None,
    require_merchant_role: bool = False,
) -> dict[str, Any]:
    normalized_code = uid_code.strip().upper()
    if not normalized_code:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Please enter your Event Ticket Code.",
        )

    now = datetime.now(timezone.utc)
    user_id = str(current_user["id"])

    with conn.cursor() as cur:
        cur.execute("SELECT * FROM public.events WHERE id = %s", (event_id,))
        event = cur.fetchone()
        if not event:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail="Selected event was not found.",
            )
        if event["status"] != "active":
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="Only active events accept new Event Ticket Code check-ins.",
            )

        # Single-claim lock on ticket_uids
        cur.execute(
            """
            SELECT * FROM public.ticket_uids
            WHERE event_id = %s AND UPPER(uid_code) = %s
            FOR UPDATE
            """,
            (event_id, normalized_code),
        )
        ticket = cur.fetchone()
        if not ticket:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail=f'Event Ticket Code "{normalized_code}" is invalid for {event["name"]}.',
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

        participant, check_in_stamp, is_new_participant = _ensure_pass_and_checkin_stamp(
            cur, event_id=event_id, user_id=user_id, now=now
        )

        # Merchant ticket: register this event's booth for the caller's global brand.
        tenant_event = fetch_user_booth(cur, event_id=event_id, user_id=user_id, for_update=True)
        if (
            require_merchant_role
            and tenant_event is not None
            and str(ticket["claimed_by_user_id"] or "") != user_id
        ):
            # Join as Booth with a second, unused booth code: keep that code free
            # for another tenant instead of silently claiming it.
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail=(
                    f'You already have booth {tenant_event["booth_number"]} at {event["name"]}. '
                    "Open the Event Hub to manage it."
                ),
            )
        brand: dict[str, Any] | None = None
        is_new_tenant_event = False
        is_new_brand = False
        if ticket_role == MERCHANT and not tenant_event:
            is_new_tenant_event = True
            cur.execute(
                "SELECT booth_number FROM public.tenant_events WHERE event_id = %s",
                (event_id,),
            )
            existing_booths = {r["booth_number"].upper() for r in cur.fetchall()}
            clean_booth_number = (booth_number or "").strip().upper()
            if clean_booth_number and clean_booth_number in existing_booths:
                raise booth_number_taken(clean_booth_number)
            if not clean_booth_number:
                idx = len(existing_booths) + 1
                while f"E-{idx:02d}" in existing_booths:
                    idx += 1
                clean_booth_number = f"E-{idx:02d}"

            brand, is_new_brand = _resolve_or_create_brand(
                cur,
                current_user=current_user,
                tenant_id=tenant_id,
                brand_name=brand_name,
                brand_description=brand_description,
                now=now,
            )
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
                        event_id,
                        clean_booth_number,
                        int(event["hidden_bounty_bonus_idr"]),
                        now,
                        now,
                    ),
                )
            except pg_errors.UniqueViolation as exc:
                # A concurrent check-in claimed the same booth number first.
                if is_booth_number_violation(exc):
                    raise booth_number_taken(clean_booth_number) from exc
                raise
            tenant_event = cur.fetchone()

        if tenant_event:
            tenant_event = attach_total_buyers_one(cur, tenant_event)
            if brand is None:
                brand = fetch_brand(cur, tenant_event["tenant_id"])

        # Claim ticket_uids row (single-claim)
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

        # Recompute distinct joined event count & update user merchant flags
        events_count = _joined_events_count(cur, user_id)

        # Role grants (idempotent). Merchant access is global, like the Phase 1
        # is_merchant flag; staff tickets grant access to this event only.
        grant_role(cur, user_id=user_id, role=BUYER)
        if ticket_role == MERCHANT:
            grant_role(cur, user_id=user_id, role=MERCHANT)
        elif ticket_role == STAFF:
            grant_role(cur, user_id=user_id, role=STAFF, event_id=event_id)

        upgrading_to_merchant = ticket_role == MERCHANT
        new_view_mode = "merchant" if upgrading_to_merchant else current_user["active_view_mode"]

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

    return {
        "event": event,
        "role_type": ticket_role,
        "participant": participant,
        "tenant": brand,
        "tenant_event": tenant_event,
        "is_new_brand": is_new_brand,
        "check_in_stamp": check_in_stamp,
        "ticket_uid": claimed_ticket,
        "user": updated_user,
        "is_new_join": is_new_participant or is_new_tenant_event,
    }


EXTERNAL_TICKET_TAKEN_MESSAGE = "This ticket is already linked to another attendee's pass for this event."


def _external_check_in(
    conn: Connection[dict[str, Any]],
    *,
    event_id: str,
    current_user: dict[str, Any],
    uid_code: str,
) -> CheckInResponse | None:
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
    try:
        with conn.transaction():
            with conn.cursor() as cur:
                cur.execute("SELECT * FROM public.events WHERE id = %s", (event_id,))
                event = cur.fetchone()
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
    config = load_enabled_config(str(event["id"]), conn)
    if config is None:
        return None
    if taken:  # checked before the lookup: no upstream quota spent
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail=EXTERNAL_TICKET_TAKEN_MESSAGE)

    outcome = verification_service.verify_ticket_holder(
        event_id=str(event["id"]),
        ticket_code=code,
        trigger_source="event_check_in",
        participant=existing,
        config=config,
    )
    raise_for_outcome(outcome)
    result = outcome.result
    now = datetime.now(timezone.utc)

    try:
        with conn.transaction():
            with conn.cursor() as cur:
                participant, check_in_stamp, is_new = _ensure_pass_and_checkin_stamp(
                    cur, event_id=str(event["id"]), user_id=user_id, now=now
                )
                verified = result.status == "VALID"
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
                    (_joined_events_count(cur, user_id), now, user_id),
                )
                updated_user = attach_roles_one(cur, cur.fetchone())
    except pg_errors.UniqueViolation as exc:
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail=EXTERNAL_TICKET_TAKEN_MESSAGE) from exc

    verification: TicketVerificationOut = verification_out(outcome)
    return CheckInResponse(
        event=EventOut.model_validate(_sanitize_event_for_viewer(event, current_user)),
        role_type=BUYER,
        participant=EventParticipantOut.model_validate(participant),
        tenant=None,
        tenant_event=None,
        is_new_brand=False,
        check_in_stamp=StampOut.model_validate(check_in_stamp),
        ticket_uid=None,
        user=UserOut.model_validate(updated_user) if updated_user else None,
        is_new_join=is_new,
        ticket_verification=verification,
    )


@router.post("/{event_id}/check-in", response_model=CheckInResponse)
def check_in_event(
    event_id: str,
    payload: CheckInRequest,
    current_user: dict[str, Any] = Depends(get_current_user),
    conn: Connection[dict[str, Any]] = Depends(get_db),
) -> CheckInResponse:
    external = _external_check_in(conn, event_id=event_id, current_user=current_user, uid_code=payload.uid_code)
    if external is not None:
        return external

    with conn.transaction():
        res = _execute_check_in(
            conn,
            event_id=event_id,
            current_user=current_user,
            uid_code=payload.uid_code,
            booth_number=payload.booth_number,
            tenant_id=payload.tenant_id,
            brand_name=payload.brand_name,
            brand_description=payload.brand_description,
            require_merchant_role=False,
        )

    return CheckInResponse(
        event=EventOut.model_validate(_sanitize_event_for_viewer(res["event"], current_user)),
        role_type=res["role_type"],
        participant=EventParticipantOut.model_validate(res["participant"]),
        tenant=TenantOut.model_validate(res["tenant"]) if res["tenant"] else None,
        tenant_event=TenantEventOut.model_validate(res["tenant_event"]) if res["tenant_event"] else None,
        is_new_brand=res["is_new_brand"],
        check_in_stamp=StampOut.model_validate(res["check_in_stamp"]),
        ticket_uid=TicketUidOut.model_validate(res["ticket_uid"]) if res["ticket_uid"] else None,
        user=UserOut.model_validate(res["user"]) if res["user"] else None,
        is_new_join=res["is_new_join"],
    )


@router.post("/{event_id}/link-booth", response_model=LinkBoothResponse)
def link_booth(
    event_id: str,
    payload: LinkBoothRequest,
    current_user: dict[str, Any] = Depends(get_current_user),
    conn: Connection[dict[str, Any]] = Depends(get_db),
) -> LinkBoothResponse:
    with conn.transaction():
        res = _execute_check_in(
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
        if not res["tenant_event"] or not res["tenant"]:
            raise HTTPException(
                status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
                detail="Tenant booth could not be provisioned for this ticket.",
            )

    return LinkBoothResponse(
        user=UserOut.model_validate(res["user"]),
        tenant=TenantOut.model_validate(res["tenant"]),
        tenant_event=TenantEventOut.model_validate(res["tenant_event"]),
        is_new_brand=res["is_new_brand"],
        participant=EventParticipantOut.model_validate(res["participant"]),
        check_in_stamp=StampOut.model_validate(res["check_in_stamp"]),
        ticket_uid=TicketUidOut.model_validate(res["ticket_uid"]) if res["ticket_uid"] else None,
    )
