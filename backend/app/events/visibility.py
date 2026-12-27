"""What each viewer may see of an event's rows.

Every read endpoint of the Event domain runs its rows through these helpers,
so the privacy rules live in one place:

    organizer          everything
    booth helper       (Cashier Mode) one booth and its latest orders, no totals;
                       see _cashier_bootstrap in routes/directory.py
    seller             their own brand, menu, booths and sales; of the visitors
                       at their events only what the leaderboard shows
    checked-in visitor their own rows; of the others what the leaderboard shows
    signed in          events, booths and brands without any sales figures
    signed out         the basics of active events
"""

from __future__ import annotations

from collections.abc import Iterable
from typing import Any

from psycopg import Cursor

from ..config import settings
from ..identity.cashier import cashier_scope
from ..identity.privacy import ANONYMOUS_HANDLE, event_person_id, is_anonymous_on_leaderboard, opaque_id
from ..identity.roles import BUYER, is_organizer
from .banner import banner_url
from .rules import is_demo_ticket_code
from .void_pin_storage import void_pin_for_organizer

Row = dict[str, Any]
Viewer = dict[str, Any] | None

# Phase 12: the verified ticket holder is shown to the pass owner, the
# organizer and (via a POS pass scan) the scanning booth only.
PRIVATE_TICKET_HOLDER_FIELDS = (
    "external_ticket_code",
    "holder_name",
    "holder_pairwise_id",
    "ticket_tier",
    "last_verified_at",
    "is_verified_attendee",
)


def _is_self(row_user_id: Any, viewer: Viewer) -> bool:
    return viewer is not None and str(row_user_id) == str(viewer["id"])


def owned_brand_ids(brand_rows: Iterable[Row], viewer: Viewer) -> set[str]:
    if viewer is None:
        return set()
    viewer_id = str(viewer["id"])
    return {str(b["id"]) for b in brand_rows if str(b["owner_user_id"]) == viewer_id}


def owned_booth_rows(brand_rows: Iterable[Row], tenant_event_rows: Iterable[Row], viewer: Viewer) -> list[Row]:
    own = owned_brand_ids(brand_rows, viewer)
    return [te for te in tenant_event_rows if str(te["tenant_id"]) in own]


def joined_event_ids(participant_rows: Iterable[Row], own_booths: Iterable[Row], viewer: Viewer) -> set[str]:
    """Events the viewer takes part in: checked in, or running a booth."""
    return {str(p["event_id"]) for p in participant_rows if _is_self(p["user_id"], viewer)} | {
        str(te["event_id"]) for te in own_booths
    }


def has_joined_event(cur: Cursor[Row], event_id: Any, viewer: Viewer) -> bool:
    """The same rule for endpoints that look at a single event. Organizers always count."""
    if viewer is None:
        return False
    if is_organizer(viewer):
        return True
    cur.execute(
        """
        SELECT EXISTS (
            SELECT 1 FROM public.event_participants WHERE event_id = %(event_id)s AND user_id = %(user_id)s
        ) OR EXISTS (
            SELECT 1
            FROM public.tenant_events te
            JOIN public.tenants t ON t.id = te.tenant_id
            WHERE te.event_id = %(event_id)s AND t.owner_user_id = %(user_id)s
        ) AS joined
        """,
        {"event_id": event_id, "user_id": viewer["id"]},
    )
    row = cur.fetchone()
    return bool(row and row["joined"])


def anonymous_user_ids(user_rows: Iterable[Row]) -> set[str]:
    return {str(u["id"]) for u in user_rows if is_anonymous_on_leaderboard(u)}


