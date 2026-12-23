"""Idempotency-Key support for POST /api/pos/checkout (migration 005).

A key is claimed inside the SAME database transaction that creates the order:
- claim_idempotency_key(): INSERT ... ON CONFLICT DO NOTHING. Concurrent
  requests with the same (user, key) wait on the unique index until the first
  commits or rolls back, then observe the stored row.
- store_idempotent_response(): saves status + JSON body before COMMIT.

Failed checkouts roll back the transaction, leaving no key behind so the client
may safely retry. Keys expire after 24 hours.
"""

from __future__ import annotations

import hashlib
import json
import logging
import re
import threading
import time
from dataclasses import dataclass
from typing import Any

from fastapi import HTTPException, status
from psycopg import Connection, Cursor, errors as pg_errors
from psycopg.types.json import Jsonb
from pydantic import BaseModel

logger = logging.getLogger("rallypos.idempotency")

IDEMPOTENCY_HEADER = "Idempotency-Key"
IDEMPOTENCY_TTL_HOURS = 24
MAX_KEY_LENGTH = 255
_KEY_PATTERN = re.compile(rf"^[\x21-\x7e]{{1,{MAX_KEY_LENGTH}}}$")

KEY_INVALID_MESSAGE = (
    f"{IDEMPOTENCY_HEADER} must be 1-{MAX_KEY_LENGTH} visible ASCII characters (a UUID is recommended)."
)
KEY_REUSED_MESSAGE = (
    f"{IDEMPOTENCY_HEADER} was already used for a different checkout. "
    "Start a new checkout instead of reusing the key."
)
KEY_IN_FLIGHT_MESSAGE = (
    f"A checkout with this {IDEMPOTENCY_HEADER} is still being processed. Retry in a moment."
)

_DELETE_EXPIRED_KEY_SQL = f"""
    DELETE FROM public.idempotency_keys
    WHERE user_id = %s
      AND idempotency_key = %s
      AND created_at < NOW() - INTERVAL '{IDEMPOTENCY_TTL_HOURS} hours'
"""
_CLAIM_KEY_SQL = """
    INSERT INTO public.idempotency_keys (user_id, idempotency_key, request_hash)
    VALUES (%s, %s, %s)
    ON CONFLICT (user_id, idempotency_key) DO NOTHING
    RETURNING id
"""
_SELECT_KEY_SQL = """
    SELECT request_hash, status_code, response_body
    FROM public.idempotency_keys
    WHERE user_id = %s AND idempotency_key = %s
"""
_STORE_RESPONSE_SQL = """
    UPDATE public.idempotency_keys
    SET status_code = %s, response_body = %s
    WHERE user_id = %s AND idempotency_key = %s
"""
_PURGE_EXPIRED_ALL_SQL = f"""
    DELETE FROM public.idempotency_keys
    WHERE created_at < NOW() - INTERVAL '{IDEMPOTENCY_TTL_HOURS} hours'
"""

_PURGE_INTERVAL_SECONDS = 600.0
_purge_lock = threading.Lock()
_last_purge_at = 0.0
_missing_table_warned = False


@dataclass(frozen=True)
class StoredResponse:
    status_code: int
    body: Any


@dataclass(frozen=True)
class KeyClaim:
    """Outcome of claim_idempotency_key().

    replay: stored response to return without re-executing the checkout.
    tracked: True if this transaction owns the key; False if table is missing.
    """

    replay: StoredResponse | None = None
    tracked: bool = False


def normalize_idempotency_key(raw: str | None) -> str | None:
    """Return None for missing/blank headers, or validate visible ASCII (else 400)."""
    if raw is None:
        return None
    key = raw.strip()
    if not key:
        return None
    if not _KEY_PATTERN.match(key):
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=KEY_INVALID_MESSAGE)
    return key


def request_fingerprint(payload: BaseModel | dict[str, Any]) -> str:
    """SHA-256 of canonical JSON body (key-order and whitespace insensitive)."""
    data = payload.model_dump(mode="json") if isinstance(payload, BaseModel) else payload
    canonical = json.dumps(data, sort_keys=True, separators=(",", ":"), ensure_ascii=False)
    return hashlib.sha256(canonical.encode("utf-8")).hexdigest()


def _warn_missing_table_once() -> None:
    global _missing_table_warned
    if _missing_table_warned:
        return
    _missing_table_warned = True
    logger.warning(
        "public.idempotency_keys is missing; ignoring %s headers until "
        "sql/migrations/005_phase9_backend_hardening.sql is applied.",
        IDEMPOTENCY_HEADER,
    )


def claim_idempotency_key(
    conn: Connection[dict[str, Any]],
    cur: Cursor[dict[str, Any]],
    *,
    user_id: str,
    key: str,
    request_hash: str,
) -> KeyClaim:
    """Claim `key` for this transaction, or return its previously stored response.

    Raises 409 if the key was used with a different request body or is in flight.
    """
    try:
        with conn.transaction():
            cur.execute(_DELETE_EXPIRED_KEY_SQL, (user_id, key))
            cur.execute(_CLAIM_KEY_SQL, (user_id, key, request_hash))
            claimed = cur.fetchone() is not None
    except pg_errors.UndefinedTable:
        _warn_missing_table_once()
        return KeyClaim(tracked=False)

    if claimed:
        return KeyClaim(tracked=True)

    cur.execute(_SELECT_KEY_SQL, (user_id, key))
    row = cur.fetchone()
    if row is None or row["status_code"] is None:
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail=KEY_IN_FLIGHT_MESSAGE)
    if row["request_hash"] != request_hash:
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail=KEY_REUSED_MESSAGE)
    return KeyClaim(
        replay=StoredResponse(status_code=int(row["status_code"]), body=row["response_body"])
    )


def store_idempotent_response(
    cur: Cursor[dict[str, Any]],
    *,
    user_id: str,
    key: str,
    status_code: int,
    body: Any,
) -> None:
    """Attach the final HTTP status and JSON body to a claimed key."""
    cur.execute(_STORE_RESPONSE_SQL, (status_code, Jsonb(body), user_id, key))


def purge_expired_idempotency_keys(cur: Cursor[dict[str, Any]]) -> int:
    """Delete every key older than the TTL and return the removed count."""
    cur.execute(_PURGE_EXPIRED_ALL_SQL)
    return cur.rowcount or 0


def maybe_purge_expired_keys(conn: Connection[dict[str, Any]]) -> None:
    """Opportunistic cleanup, at most once per 10 minutes per process. Never raises."""
    global _last_purge_at
    now = time.monotonic()
    with _purge_lock:
        if _last_purge_at and now - _last_purge_at < _PURGE_INTERVAL_SECONDS:
            return
        _last_purge_at = now

    try:
        with conn.transaction():
            with conn.cursor() as cur:
                removed = purge_expired_idempotency_keys(cur)
        if removed:
            logger.info("Purged %d expired idempotency keys.", removed)
    except pg_errors.UndefinedTable:
        pass
    except Exception:
        logger.exception("Idempotency key purge failed.")