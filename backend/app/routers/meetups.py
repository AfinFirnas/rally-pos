from __future__ import annotations

import uuid
from datetime import datetime, timezone
from typing import Any

from fastapi import APIRouter, Depends, HTTPException, Query, status
from psycopg import Connection, errors as pg_errors

from ..database import get_db
from ..identity.dependencies import require_attendee
from ..identity.roles import is_merchant, is_organizer
from ..live_events import commit_and_publish
from ..meetup_timers import (
    MEETUP_DURATION_DEFAULT_MINUTES,
    MEETUP_STATUS_SQL,
    can_close_meetup,
    compute_expires_at,
    meetup_status,
    purge_finished_meetups,
)
from ..schemas import (
    CreateMeetupRequest,
    EventChatMessageOut,
    MeetupDeletedResponse,
    MeetupFeedFilter,
    MeetupMessageEnvelope,
    MeetupsListResponse,
    ToggleMeetupInterestResponse,
)

router = APIRouter(tags=["meetups"])

MEETUP_CLEANUP_INTERVAL_SECONDS = 60.0
_MEETUP_ENDED_DETAIL = "This meetup has ended."

_INSERT_COLUMNS = (
    "id",
    "event_id",
    "sender_user_id",
    "sender_username",
    "sender_role",
    "message_type",
    "announcement_text",
    "target_character",
    "target_location",
    "target_activity",
    "interested_user_ids",
    "is_pinned",
    "created_at",
)


def _deleted_notices(rows: list[dict[str, Any]]) -> list[tuple[str, dict[str, Any]]]:
    return [("meetup.deleted", {"message_id": str(row["id"])}) for row in rows]


def _ensure_event_exists(cur: Any, event_id: str) -> None:
    cur.execute("SELECT id FROM public.events WHERE id = %s", (event_id,))
    if not cur.fetchone():
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Event not found.",
        )


def _clean_optional_text(value: str | None) -> str | None:
    return value.strip() if value else None


def _resolve_sender_role(payload: CreateMeetupRequest, current_user: dict[str, Any]) -> str:
    if payload.message_type == "admin_announcement":
        return "organizer"
    if payload.sender_role == "merchant" and is_merchant(current_user):
        return "merchant"
    if payload.sender_role == "organizer" and is_organizer(current_user):
        return "organizer"
    return "buyer"


def _build_message_values(
    event_id: str,
    payload: CreateMeetupRequest,
    current_user: dict[str, Any],
    now: datetime,
) -> tuple[dict[str, Any], datetime | None]:
    is_announcement = payload.message_type == "admin_announcement"
    expires_at = (
        None
        if is_announcement
        else compute_expires_at(now, payload.duration_minutes or MEETUP_DURATION_DEFAULT_MINUTES)
    )

    values: dict[str, Any] = {
        "id": str(uuid.uuid4()),
        "event_id": event_id,
        "sender_user_id": current_user["id"],
        "sender_username": current_user["username"],
        "sender_role": _resolve_sender_role(payload, current_user),
        "message_type": payload.message_type,
        "announcement_text": _clean_optional_text(payload.announcement_text) if is_announcement else None,
        "target_character": None if is_announcement else _clean_optional_text(payload.target_character),
        "target_location": None if is_announcement else _clean_optional_text(payload.target_location),
        "target_activity": None if is_announcement else _clean_optional_text(payload.target_activity),
        "is_pinned": bool(payload.is_pinned) if is_announcement else False,
        "created_at": now,
    }
    return values, expires_at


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


def _insert_message_with_optional_expiry(
    conn: Connection[dict[str, Any]],
    cur: Any,
    values: dict[str, Any],
    expires_at: datetime | None,
) -> dict[str, Any]:
    if expires_at is None:
        return _insert_message(cur, values)
    try:
        # Savepoint keeps inserts working on databases before migration 004.
        with conn.transaction():
            return _insert_message(cur, {**values, "expires_at": expires_at})
    except pg_errors.UndefinedColumn:
        return _insert_message(cur, values)


def _toggle_interest_ids(existing: list[Any] | None, user_id_str: str) -> tuple[list[str], bool]:
    existing_ids = [str(uid) for uid in (existing or [])]
    if user_id_str in existing_ids:
        return [uid for uid in existing_ids if uid != user_id_str], False
    return existing_ids + [user_id_str], True


