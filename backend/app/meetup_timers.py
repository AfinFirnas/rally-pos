"""Phase 6 live meetup timers: expiry, early close, and active/ended state.

Pure helpers (no database, no request state) shared by the meetups router and
response schemas so the rules can be unit tested directly.

A meetup is ACTIVE while:
    closed_at IS NULL AND (expires_at IS NULL OR expires_at > NOW())

Rows without timers (official announcements, pre-migration-004 posts, or rows
read from a database where migration 004 has not run) are always active.
"""

from __future__ import annotations

from datetime import datetime, timedelta, timezone
from typing import Any, Literal, Mapping

MEETUP_DURATION_MIN_MINUTES = 5
MEETUP_DURATION_MAX_MINUTES = 180
MEETUP_DURATION_DEFAULT_MINUTES = 30

MeetupStatus = Literal["active", "expired", "closed"]

# Mirrors meetup_status() in SQL. Reading via to_jsonb() keeps the query valid
# on databases where migration 004 has not added the timer columns yet.
MEETUP_STATUS_SQL = """
    CASE
        WHEN (to_jsonb(m) ->> 'closed_at') IS NOT NULL THEN 'closed'
        WHEN (to_jsonb(m) ->> 'expires_at') IS NOT NULL
             AND (to_jsonb(m) ->> 'expires_at')::TIMESTAMPTZ <= NOW() THEN 'expired'
        ELSE 'active'
    END
"""

_PURGE_FINISHED_BASE_SQL = """
    DELETE FROM public.event_chat_messages m
    WHERE m.message_type = 'looking_for'
      AND (
          (to_jsonb(m) ->> 'closed_at') IS NOT NULL
          OR (
              (to_jsonb(m) ->> 'expires_at') IS NOT NULL
              AND (to_jsonb(m) ->> 'expires_at')::TIMESTAMPTZ <= NOW()
          )
      )
"""

_PURGE_FINISHED_ALL_SQL = f"{_PURGE_FINISHED_BASE_SQL} RETURNING m.id, m.event_id"
_PURGE_FINISHED_EVENT_SQL = f"{_PURGE_FINISHED_BASE_SQL} AND m.event_id = %s RETURNING m.id, m.event_id"


def compute_expires_at(now: datetime, duration_minutes: int) -> datetime:
    if not MEETUP_DURATION_MIN_MINUTES <= duration_minutes <= MEETUP_DURATION_MAX_MINUTES:
        raise ValueError(
            f"Meetup duration must be {MEETUP_DURATION_MIN_MINUTES}-"
            f"{MEETUP_DURATION_MAX_MINUTES} minutes."
        )
    return now + timedelta(minutes=duration_minutes)


def _as_datetime(value: Any) -> datetime | None:
    if value is None or value == "":
        return None
    if isinstance(value, datetime):
        dt = value
    else:
        dt = datetime.fromisoformat(str(value).replace("Z", "+00:00"))
    return dt if dt.tzinfo else dt.replace(tzinfo=timezone.utc)


def meetup_status(row: Mapping[str, Any], now: datetime | None = None) -> MeetupStatus:
    """'closed' takes precedence over 'expired' so closed cards read Closed."""
    if _as_datetime(row.get("closed_at")) is not None:
        return "closed"
    expires_at = _as_datetime(row.get("expires_at"))
    reference_now = now or datetime.now(timezone.utc)
    if expires_at is not None and expires_at <= reference_now:
        return "expired"
    return "active"


def is_meetup_active(row: Mapping[str, Any], now: datetime | None = None) -> bool:
    return meetup_status(row, now) == "active"


def can_close_meetup(row: Mapping[str, Any], user_id: str, user_is_organizer: bool) -> bool:
    """Only the original poster or an organizer may close a meetup; announcements never close."""
    if row.get("message_type") != "looking_for":
        return False
    return user_is_organizer or str(row.get("sender_user_id")) == str(user_id)


def purge_finished_meetups(cur: Any, event_id: str | None = None) -> list[dict[str, Any]]:
    """Delete closed/expired meetups (one event, or all events when event_id is None).

    Returns deleted rows as {id, event_id} so callers can broadcast meetup.deleted.
    """
    if event_id is None:
        cur.execute(_PURGE_FINISHED_ALL_SQL)
    else:
        cur.execute(_PURGE_FINISHED_EVENT_SQL, (event_id,))
    return list(cur.fetchall())