def sanitize_participant_for_viewer(
    row: Row,
    viewer: Viewer,
    *,
    anonymous: bool = False,
    scanned: bool = False,
) -> Row:
    """Hide private pass fields from everyone but the pass owner and organizers.

    The pass code (qr_code) is the visitor's POS credential. A booth gets it,
    with the verified ticket holder, only from the pass itself: `scanned` means
    the caller just presented that code (GET /participants/lookup).
    """
    copy = dict(row)
    # A booth helper holds the seller's device, but the seller's pass is not theirs.
    own_pass = _is_self(row["user_id"], viewer) and cashier_scope(viewer) is None
    if own_pass or is_organizer(viewer):
        return copy
    copy["actual_spent_idr"] = 0
    copy["leaderboard_idr"] = 0
    if anonymous:
        copy["user_id"] = event_person_id(row["event_id"], row["user_id"])
    if not scanned:
        copy["qr_code"] = ""
        for key in PRIVATE_TICKET_HOLDER_FIELDS:
            copy[key] = None
    return copy


def participant_for_booth(cur: Cursor[Row], row: Row | None, viewer: Viewer, *, scanned: bool = False) -> Row | None:
    """A visitor's pass as the POS of a booth may see it: after a scan, a sale, a void or a claim."""
    if row is None:
        return None
    anonymous = str(row["user_id"]) in fetch_anonymous_ids(cur, [row["user_id"]])
    return sanitize_participant_for_viewer(row, viewer, anonymous=anonymous, scanned=scanned)


def sanitize_user_for_viewer(row: Row, viewer: Viewer) -> Row:
    """Other people's rows are a handle and a photo. Users who opted out of the
    leaderboard lose those too (their participant rows still rank, so a real
    name here would undo the opt-out). The User QR is for its owner only."""
    if _is_self(row["id"], viewer):
        return dict(row)
    if is_organizer(viewer):
        return {**row, "user_qr_code": ""}
    anonymous = is_anonymous_on_leaderboard(row)
    return {
        "id": row["id"],
        "email": "",
        "username": ANONYMOUS_HANDLE if anonymous else row["username"],
        "avatar_url": None if anonymous else row.get("avatar_url"),
        "anonymous_leaderboard": anonymous,
        "roles": [BUYER],
        "active_view_mode": "buyer",
        "has_password": True,
        "kyuucon_linked": False,
        "created_at": row.get("created_at"),
        "updated_at": row.get("created_at"),
    }


def users_for_viewer(user_rows: Iterable[Row], seen_in: dict[str, set[str]], viewer: Viewer) -> list[Row]:
    """The people behind the rows the viewer gets.

    `seen_in` maps a user id to the events they were seen in: an anonymous
    person is one "Anonymous" per event, under the id used in that event.
    """
    result: list[Row] = []
    for user in user_rows:
        shown = sanitize_user_for_viewer(user, viewer)
        real_id = str(user["id"])
        if is_organizer(viewer) or _is_self(real_id, viewer) or not is_anonymous_on_leaderboard(user):
            result.append(shown)
            continue
        result.extend({**shown, "id": event_person_id(e, real_id)} for e in sorted(seen_in.get(real_id, ())))
    return result


def sanitize_event_for_viewer(row: Row, viewer: Viewer) -> Row:
    copy = {**row, "banner_url": banner_url(row)}
    if is_organizer(viewer):
        copy["admin_void_pin"] = void_pin_for_organizer(row["admin_void_pin"])
    else:
        copy["admin_void_pin"] = ""
        copy["created_by"] = None
    return copy


def sanitize_brand_for_viewer(row: Row, viewer: Viewer) -> Row:
    """Other people see a brand's shop window, not whose account runs it or its QRIS."""
    copy = dict(row)
    if not (_is_self(row["owner_user_id"], viewer) or is_organizer(viewer)):
        copy["owner_user_id"] = opaque_id("brand-owner", row["owner_user_id"])
        copy["qris_payload"] = None
    return copy


