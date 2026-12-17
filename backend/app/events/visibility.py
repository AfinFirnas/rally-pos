"""What each viewer may see of an event's rows.

Every read endpoint of the Event domain runs its rows through these helpers,
so the privacy rules live in one place: organizers see everything, owners see
their own rows, and everyone else gets a redacted copy.
"""

from __future__ import annotations

from collections.abc import Iterable
from typing import Any

from ..identity.privacy import ANONYMOUS_HANDLE, is_anonymous_on_leaderboard
from ..identity.roles import is_organizer
from .rules import is_demo_ticket_code

Row = dict[str, Any]
Viewer = dict[str, Any] | None

# Phase 12: the verified ticket holder is shown to the pass owner, the
# organizer and (via the POS lookup) the scanning booth only.
PRIVATE_TICKET_HOLDER_FIELDS = (
    "external_ticket_code",
    "holder_name",
    "holder_pairwise_id",
    "ticket_tier",
    "last_verified_at",
)


def _is_self(row_user_id: Any, viewer: Viewer) -> bool:
    return viewer is not None and str(row_user_id) == str(viewer["id"])


def owned_brand_ids(brand_rows: Iterable[Row], viewer: Viewer) -> set[str]:
    if viewer is None:
        return set()
    viewer_id = str(viewer["id"])
    return {str(b["id"]) for b in brand_rows if str(b["owner_user_id"]) == viewer_id}


def sanitize_participant_for_viewer(
    row: Row,
    viewer: Viewer,
    booth_event_ids: frozenset[str] = frozenset(),
) -> Row:
    """Hide private pass fields from everyone but the pass owner and organizers.

    The pass code (qr_code) is the visitor's POS credential: besides its owner
    and organizers, only booths at the same event see it (their POS searches
    and scans it, exactly what GET /participants/lookup allows them).
    """
    copy = dict(row)
    if not (_is_self(row["user_id"], viewer) or is_organizer(viewer)):
        copy["actual_spent_idr"] = 0
        if str(row["event_id"]) not in booth_event_ids:
            copy["qr_code"] = ""
        for key in PRIVATE_TICKET_HOLDER_FIELDS:
            copy[key] = None
    return copy


def sanitize_user_for_viewer(row: Row, viewer: Viewer) -> Row:
    """Other people's rows never carry their email; users who opted out of the
    leaderboard also lose their handle and photo (their participant rows still
    rank, so a real name here would undo the opt-out)."""
    copy = dict(row)
    if not (_is_self(row["id"], viewer) or is_organizer(viewer)):
        copy["lifetime_actual_spent_idr"] = 0
        copy["email"] = ""
        if is_anonymous_on_leaderboard(row):
            copy["username"] = ANONYMOUS_HANDLE
            copy["avatar_url"] = None
    return copy


def sanitize_event_for_viewer(row: Row, viewer: Viewer) -> Row:
    copy = dict(row)
    if not is_organizer(viewer):
        copy["admin_void_pin"] = ""
    return copy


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


def booth_event_ids_for_viewer(
    brand_rows: list[Row], tenant_event_rows: list[Row], viewer: Viewer
) -> frozenset[str]:
    """Events where the viewer runs a booth: their POS needs those pass codes."""
    own = owned_brand_ids(brand_rows, viewer)
    return frozenset(str(te["event_id"]) for te in tenant_event_rows if str(te["tenant_id"]) in own)


def visible_transactions(
    tx_rows: list[Row],
    *,
    viewer: Viewer,
    participant_rows: list[Row],
    brand_rows: list[Row],
    tenant_event_rows: list[Row],
) -> list[Row]:
    """Organizers see every sale; others only their own purchases and their booths' sales."""
    if viewer is None:
        return []
    if is_organizer(viewer):
        return tx_rows
    viewer_id = str(viewer["id"])
    own_participant_ids = {str(p["id"]) for p in participant_rows if str(p["user_id"]) == viewer_id}
    own_brands = owned_brand_ids(brand_rows, viewer)
    own_booth_ids = {str(te["id"]) for te in tenant_event_rows if str(te["tenant_id"]) in own_brands}
    return [
        tx
        for tx in tx_rows
        if str(tx["participant_id"]) in own_participant_ids or str(tx["tenant_event_id"]) in own_booth_ids
    ]


def visible_tickets(ticket_rows: list[Row], viewer: Viewer) -> list[Row]:
    """Non-organizers only see their own claimed tickets or unclaimed demo codes."""
    if is_organizer(viewer):
        return ticket_rows
    viewer_id = str(viewer["id"]) if viewer else None
    return [
        t
        for t in ticket_rows
        if (t["claimed_by_user_id"] is None and is_demo_ticket_code(t["uid_code"]))
        or (viewer_id is not None and str(t["claimed_by_user_id"]) == viewer_id)
    ]
