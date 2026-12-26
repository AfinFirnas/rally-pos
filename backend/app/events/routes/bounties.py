"""Organizer bounties: timed cold-booth boosts and hidden-booth bonuses.

Organizer-owned booths (test / HQ booths) are never bounty targets. Every
change is published to live clients after commit.

Phase 24: while ENABLE_BOUNTIES is off (the default) all of it answers an
organizer 404. The stored bounty columns stay as they are.
"""

from __future__ import annotations

import random
from datetime import datetime, timedelta, timezone
from typing import Any

from fastapi import APIRouter, Depends, HTTPException, status
from psycopg import Connection, Cursor

from ...api_error import ApiError
from ...config import bounties_enabled
from ...database import get_db
from ...identity.dependencies import require_organizer
from ...live_events import commit_and_publish
from ...schemas import (
    ActivateColdBountyRequest,
    ActivateColdBountyResponse,
    EventChatMessageOut,
    RotateHiddenBountyRequest,
    TenantEventEnvelope,
    TenantEventOut,
    TenantEventsListResponse,
    ToggleHiddenBountyRequest,
)
from ...sales.booths_repo import attach_total_buyers, attach_total_buyers_one
from ..repo import event_exists, event_not_found, insert_admin_announcement
from ..rules import organizer_owned_booth_ids

BOOTH_NOT_FOUND = "Booth not found."
BOUNTIES_DISABLED_MESSAGE = "Bounties are switched off."


def require_bounties(_: dict[str, Any] = Depends(require_organizer)) -> None:
    """Who is asking comes first: 401 and 403 stay as they are on every organizer route."""
    if not bounties_enabled():
        raise ApiError(status.HTTP_404_NOT_FOUND, "BOUNTIES_DISABLED", BOUNTIES_DISABLED_MESSAGE)


router = APIRouter(prefix="/api/organizer", tags=["organizer"], dependencies=[Depends(require_bounties)])

Row = dict[str, Any]


def _booth_not_found() -> HTTPException:
    return HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=BOOTH_NOT_FOUND)


def _bounty_updated(booths: list[Row]) -> tuple[str, dict[str, Any]]:
    return ("bounty.updated", {"tenant_event_ids": [str(te["id"]) for te in booths]})


def _cold_bounty_text(cur: Cursor[Row], booths: list[Row], payload: ActivateColdBountyRequest) -> str:
    cur.execute(
        "SELECT id, brand_name FROM public.tenants WHERE id = ANY(%s::UUID[])",
        ([str(te["tenant_id"]) for te in booths],),
    )
    brand_names = {str(r["id"]): r["brand_name"] for r in cur.fetchall()}
    boosted_names = ", ".join(
        f'{te["booth_number"]} {brand_names.get(str(te["tenant_id"]), "Booth")}'
        for te in sorted(booths, key=lambda te: te["booth_number"])
    )
    return (
        f"GOLD COLD-BOOTH BOUNTY LIVE ({payload.duration_minutes}m): "
        f"{boosted_names} {'are' if len(booths) > 1 else 'is'} in the spotlight. Stop by!"
    )


@router.post("/events/{event_id}/cold-bounty", response_model=ActivateColdBountyResponse)
def activate_cold_bounty(
    event_id: str,
    payload: ActivateColdBountyRequest,
    current_user: dict[str, Any] = Depends(require_organizer),
    conn: Connection[dict[str, Any]] = Depends(get_db),
) -> ActivateColdBountyResponse:
    now = datetime.now(timezone.utc)
    expires_at = now + timedelta(minutes=payload.duration_minutes)

    with conn.transaction():
        with conn.cursor() as cur:
            if not event_exists(cur, event_id):
                raise event_not_found()

            excluded = organizer_owned_booth_ids(cur, event_id)
            target_ids = [i for i in payload.tenant_event_ids if str(i) not in excluded]
            cur.execute(
                """
                UPDATE public.tenant_events
                SET is_cold_bounty = TRUE,
                    cold_bounty_expires_at = %s,
                    cold_bounty_multiplier = %s,
                    updated_at = %s
                WHERE event_id = %s AND id = ANY(%s::UUID[])
                RETURNING *
                """,
                (expires_at, payload.multiplier, now, event_id, target_ids),
            )
            updated_booths = attach_total_buyers(cur, cur.fetchall())
            if not updated_booths:
                raise HTTPException(
                    status_code=status.HTTP_404_NOT_FOUND,
                    detail="No matching booths found for cold-booth bounty.",
                )
            announcement = insert_admin_announcement(
                cur,
                event_id=event_id,
                sender=current_user,
                text=_cold_bounty_text(cur, updated_booths, payload),
                now=now,
            )

    commit_and_publish(
        conn,
        event_id,
        [
            _bounty_updated(updated_booths),
            ("meetup.created", {"message_id": str(announcement["id"]), "message_type": "admin_announcement"}),
        ],
    )
    return ActivateColdBountyResponse(
        tenant_events=[TenantEventOut.model_validate(te) for te in updated_booths],
        announcement=EventChatMessageOut.model_validate(announcement) if announcement else None,
    )


