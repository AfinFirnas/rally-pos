"""Shared SQL of the Event domain: event lookups and organizer announcements."""

from __future__ import annotations

import uuid
from datetime import datetime
from typing import Any

from fastapi import HTTPException, status
from psycopg import Cursor

EVENT_NOT_FOUND = "Event not found."
SELECTED_EVENT_NOT_FOUND = "Selected event was not found."


def fetch_event(cur: Cursor[dict[str, Any]], event_id: str, *, for_update: bool = False) -> dict[str, Any] | None:
    lock = " FOR UPDATE" if for_update else ""
    cur.execute(f"SELECT * FROM public.events WHERE id = %s{lock}", (event_id,))
    return cur.fetchone()


def event_not_found(detail: str = EVENT_NOT_FOUND) -> HTTPException:
    return HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=detail)


def require_event(
    cur: Cursor[dict[str, Any]],
    event_id: str,
    *,
    for_update: bool = False,
    detail: str = EVENT_NOT_FOUND,
) -> dict[str, Any]:
    event = fetch_event(cur, event_id, for_update=for_update)
    if not event:
        raise event_not_found(detail)
    return event


def event_exists(cur: Cursor[dict[str, Any]], event_id: str) -> bool:
    cur.execute("SELECT id FROM public.events WHERE id = %s", (event_id,))
    return cur.fetchone() is not None


def insert_admin_announcement(
    cur: Cursor[dict[str, Any]],
    *,
    event_id: str,
    sender: dict[str, Any],
    text: str,
    now: datetime,
) -> dict[str, Any]:
    """A pinned organizer announcement in the event's group chat."""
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
        (str(uuid.uuid4()), event_id, sender["id"], sender["username"], text, now),
    )
    return cur.fetchone()


def has_admin_announcement(cur: Cursor[dict[str, Any]], event_id: str) -> bool:
    cur.execute(
        """
        SELECT id FROM public.event_chat_messages
        WHERE event_id = %s AND message_type = 'admin_announcement'
        LIMIT 1
        """,
        (event_id,),
    )
    return cur.fetchone() is not None
