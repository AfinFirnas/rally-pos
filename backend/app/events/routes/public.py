"""Phase 16: anonymous, read-only event list for the public landing page.

GET /api/events/public returns only what a poster would show: name, blurb,
schedule, venue, booth count, banner and the ticketing provider's public label. It
selects explicit columns (never ``SELECT *``) so Void PINs, menus, stock,
ticket codes, sales and participants cannot leak even if the events table
grows new private columns. Drafts and archived events are never listed.
"""

from __future__ import annotations

from datetime import date
from typing import Any

from fastapi import APIRouter, Depends, Response
from psycopg import Connection

from ...database import get_db
from ...schemas import PublicEventOut, PublicEventsResponse
from ..banner import banner_url
from ..ticketing_config import PROVIDER_LABELS, ticketing_badges

router = APIRouter(prefix="/api/events", tags=["events"])

Row = dict[str, Any]

# Only published events are public; drafts are an organizer's unpublished work.
PUBLIC_EVENT_STATUSES = ("active",)
PUBLIC_EVENTS_LIMIT = 24
# Providers whose label is worth showing to the public (mock is internal QA).
PUBLIC_PROVIDER_LABELS = {k: v for k, v in PROVIDER_LABELS.items() if k != "mock"}

# The banner via to_jsonb(e): databases without migration 022 have no such column.
PUBLIC_EVENTS_SQL = """
    SELECT e.id, e.name, e.description, e.status,
           e.start_date, e.end_date, e.event_time, e.venue_location,
           to_jsonb(e) ->> 'banner_storage_key' AS banner_storage_key,
           (SELECT COUNT(*)::INT FROM public.tenant_events te WHERE te.event_id = e.id) AS booth_count
    FROM public.events e
    WHERE e.status = ANY(%s)
    ORDER BY e.start_date ASC NULLS LAST, e.created_at DESC
    LIMIT %s
"""


def fetch_public_event_rows(conn: Connection[Row]) -> list[Row]:
    with conn.cursor() as cur:
        cur.execute(PUBLIC_EVENTS_SQL, (list(PUBLIC_EVENT_STATUSES), PUBLIC_EVENTS_LIMIT))
        return cur.fetchall()


def ticketing_label(badge: tuple[str, bool] | None) -> str | None:
    """'KYUUCON 2026 Ticket Supported' for an enabled, public provider; else None."""
    if not badge:
        return None
    provider, enabled = badge
    name = PUBLIC_PROVIDER_LABELS.get(provider)
    return f"{name} Ticket Supported" if enabled and name else None


def _iso(value: Any) -> str | None:
    if value is None:
        return None
    return value.isoformat() if isinstance(value, date) else str(value)


def to_public_event(row: Row, badges: dict[str, tuple[str, bool]]) -> PublicEventOut:
    event_id = str(row["id"])
    return PublicEventOut(
        id=event_id,
        name=str(row["name"]),
        description=str(row.get("description") or ""),
        date=_iso(row.get("start_date")),
        end_date=_iso(row.get("end_date")),
        time=row.get("event_time") or None,
        location=row.get("venue_location") or None,
        status=row["status"],
        booth_count=int(row.get("booth_count") or 0),
        ticketing_label=ticketing_label(badges.get(event_id)),
        banner_url=banner_url(row),
    )


def build_public_events(rows: list[Row], badges: dict[str, tuple[str, bool]]) -> list[PublicEventOut]:
    # Defence in depth: the SQL already filters, but never let a non-public row through.
    return [to_public_event(r, badges) for r in rows if r.get("status") in PUBLIC_EVENT_STATUSES]


@router.get("/public", response_model=PublicEventsResponse)
def list_public_events(
    response: Response,
    conn: Connection[Row] = Depends(get_db),
) -> PublicEventsResponse:
    rows = fetch_public_event_rows(conn)
    events = build_public_events(rows, ticketing_badges(conn))
    # Same for every visitor: let browsers / CDNs cache it briefly.
    response.headers["Cache-Control"] = "public, max-age=60"
    return PublicEventsResponse(events=events)