@router.delete("/events/{event_id}/cold-bounty/{tenant_event_id}", response_model=TenantEventEnvelope)
def clear_cold_bounty(
    event_id: str,
    tenant_event_id: str,
    _: dict[str, Any] = Depends(require_organizer),
    conn: Connection[dict[str, Any]] = Depends(get_db),
) -> TenantEventEnvelope:
    with conn.transaction():
        with conn.cursor() as cur:
            cur.execute(
                """
                UPDATE public.tenant_events
                SET is_cold_bounty = FALSE,
                    cold_bounty_expires_at = NULL,
                    updated_at = %s
                WHERE id = %s AND event_id = %s
                RETURNING *
                """,
                (datetime.now(timezone.utc), tenant_event_id, event_id),
            )
            updated = cur.fetchone()
            if not updated:
                raise _booth_not_found()
            updated = attach_total_buyers_one(cur, updated)

    commit_and_publish(conn, event_id, [_bounty_updated([updated])])
    return TenantEventEnvelope(tenant_event=TenantEventOut.model_validate(updated))


@router.patch("/booths/{tenant_event_id}/hidden-bounty", response_model=TenantEventEnvelope)
def toggle_hidden_bounty(
    tenant_event_id: str,
    payload: ToggleHiddenBountyRequest,
    _: dict[str, Any] = Depends(require_organizer),
    conn: Connection[dict[str, Any]] = Depends(get_db),
) -> TenantEventEnvelope:
    with conn.transaction():
        with conn.cursor() as cur:
            if payload.is_hidden_bounty:
                cur.execute("SELECT event_id FROM public.tenant_events WHERE id = %s", (tenant_event_id,))
                row = cur.fetchone()
                if row and tenant_event_id in organizer_owned_booth_ids(cur, row["event_id"]):
                    raise HTTPException(
                        status_code=status.HTTP_400_BAD_REQUEST,
                        detail="Organizer booths cannot hold a hidden bounty.",
                    )
            cur.execute(
                """
                UPDATE public.tenant_events
                SET is_hidden_bounty = %s,
                    updated_at = %s
                WHERE id = %s
                RETURNING *
                """,
                (payload.is_hidden_bounty, datetime.now(timezone.utc), tenant_event_id),
            )
            updated = cur.fetchone()
            if not updated:
                raise _booth_not_found()
            updated = attach_total_buyers_one(cur, updated)

    commit_and_publish(conn, updated["event_id"], [_bounty_updated([updated])])
    return TenantEventEnvelope(tenant_event=TenantEventOut.model_validate(updated))


def _hidden_bounty_count(booth_count: int, requested: int | None) -> int:
    """About half the booths (3 to 5) unless the organizer picks a number."""
    default_count = max(3, min(5, (booth_count + 1) // 2))
    return min(booth_count, requested or default_count)


@router.post("/events/{event_id}/hidden-bounty/rotate", response_model=TenantEventsListResponse)
def rotate_hidden_bounties(
    event_id: str,
    payload: RotateHiddenBountyRequest,
    _: dict[str, Any] = Depends(require_organizer),
    conn: Connection[dict[str, Any]] = Depends(get_db),
) -> TenantEventsListResponse:
    now = datetime.now(timezone.utc)
    with conn.transaction():
        with conn.cursor() as cur:
            excluded = organizer_owned_booth_ids(cur, event_id)
            cur.execute("SELECT id FROM public.tenant_events WHERE event_id = %s", (event_id,))
            booth_ids = [str(row["id"]) for row in cur.fetchall() if str(row["id"]) not in excluded]
            if not booth_ids:
                return TenantEventsListResponse(tenant_events=[])

            chosen_ids = random.sample(booth_ids, _hidden_bounty_count(len(booth_ids), payload.count))
            cur.execute(
                """
                UPDATE public.tenant_events
                SET is_hidden_bounty = (id = ANY(%s::UUID[])),
                    updated_at = %s
                WHERE event_id = %s
                RETURNING *
                """,
                (chosen_ids, now, event_id),
            )
            updated = attach_total_buyers(cur, cur.fetchall())

    commit_and_publish(conn, event_id, [_bounty_updated(updated)])
    return TenantEventsListResponse(tenant_events=[TenantEventOut.model_validate(te) for te in updated])
