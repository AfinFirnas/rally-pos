"""Who owns which photo pack.

grant_for_sale      a completed sale (or a claimed walk-up receipt) unlocks the
                    packs on its receipt lines for the buyer
revoke_for_sale     a voided sale or a revoked claim takes them away again
unlocked_by_sale    what a sale unlocked, for receipts that are shown again

All three run inside the caller's sale transaction, so a pack is unlocked
exactly when the sale is saved. Before migration 015 they do nothing.
"""

from __future__ import annotations

from datetime import datetime
from typing import Any

from psycopg import Cursor

Row = dict[str, Any]

# Positive-only cache: once migration 015 is applied it does not go away.
_digital_tables_seen = False


def digital_tables_present(cur: Cursor[Row]) -> bool:
    """True once migration 015 is applied (checked without aborting the transaction)."""
    global _digital_tables_seen
    if _digital_tables_seen:
        return True
    cur.execute(
        """
        SELECT 1 AS ok FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'transaction_items' AND column_name = 'digital_album_id'
        """
    )
    _digital_tables_seen = cur.fetchone() is not None
    return _digital_tables_seen


def grant_for_sale(cur: Cursor[Row], *, transaction: Row, user_id: Any, now: datetime) -> list[Row]:
    """Unlock every pack on the sale's receipt for `user_id`. Returns the packs (id, title)."""
    if not digital_tables_present(cur):
        return []
    # ON CONFLICT: a receipt claimed again after a revoke moves to its new owner.
    cur.execute(
        """
        INSERT INTO public.digital_entitlements
            (user_id, album_id, booth_id, event_id, transaction_id, granted_at)
        SELECT DISTINCT %s::UUID, ti.digital_album_id, %s::UUID, %s::UUID, ti.transaction_id, %s::TIMESTAMPTZ
        FROM public.transaction_items ti
        WHERE ti.transaction_id = %s AND ti.digital_album_id IS NOT NULL
        ON CONFLICT (transaction_id, album_id) DO UPDATE
        SET user_id = EXCLUDED.user_id, granted_at = EXCLUDED.granted_at, revoked_at = NULL
        """,
        (user_id, transaction["tenant_event_id"], transaction["event_id"], now, transaction["id"]),
    )
    return unlocked_by_sale(cur, transaction["id"])


def unlocked_by_sale(cur: Cursor[Row], transaction_id: Any) -> list[Row]:
    if not digital_tables_present(cur):
        return []
    cur.execute(
        """
        SELECT a.id, a.title
        FROM public.digital_entitlements e
        JOIN public.digital_albums a ON a.id = e.album_id
        WHERE e.transaction_id = %s AND e.revoked_at IS NULL
        ORDER BY a.title ASC, a.id ASC
        """,
        (transaction_id,),
    )
    return cur.fetchall()


def revoke_for_sale(cur: Cursor[Row], *, transaction_id: Any, now: datetime) -> None:
    if not digital_tables_present(cur):
        return
    cur.execute(
        """
        UPDATE public.digital_entitlements SET revoked_at = %s
        WHERE transaction_id = %s AND revoked_at IS NULL
        """,
        (now, transaction_id),
    )


def may_view_album(cur: Cursor[Row], *, album_id: Any, user_id: Any) -> bool:
    """An active entitlement, or the album's own booth. Nobody else, organizers included."""
    cur.execute(
        """
        SELECT 1 AS ok
        FROM public.digital_albums a
        JOIN public.tenants t ON t.id = a.tenant_id
        WHERE a.id = %(album)s
          AND (
              t.owner_user_id = %(user)s
              OR EXISTS (
                  SELECT 1 FROM public.digital_entitlements e
                  WHERE e.album_id = a.id AND e.user_id = %(user)s AND e.revoked_at IS NULL
              )
          )
        """,
        {"album": album_id, "user": user_id},
    )
    return cur.fetchone() is not None


def list_packs(cur: Cursor[Row], user_id: Any, *, album_id: Any = None) -> list[Row]:
    """The packs a buyer owns, newest unlock first; one row per album however often it was bought."""
    cur.execute(
        f"""
        SELECT packs.*,
               a.title, a.description,
               b.brand_name, te.booth_number, ev.name AS event_name,
               stats.photo_count, stats.total_size_bytes,
               cover.id AS cover_id, cover.preview_object_key AS cover_key
        FROM (
            SELECT DISTINCT ON (e.album_id)
                   e.album_id, e.booth_id, e.event_id, e.transaction_id, e.granted_at AS unlocked_at
            FROM public.digital_entitlements e
            WHERE e.user_id = %s AND e.revoked_at IS NULL {"AND e.album_id = %s" if album_id else ""}
            ORDER BY e.album_id, e.granted_at ASC
        ) packs
        JOIN public.digital_albums a ON a.id = packs.album_id
        JOIN public.tenants b ON b.id = a.tenant_id
        JOIN public.tenant_events te ON te.id = packs.booth_id
        JOIN public.events ev ON ev.id = packs.event_id
        CROSS JOIN LATERAL (
            SELECT COUNT(*)::INT AS photo_count,
                   COALESCE(SUM(p.master_size_bytes), 0)::BIGINT AS total_size_bytes
            FROM public.digital_album_photos p
            WHERE p.album_id = a.id AND p.uploaded_at IS NOT NULL
        ) stats
        LEFT JOIN LATERAL (
            SELECT p.id, p.preview_object_key
            FROM public.digital_album_photos p
            WHERE p.album_id = a.id AND p.uploaded_at IS NOT NULL
            ORDER BY (p.id = a.cover_photo_id) DESC NULLS LAST, p.sort_order ASC, p.created_at ASC
            LIMIT 1
        ) cover ON TRUE
        ORDER BY packs.unlocked_at DESC, a.title ASC
        """,
        (user_id, album_id) if album_id else (user_id,),
    )
    return cur.fetchall()