def sanitize_booth_for_viewer(row: Row, viewer: Viewer, own_booth_ids: Iterable[str]) -> Row:
    """Sales figures and Hidden Bounties are for the booth and organizers.
    Gold Boosts stay: they are announced to visitors."""
    copy = dict(row)
    if not is_organizer(viewer) and str(row["id"]) not in own_booth_ids:
        copy.update(
            event_sales_idr=0,
            unique_stamps_count=0,
            total_buyers=0,
            is_hidden_bounty=False,
            hidden_bounty_bonus_idr=0,
        )
    return copy


def sanitize_meetup_for_viewer(row: Row, viewer: Viewer, anonymous_ids: Iterable[str]) -> Row:
    """An anonymous poster stays anonymous here too, and who is interested in a
    post is only a count (plus the viewer's own entry)."""
    copy = dict(row)
    if is_organizer(viewer):
        return copy
    event_id, sender_id = row["event_id"], str(row["sender_user_id"])
    if row["message_type"] == "looking_for" and sender_id in anonymous_ids and not _is_self(sender_id, viewer):
        copy["sender_user_id"] = event_person_id(event_id, sender_id)
        copy["sender_username"] = ANONYMOUS_HANDLE
    copy["interested_user_ids"] = [
        str(uid) if _is_self(uid, viewer) else event_person_id(event_id, uid)
        for uid in row.get("interested_user_ids") or []
    ]
    return copy


def fetch_anonymous_ids(cur: Cursor[Row], user_ids: Iterable[Any]) -> set[str]:
    """Which of these users chose to be anonymous.

    Read via to_jsonb(u): databases without migration 003 have no such column.
    """
    ids = sorted({str(uid) for uid in user_ids})
    if not ids:
        return set()
    cur.execute(
        """
        SELECT u.id, COALESCE((to_jsonb(u) ->> 'anonymous_leaderboard')::BOOLEAN, FALSE) AS anonymous_leaderboard
        FROM public.users u
        WHERE u.id = ANY(%s::UUID[])
        """,
        (ids,),
    )
    return anonymous_user_ids(cur.fetchall())


def menu_items_for_viewer(item_rows: list[Row], brand_rows: list[Row], viewer: Viewer) -> list[Row]:
    """Phase 13 buyer privacy: a brand's menu (names, prices, stock_qty) is seller-private.

    Visitors see booths, never what a booth sells: they visit in person. Only
    the brand's owner gets its menu (Booth Setup + POS), and organizers get
    every menu because they may run any booth's POS terminal.
    """
    if viewer is None:
        return []
    if is_organizer(viewer):
        return item_rows
    own = owned_brand_ids(brand_rows, viewer)
    return [i for i in item_rows if str(i["tenant_id"]) in own]


def visible_transactions(
    tx_rows: list[Row],
    *,
    viewer: Viewer,
    participant_rows: list[Row],
    own_booth_ids: set[str],
) -> list[Row]:
    """Organizers see every sale; others only their own purchases and their booths' sales."""
    if viewer is None:
        return []
    if is_organizer(viewer):
        return tx_rows
    viewer_id = str(viewer["id"])
    own_participant_ids = {str(p["id"]) for p in participant_rows if str(p["user_id"]) == viewer_id}
    return [
        tx
        for tx in tx_rows
        if str(tx["participant_id"]) in own_participant_ids or str(tx["tenant_event_id"]) in own_booth_ids
    ]


def visible_tickets(ticket_rows: list[Row], viewer: Viewer) -> list[Row]:
    """Non-organizers only see their own claimed tickets and, where demo sign-in
    is on (never in production), the unclaimed demo codes."""
    if is_organizer(viewer):
        return ticket_rows
    viewer_id = str(viewer["id"]) if viewer else None
    demo_codes = settings.demo_login_enabled and viewer is not None
    return [
        t
        for t in ticket_rows
        if (demo_codes and t["claimed_by_user_id"] is None and is_demo_ticket_code(t["uid_code"]))
        or (viewer_id is not None and str(t["claimed_by_user_id"]) == viewer_id)
    ]