@router.get("/api/events/{event_id}/meetups", response_model=MeetupsListResponse)
def list_event_meetups(
    event_id: str,
    feed: MeetupFeedFilter = Query(default="all", alias="status"),
    conn: Connection[dict[str, Any]] = Depends(get_db),
) -> MeetupsListResponse:
    """List live meetups (?status=all|active|ended).

    Phase 14: closed and expired meetups are deleted on read and broadcast via
    meetup.deleted, so returned rows are always active and ended_count is 0.
    """
    with conn.transaction():
        with conn.cursor() as cur:
            _ensure_event_exists(cur, event_id)
            purged = purge_finished_meetups(cur, event_id)
    commit_and_publish(conn, event_id, _deleted_notices(purged))

    with conn.cursor() as cur:
        cur.execute(
            f"""
            SELECT m.*, {MEETUP_STATUS_SQL} AS status
            FROM public.event_chat_messages m
            WHERE m.event_id = %s
            ORDER BY m.is_pinned DESC, m.created_at DESC
            """,
            (event_id,),
        )
        rows = [row for row in cur.fetchall() if row["status"] == "active"]

    if feed == "ended":
        rows = []
    active_count = sum(1 for row in rows if row["message_type"] == "looking_for")

    return MeetupsListResponse(
        event_id=event_id,
        messages=[EventChatMessageOut.model_validate(row) for row in rows],
        active_count=active_count,
        ended_count=0,
    )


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
    values, expires_at = _build_message_values(event_id, payload, current_user, now)

    with conn.transaction():
        with conn.cursor() as cur:
            _ensure_event_exists(cur, event_id)
            purged = purge_finished_meetups(cur, event_id)
            msg = _insert_message_with_optional_expiry(conn, cur, values, expires_at)

    commit_and_publish(
        conn,
        event_id,
        [
            *_deleted_notices(purged),
            ("meetup.created", {"message_id": str(msg["id"]), "message_type": msg["message_type"]}),
        ],
    )
    return MeetupMessageEnvelope(message=EventChatMessageOut.model_validate(msg))


@router.post(
    "/api/events/{event_id}/meetups/{meetup_id}/close",
    response_model=MeetupDeletedResponse,
)
def close_meetup(
    event_id: str,
    meetup_id: str,
    current_user: dict[str, Any] = Depends(require_attendee),
    conn: Connection[dict[str, Any]] = Depends(get_db),
) -> MeetupDeletedResponse:
    """Close and permanently delete a meetup. Only its poster or an organizer may do so."""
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
            cur.execute("DELETE FROM public.event_chat_messages WHERE id = %s", (meetup_id,))

    commit_and_publish(conn, event_id, [("meetup.deleted", {"message_id": str(msg["id"])})])
    return MeetupDeletedResponse(message_id=str(msg["id"]), event_id=str(msg["event_id"]))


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

            finished = meetup_status(msg) != "active"
            if finished:
                cur.execute("DELETE FROM public.event_chat_messages WHERE id = %s", (message_id,))
                updated = None
                interested = False
            else:
                next_ids, interested = _toggle_interest_ids(
                    msg.get("interested_user_ids"),
                    user_id_str,
                )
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

    if finished or updated is None:
        commit_and_publish(conn, msg["event_id"], _deleted_notices([msg]))
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail=_MEETUP_ENDED_DETAIL)

    commit_and_publish(
        conn,
        updated["event_id"],
        [("meetup.updated", {"message_id": str(updated["id"])})],
    )
    return ToggleMeetupInterestResponse(
        message=EventChatMessageOut.model_validate(updated),
        interested=interested,
    )


def purge_expired_meetups_everywhere() -> int:
    """Delete all finished meetups across events and broadcast meetup.deleted via SSE."""
    from ..database import pool

    with pool.connection(timeout=5.0) as conn:
        with conn.transaction():
            with conn.cursor() as cur:
                purged = purge_finished_meetups(cur)

        by_event: dict[str, list[dict[str, Any]]] = {}
        for row in purged:
            by_event.setdefault(str(row["event_id"]), []).append(row)
        for event_id, rows in by_event.items():
            commit_and_publish(None, event_id, _deleted_notices(rows))

    return len(purged)