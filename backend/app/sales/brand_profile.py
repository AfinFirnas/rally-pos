"""The brand's own fields: name, description, stamp artwork, QRIS and social handle.

Shared by PATCH /api/tenants/{tenant_id} (no event needed) and
PATCH /api/booths/{tenant_event_id} (Booth Setup inside an event).
"""

from __future__ import annotations

from collections.abc import Iterator
from contextlib import contextmanager
from datetime import datetime
from typing import Any

from fastapi import HTTPException, status
from psycopg import Cursor, errors as pg_errors

from ..schemas import UpdateBrandProfileRequest
from .access import brand_column_missing, is_brand_name_taken
from .qris import QrisError, clean_qris_payload

Row = dict[str, Any]


@contextmanager
def brand_errors() -> Iterator[None]:
    """Turns what PostgreSQL says about a brand into a 409 or 503."""
    try:
        yield
    except pg_errors.UndefinedColumn as exc:
        raise brand_column_missing(exc) from exc
    except pg_errors.UniqueViolation as exc:
        if is_brand_name_taken(exc):
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail="You already have another brand with this name.",
            ) from exc
        raise


def save_brand_profile(cur: Cursor[Row], tenant_id: Any, payload: UpdateBrandProfileRequest, now: datetime) -> Row:
    """Update what was sent and return the brand. Use inside brand_errors()."""
    sent = payload.model_fields_set
    # qris_payload is only written when sent, so other profile edits keep
    # working on databases without migration 006.
    qris_assignment = ""
    qris_params: tuple[Any, ...] = ()
    if "qris_payload" in sent:
        try:
            qris_params = (clean_qris_payload(payload.qris_payload),)
        except QrisError as exc:
            raise HTTPException(status_code=status.HTTP_422_UNPROCESSABLE_ENTITY, detail=str(exc)) from exc
        qris_assignment = "qris_payload = %s,"
    # Same for social_handle (migration 007).
    social_assignment = ""
    social_params: tuple[Any, ...] = ()
    if "social_handle" in sent:
        social_assignment = "social_handle = %s,"
        social_params = (payload.social_handle,)

    cur.execute(
        f"""
        UPDATE public.tenants
        SET brand_name = COALESCE(%s, brand_name),
            description = COALESCE(%s, description),
            default_stamp_image_url = CASE WHEN %s THEN %s ELSE default_stamp_image_url END,
            {qris_assignment}
            {social_assignment}
            updated_at = %s
        WHERE id = %s
        RETURNING *
        """,
        (
            payload.brand_name.strip() if payload.brand_name is not None else None,
            payload.description.strip() if payload.description is not None else None,
            "default_stamp_image_url" in sent,
            (payload.default_stamp_image_url or "").strip() or None,
            *qris_params,
            *social_params,
            now,
            tenant_id,
        ),
    )
    return cur.fetchone()
