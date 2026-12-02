from __future__ import annotations

import uuid
from datetime import datetime, timezone
from typing import Any

from fastapi import APIRouter, Depends, HTTPException, Query, status
from psycopg import Connection, errors as pg_errors

from ..database import get_db
from ..live_events import commit_and_publish
from ..media import MIGRATION_004_MISSING
from ..meetup_timers import (
    MEETUP_DURATION_DEFAULT_MINUTES,
    MEETUP_STATUS_SQL,
    can_close_meetup,
    compute_expires_at,
    meetup_status,
)
from ..roles import is_merchant, is_organizer
from ..schemas import (
    CreateMeetupRequest,
    EventChatMessageOut,
    MeetupFeedFilter,
    MeetupMessageEnvelope,
    MeetupsListResponse,
    ToggleMeetupInterestResponse,
)
from ..security import require_attendee

router = APIRouter(tags=["meetups"])

_MEETUP_ENDED = "This meetup has ended."


@router.get("/api/events/{event_id}/meetups", response_model=MeetupsListResponse)
def list_event_meetups(
    event_id: str,
    feed: MeetupFeedFilter = Query(default="all", alias="status"),
    conn: Connection[dict[str, Any]] = Depends(get_db),
) -> MeetupsListResponse:
    """?status=all (default) | active | ended.

    Announcements never expire, so they are part of the active feed. Status is
    computed by the database clock (MEETUP_STATUS_SQL) and works before
    migration 004 (every row is then active).
    """
    with conn.cursor() as cur:
        cur.execute("SELECT id FROM public.events WHERE id = %s", (event_id,))
        if not cur.fetchone():
            raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Event not found.")

        cur.execute(
            f"""
            SELECT m.*, {MEETUP_STATUS_SQL} AS status
            FROM public.event_chat_messages m
            WHERE m.event_id = %s
            ORDER BY m.is_pinned DESC, m.created_at DESC
            """,
            (event_id,),
        )
        rows = cur.fetchall()

    meetup_rows = [r for r in rows if r["message_type"] == "looking_for"]
    active_count = sum(1 for r in meetup_rows if r["status"] == "active")

    if feed == "active":
        rows = [r for r in rows if r["status"] == "active"]
    elif feed == "ended":
        rows = [r for r in rows if r["status"] != "active"]

    return MeetupsListResponse(
        event_id=event_id,
        messages=[EventChatMessageOut.model_validate(r) for r in rows],
        active_count=active_count,
        ended_count=len(meetup_rows) - active_count,
    )


_INSERT_COLUMNS = (
    "id", "event_id", "sender_user_id", "sender_username", "sender_role",
    "message_type", "announcement_text", "target_character",
    "target_location", "target_activity", "interested_user_ids",
    "is_pinned", "created_at",
)


def _insert_message(cur: Any, values: dict[str, Any]) -> dict[str, Any]:
    columns = [c for c in _INSERT_COLUMNS if c in values or c == "interested_user_ids"]
    columns += [c for c in values if c not in _INSERT_COLUMNS]
    placeholders = ["'{}'::UUID[]" if c == "interested_user_ids" else "%s" for c in columns]
    cur.execute(
        f"""
        INSERT INTO public.event_chat_messages ({", ".join(columns)})
        VALUES ({", ".join(placeholders)})
        RETURNING *
        """,
        tuple(values[c] for c in columns if c != "interested_user_ids"),
    )
    return cur.fetchone()


@router.post(
    "/api/events/{event_id}/meetups",
    response_model=MeetupMessageEnvelope,
    status_code=status.HTTP_201_CREATED,
)
def create_meetup_message(
    event_id: str,
    payload: CreateMeetupRequest,
    current_user: dict[str, Any] = Depends(require_attendee),
    conn: Connection[dict[str, Any]] = Depends(get_db),
) -> MeetupMessageEnvelope:
    if payload.message_type == "admin_announcement" and not is_organizer(current_user):
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Only organizers can post official announcements.",
        )

    now = datetime.now(timezone.utc)
    expires_at: datetime | None = None
    if payload.message_type == "admin_announcement":
        sender_role = "organizer"
        announcement_text = payload.announcement_text.strip() if payload.announcement_text else None
        target_character = None
        target_location = None
        target_activity = None
        is_pinned = bool(payload.is_pinned)
    else:
        if payload.sender_role == "merchant" and is_merchant(current_user):
            sender_role = "merchant"
        elif payload.sender_role == "organizer" and is_organizer(current_user):
            sender_role = "organizer"
        else:
            sender_role = "buyer"
        announcement_text = None
        target_character = payload.target_character.strip() if payload.target_character else None
        target_location = payload.target_location.strip() if payload.target_location else None
        target_activity = payload.target_activity.strip() if payload.target_activity else None
        is_pinned = False
        # Live timer: official announcements never get one.
        expires_at = compute_expires_at(
            now, payload.duration_minutes or MEETUP_DURATION_DEFAULT_MINUTES
        )

    values: dict[str, Any] = {
        "id": str(uuid.uuid4()),
        "event_id": event_id,
        "sender_user_id": current_user["id"],
        "sender_username": current_user["username"],
        "sender_role": sender_role,
        "message_type": payload.message_type,
        "announcement_text": announcement_text,
        "target_character": target_character,
        "target_location": target_location,
        "target_activity": target_activity,
        "is_pinned": is_pinned,
        "created_at": now,
    }

    with conn.transaction():
        with conn.cursor() as cur:
            cur.execute("SELECT id FROM public.events WHERE id = %s", (event_id,))
            if not cur.fetchone():
                raise HTTPException(
                    status_code=status.HTTP_404_NOT_FOUND,
                    detail="Event not found.",
                )

            if expires_at is None:
                msg = _insert_message(cur, values)
            else:
                try:
                    # Savepoint: before migration 004 the post is still created,
                    # just without a timer.
                    with conn.transaction():
                        msg = _insert_message(cur, {**values, "expires_at": expires_at})
                except pg_errors.UndefinedColumn:
                    msg = _insert_message(cur, values)

    commit_and_publish(
        conn,
        event_id,
        [("meetup.created", {"message_id": str(msg["id"]), "message_type": msg["message_type"]})],
    )
    return MeetupMessageEnvelope(message=EventChatMessageOut.model_validate(msg))


