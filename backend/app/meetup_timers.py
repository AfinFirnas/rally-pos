"""Phase 6 live meetup timers: expiry, early close and active/ended state.

Pure helpers (no database, no request state) shared by the meetups router and
the response schemas, so the rules can be unit tested directly.

A meetup is ACTIVE while

    closed_at IS NULL AND (expires_at IS NULL OR expires_at > NOW())

Rows without timers (official announcements, posts created before migration
004, or rows read from a database where 004 has not run) are always active.
"""

from __future__ import annotations

from datetime import datetime, timedelta, timezone
from typing import Any, Literal, Mapping

MEETUP_DURATION_MIN_MINUTES = 5
MEETUP_DURATION_MAX_MINUTES = 180
MEETUP_DURATION_DEFAULT_MINUTES = 30

MeetupStatus = Literal["active", "expired", "closed"]

# The same rule as meetup_status(), for SQL. to_jsonb() keeps it valid on
# databases where migration 004 has not added the columns yet (keys missing ->
# NULL -> active).
MEETUP_STATUS_SQL = """
    CASE
        WHEN (to_jsonb(m) ->> 'closed_at') IS NOT NULL THEN 'closed'
        WHEN (to_jsonb(m) ->> 'expires_at') IS NOT NULL
             AND (to_jsonb(m) ->> 'expires_at')::TIMESTAMPTZ <= NOW() THEN 'expired'
        ELSE 'active'
    END
"""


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
    """'closed' wins over 'expired' so a closed card says Closed, not Ended."""
    if _as_datetime(row.get("closed_at")) is not None:
        return "closed"
    expires_at = _as_datetime(row.get("expires_at"))
    if expires_at is not None and expires_at <= (now or datetime.now(timezone.utc)):
        return "expired"
    return "active"


def is_meetup_active(row: Mapping[str, Any], now: datetime | None = None) -> bool:
    return meetup_status(row, now) == "active"


def can_close_meetup(row: Mapping[str, Any], user_id: str, user_is_organizer: bool) -> bool:
    """The original poster or an organizer may close a meetup; announcements never close."""
    if row.get("message_type") != "looking_for":
        return False
    return user_is_organizer or str(row.get("sender_user_id")) == str(user_id)


# Phase 14: closed and expired meetups are DELETED instead of kept as "ended".
# to_jsonb() keeps this valid before migration 004 (no timer columns -> nothing
# matches). Announcements never carry a timer, so they are never purged.
_PURGE_FINISHED_SQL = """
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


def purge_finished_meetups(cur: Any, event_id: str | None = None) -> list[dict[str, Any]]:
    """Delete finished meetups (one event, or every event when None).

    Returns the deleted rows' {id, event_id} so the caller can broadcast
    meetup.deleted after committing.
    """
    if event_id is None:
        cur.execute(_PURGE_FINISHED_SQL + " RETURNING m.id, m.event_id")
    else:
        cur.execute(_PURGE_FINISHED_SQL + " AND m.event_id = %s RETURNING m.id, m.event_id", (event_id,))
    return list(cur.fetchall())
