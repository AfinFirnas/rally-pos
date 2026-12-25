"""SQL shared by checkout, void, claim and revoke.

Every helper runs on the caller's cursor inside the caller's transaction, so
the lock order of each flow stays exactly where the flow puts it.
"""

from __future__ import annotations

import uuid
from datetime import datetime
from typing import Any

from psycopg import Cursor

Row = dict[str, Any]


# ----------------------------------------------------------------------------
# Reads
# ----------------------------------------------------------------------------
def fetch_participant(cur: Cursor[Row], participant_id: Any, *, for_update: bool = False) -> Row | None:
    cur.execute(
        f"SELECT * FROM public.event_participants WHERE id = %s{' FOR UPDATE' if for_update else ''}",
        (participant_id,),
    )
    return cur.fetchone()


def fetch_participant_by_qr(
    cur: Cursor[Row], *, event_id: Any, normalized_qr: str, for_update: bool = False
) -> Row | None:
    cur.execute(
        f"""
        SELECT * FROM public.event_participants
        WHERE event_id = %s AND (UPPER(qr_code) = %s OR id::text = LOWER(%s))
        {"FOR UPDATE" if for_update else ""}
        """,
        (event_id, normalized_qr, normalized_qr),
    )
    return cur.fetchone()


def fetch_participant_for_user(
    cur: Cursor[Row], *, event_id: Any, user_id: str, for_update: bool = False
) -> Row | None:
    cur.execute(
        f"""
        SELECT * FROM public.event_participants
        WHERE event_id = %s AND user_id = %s
        {"FOR UPDATE" if for_update else ""}
        """,
        (event_id, user_id),
    )
    return cur.fetchone()


def lock_transaction(cur: Cursor[Row], transaction_id: Any) -> Row | None:
    cur.execute("SELECT * FROM public.transactions WHERE id = %s FOR UPDATE", (transaction_id,))
    return cur.fetchone()


def participant_transactions(
    cur: Cursor[Row], *, event_id: Any, participant_id: Any, limit: int | None = None
) -> list[Row]:
    """A visitor's sales at an event: the newest `limit`, or all of them."""
    if limit is None:
        cur.execute(
            """
            SELECT * FROM public.transactions
            WHERE event_id = %s AND participant_id = %s
            """,
            (event_id, participant_id),
        )
    else:
        cur.execute(
            """
            SELECT * FROM public.transactions
            WHERE event_id = %s AND participant_id = %s
            ORDER BY created_at DESC
            LIMIT %s
            """,
            (event_id, participant_id, limit),
        )
    return cur.fetchall()


def with_event_total(cur: Cursor[Row], participant: Row) -> Row:
    """The visitor pass with what the leaderboard ranks it by, straight from the
    ledger: EventParticipantOut.total_spend_idr and stamps_count."""
    cur.execute(
        """
        SELECT
            (SELECT COALESCE(SUM(tx.actual_amount_idr), 0)
             FROM public.transactions tx
             WHERE tx.event_id = %(event_id)s AND tx.participant_id = %(id)s AND tx.status = 'completed'
            )::BIGINT AS total_spend_idr,
            (SELECT COUNT(*) FROM public.stamps st WHERE st.participant_id = %(id)s)::INT AS stamps_count
        """,
        {"event_id": participant["event_id"], "id": participant["id"]},
    )
    return {**participant, **cur.fetchone()}


def recent_booth_transactions(cur: Cursor[Row], *, event_id: Any, booth_id: Any, limit: int = 50) -> list[Row]:
    cur.execute(
        """
        SELECT * FROM public.transactions
        WHERE event_id = %s AND tenant_event_id = %s
        ORDER BY created_at DESC
        LIMIT %s
        """,
        (event_id, booth_id, limit),
    )
    return cur.fetchall()


def find_booth_stamp(cur: Cursor[Row], *, event_id: Any, participant_id: Any, booth_id: Any) -> Row | None:
    cur.execute(
        """
        SELECT * FROM public.stamps
        WHERE event_id = %s
          AND participant_id = %s
          AND tenant_event_id = %s
          AND stamp_type = 'booth'
        LIMIT 1
        """,
        (event_id, participant_id, booth_id),
    )
    return cur.fetchone()


