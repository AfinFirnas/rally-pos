"""Who takes part in an event, and how they got in (Phase 19).

    open              any signed-in visitor: their first confirmed purchase or
                      claimed receipt creates the pass (enroll_visitor)
    ticket_required   only visitors who checked in with a ticket

A booth finds a visitor by the event's pass code (EV-XXXXXX) or by the
permanent User QR (RP- and 12 hex digits), which is the same at every event.
"""

from __future__ import annotations

import re
from collections.abc import Iterable
from datetime import datetime
from typing import Any

from fastapi import HTTPException, status
from psycopg import Cursor

from ..identity.roles import BUYER, grant_role
from ..repositories.standings_repository import standings_present
from ..sales.sales_repo import fetch_participant_by_qr, fetch_participant_for_user
from .check_in import ensure_pass_and_checkin_stamp, joined_events_count

Row = dict[str, Any]

OPEN = "open"
TICKET_REQUIRED = "ticket_required"

_USER_QR = re.compile(r"RP-[0-9A-F]{12}")


def is_open_event(event: Row) -> bool:
    """Events are ticket-only until migration 017 adds the setting."""
    return event.get("check_in_mode", TICKET_REQUIRED) == OPEN


def require_tickets(cur: Cursor[Row], event_id: Any) -> None:
    """Make an event ticket-only. Before migration 017 every event is."""
    if standings_present(cur):
        cur.execute("UPDATE public.events SET check_in_mode = %s WHERE id = %s", (TICKET_REQUIRED, event_id))


def is_user_qr(code: str) -> bool:
    return _USER_QR.fullmatch(code) is not None


def ticket_needed(event: Row) -> HTTPException:
    return HTTPException(
        status_code=status.HTTP_403_FORBIDDEN,
        detail=(
            f'This visitor has not checked in to {event["name"]} yet. '
            "The event needs a ticket: ask them to check in first, or sell as Walk-Up."
        ),
    )


def find_user_by_qr(cur: Cursor[Row], code: str) -> Row | None:
    """The account behind a User QR. `code` must be normalized (upper case)."""
    # The column comes with the standings tables (migration 017).
    if not is_user_qr(code) or not standings_present(cur):
        return None
    cur.execute("SELECT * FROM public.users WHERE user_qr_code = %s", (code,))
    return cur.fetchone()


def find_pass(
    cur: Cursor[Row], *, event_id: Any, code: str, for_update: bool = False
) -> tuple[Row | None, Row | None]:
    """(pass, account) for a scanned code: a pass code, a pass id or a User QR.

    The account comes along for a User QR only: without a pass it is a visitor
    who has not joined this event yet.
    """
    if not is_user_qr(code):
        return fetch_participant_by_qr(cur, event_id=event_id, normalized_qr=code, for_update=for_update), None
    user = find_user_by_qr(cur, code)
    if user is None:
        return None, None
    return fetch_participant_for_user(cur, event_id=event_id, user_id=str(user["id"]), for_update=for_update), user


def enroll_visitor(cur: Cursor[Row], *, event_id: Any, user_id: Any, now: datetime) -> Row:
    """The visitor's pass for an open event, row-locked and created if missing.

    Runs inside the sale or claim that earned it, so a sale that fails leaves
    no pass behind.
    """
    participant, _stamp, is_new = ensure_pass_and_checkin_stamp(
        cur, event_id=str(event_id), user_id=str(user_id), now=now
    )
    if is_new:
        grant_role(cur, user_id=str(user_id), role=BUYER)
        cur.execute(
            "UPDATE public.users SET events_count = %s, updated_at = %s WHERE id = %s",
            (joined_events_count(cur, str(user_id)), now, user_id),
        )
    return participant


def verified_attendee_ids(cur: Cursor[Row], participants: Iterable[Row]) -> set[str]:
    """Passes backed by a ticket: a claimed Event Ticket Code, or an external
    ticket its provider confirmed. In open events the others are welcome too."""
    rows = list(participants)
    verified = {str(p["id"]) for p in rows if p.get("external_ticket_code") and p.get("last_verified_at")}
    others = [str(p["id"]) for p in rows if str(p["id"]) not in verified]
    if others:
        cur.execute(
            """
            SELECT ep.id
            FROM public.event_participants ep
            WHERE ep.id = ANY(%s::UUID[])
              AND EXISTS (
                  SELECT 1 FROM public.ticket_uids t
                  WHERE t.event_id = ep.event_id AND t.claimed_by_user_id = ep.user_id
              )
            """,
            (others,),
        )
        verified |= {str(row["id"]) for row in cur.fetchall()}
    return verified


def with_attendee_badge(cur: Cursor[Row], participant: Row) -> Row:
    return {**participant, "is_verified_attendee": bool(verified_attendee_ids(cur, [participant]))}