@router.post(
    "/api/events/{event_id}/meetups/{meetup_id}/close",
    response_model=MeetupMessageEnvelope,
)
def close_meetup(
    event_id: str,
    meetup_id: str,
    current_user: dict[str, Any] = Depends(require_attendee),
    conn: Connection[dict[str, Any]] = Depends(get_db),
) -> MeetupMessageEnvelope:
    """End a meetup early. Only its poster or an organizer may; announcements never close.

    Closing twice is a no-op that returns the already-closed post.
    """
    try:
        with conn.transaction():
            with conn.cursor() as cur:
                cur.execute(
                    """
                    SELECT * FROM public.event_chat_messages
                    WHERE id = %s AND event_id = %s
                    FOR UPDATE
                    """,
                    (meetup_id, event_id),
                )
                msg = cur.fetchone()
                if not msg:
                    raise HTTPException(
                        status_code=status.HTTP_404_NOT_FOUND,
                        detail="Meetup post not found.",
                    )
                if msg["message_type"] != "looking_for":
                    raise HTTPException(
                        status_code=status.HTTP_403_FORBIDDEN,
                        detail="Official announcements cannot be closed.",
                    )
                if not can_close_meetup(msg, str(current_user["id"]), is_organizer(current_user)):
                    raise HTTPException(
                        status_code=status.HTTP_403_FORBIDDEN,
                        detail="Only the poster or an organizer can close this meetup.",
                    )

                if msg.get("closed_at") is None:
                    cur.execute(
                        """
                        UPDATE public.event_chat_messages
                        SET closed_at = NOW()
                        WHERE id = %s
                        RETURNING *
                        """,
                        (meetup_id,),
                    )
                    msg = cur.fetchone()
    except pg_errors.UndefinedColumn as exc:
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE, detail=MIGRATION_004_MISSING
        ) from exc

    commit_and_publish(conn, event_id, [("meetup.closed", {"message_id": str(msg["id"])})])
    return MeetupMessageEnvelope(message=EventChatMessageOut.model_validate(msg))


@router.post("/api/meetups/{message_id}/interest", response_model=ToggleMeetupInterestResponse)
def toggle_meetup_interest(
    message_id: str,
    current_user: dict[str, Any] = Depends(require_attendee),
    conn: Connection[dict[str, Any]] = Depends(get_db),
) -> ToggleMeetupInterestResponse:
    user_id_str = str(current_user["id"])

    with conn.transaction():
        with conn.cursor() as cur:
            cur.execute(
                "SELECT * FROM public.event_chat_messages WHERE id = %s FOR UPDATE",
                (message_id,),
            )
            msg = cur.fetchone()
            if not msg:
                raise HTTPException(
                    status_code=status.HTTP_404_NOT_FOUND,
                    detail="Meetup post not found.",
                )
            if meetup_status(msg) != "active":
                raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail=_MEETUP_ENDED)

            existing_ids = [str(uid) for uid in (msg.get("interested_user_ids") or [])]
            if user_id_str in existing_ids:
                next_ids = [uid for uid in existing_ids if uid != user_id_str]
                interested = False
            else:
                next_ids = existing_ids + [user_id_str]
                interested = True

            cur.execute(
                """
                UPDATE public.event_chat_messages
                SET interested_user_ids = %s::UUID[]
                WHERE id = %s
                RETURNING *
                """,
                (next_ids, message_id),
            )
            updated = cur.fetchone()

    commit_and_publish(conn, updated["event_id"], [("meetup.updated", {"message_id": str(updated["id"])})])
    return ToggleMeetupInterestResponse(
        message=EventChatMessageOut.model_validate(updated),
        interested=interested,
    )
