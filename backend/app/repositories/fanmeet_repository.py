"""Booth facts and seller settings behind the fanmeet page."""

from __future__ import annotations

from collections.abc import Mapping
from typing import Any

from psycopg import Cursor

Row = dict[str, Any]

# Column names save_settings() may write. Never built from user input.
SETTING_COLUMNS = frozenset(
    {"supporter_board_visibility", "fanmeet_goal_target_idr", "fanmeet_goal_label", "supporter_tiers"}
)


def fetch_fanmeet_booth(cur: Cursor[Row], *, event_id: str, booth_id: str) -> Row | None:
    """What the public page may be built from. Named columns only, so a new
    private column on any of these tables can never end up on it."""
    cur.execute(
        """
        SELECT e.id AS event_id, e.name AS event_name, e.status AS event_status,
               te.id AS booth_id, te.booth_number,
               COALESCE(te.stamp_image_url, t.default_stamp_image_url) AS image_url,
               t.id AS brand_id, t.brand_name,
               t.supporter_board_visibility, t.fanmeet_goal_target_idr, t.fanmeet_goal_label, t.supporter_tiers
        FROM public.tenant_events te
        JOIN public.events e ON e.id = te.event_id
        JOIN public.tenants t ON t.id = te.tenant_id
        WHERE te.id = %s AND te.event_id = %s
        """,
        (booth_id, event_id),
    )
    return cur.fetchone()


def save_settings(cur: Cursor[Row], brand_id: Any, changes: Mapping[str, Any]) -> Row:
    """Update the given settings of one brand and return the brand."""
    unknown = changes.keys() - SETTING_COLUMNS
    if unknown:
        raise ValueError(f"Not a fanmeet setting: {', '.join(sorted(unknown))}")
    assignments = ", ".join(f"{column} = %s" for column in changes)
    cur.execute(
        f"UPDATE public.tenants SET {assignments}, updated_at = NOW() WHERE id = %s RETURNING *",
        (*changes.values(), brand_id),
    )
    return cur.fetchone()