# ----------------------------------------------------------------------------
# Booth stamps
# ----------------------------------------------------------------------------
def insert_booth_stamp(
    cur: Cursor[Row], *, event_id: Any, participant_id: Any, booth_id: Any, now: datetime
) -> Row | None:
    """Unlock the visitor's stamp for a booth; None when they already had it.

    uq_stamps_booth_per_participant makes a duplicate stamp impossible even if
    two sales race: the loser simply gets no row back.
    """
    cur.execute(
        """
        INSERT INTO public.stamps (id, event_id, participant_id, tenant_event_id, stamp_type, unlocked_at)
        VALUES (%s, %s, %s, %s, 'booth', %s)
        ON CONFLICT (participant_id, tenant_event_id)
            WHERE stamp_type = 'booth' AND tenant_event_id IS NOT NULL
            DO NOTHING
        RETURNING *
        """,
        (str(uuid.uuid4()), event_id, participant_id, booth_id, now),
    )
    return cur.fetchone()


def delete_stamp(cur: Cursor[Row], stamp_id: Any) -> None:
    cur.execute("DELETE FROM public.stamps WHERE id = %s", (stamp_id,))


# ----------------------------------------------------------------------------
# Running totals (booth, visitor pass, lifetime counters)
# ----------------------------------------------------------------------------
def add_booth_sale(cur: Cursor[Row], booth_id: Any, *, amount_idr: int, new_stamps: int, now: datetime) -> Row:
    cur.execute(
        """
        UPDATE public.tenant_events
        SET event_sales_idr = event_sales_idr + %s,
            unique_stamps_count = unique_stamps_count + %s,
            updated_at = %s
        WHERE id = %s
        RETURNING *
        """,
        (amount_idr, new_stamps, now, booth_id),
    )
    return cur.fetchone()


def remove_booth_sale(
    cur: Cursor[Row], booth_id: Any, *, amount_idr: int, removed_stamps: int, now: datetime
) -> Row:
    cur.execute(
        """
        UPDATE public.tenant_events
        SET event_sales_idr = GREATEST(0, event_sales_idr - %s),
            unique_stamps_count = GREATEST(0, unique_stamps_count - %s),
            updated_at = %s
        WHERE id = %s
        RETURNING *
        """,
        (amount_idr, removed_stamps, now, booth_id),
    )
    return cur.fetchone()


def add_booth_stamp_count(cur: Cursor[Row], booth_id: Any, *, now: datetime) -> None:
    cur.execute(
        """
        UPDATE public.tenant_events
        SET unique_stamps_count = unique_stamps_count + 1,
            updated_at = %s
        WHERE id = %s
        """,
        (now, booth_id),
    )


def remove_booth_stamp_count(cur: Cursor[Row], booth_id: Any, *, now: datetime) -> None:
    cur.execute(
        """
        UPDATE public.tenant_events
        SET unique_stamps_count = GREATEST(0, unique_stamps_count - 1),
            updated_at = %s
        WHERE id = %s
        """,
        (now, booth_id),
    )


def deduct_participant_spend(
    cur: Cursor[Row], participant_id: Any, *, actual_idr: int, leaderboard_idr: int, now: datetime
) -> Row | None:
    cur.execute(
        """
        UPDATE public.event_participants
        SET actual_spent_idr = GREATEST(0, actual_spent_idr - %s),
            leaderboard_idr = GREATEST(0, leaderboard_idr - %s),
            updated_at = %s
        WHERE id = %s
        RETURNING *
        """,
        (actual_idr, leaderboard_idr, now, participant_id),
    )
    return cur.fetchone()


def add_visitor_lifetime_spend(cur: Cursor[Row], user_id: Any, amount_idr: int, now: datetime) -> None:
    cur.execute(
        """
        UPDATE public.users
        SET lifetime_actual_spent_idr = lifetime_actual_spent_idr + %s,
            updated_at = %s
        WHERE id = %s
        """,
        (amount_idr, now, user_id),
    )


def remove_visitor_lifetime_spend(cur: Cursor[Row], user_id: Any, amount_idr: int, now: datetime) -> None:
    cur.execute(
        """
        UPDATE public.users
        SET lifetime_actual_spent_idr = GREATEST(0, lifetime_actual_spent_idr - %s),
            updated_at = %s
        WHERE id = %s
        """,
        (amount_idr, now, user_id),
    )


def add_seller_lifetime_sales(cur: Cursor[Row], user_id: Any, amount_idr: int, now: datetime) -> None:
    cur.execute(
        """
        UPDATE public.users
        SET lifetime_sales_idr = lifetime_sales_idr + %s,
            updated_at = %s
        WHERE id = %s
        """,
        (amount_idr, now, user_id),
    )


def remove_seller_lifetime_sales(cur: Cursor[Row], user_id: Any, amount_idr: int, now: datetime) -> None:
    cur.execute(
        """
        UPDATE public.users
        SET lifetime_sales_idr = GREATEST(0, lifetime_sales_idr - %s),
            updated_at = %s
        WHERE id = %s
        """,
        (amount_idr, now, user_id),
    )
