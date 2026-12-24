"""Request limits shared by every API worker, counted in PostgreSQL (migration 016).

    take(conn, key, ...)       count one attempt, 429 when a limit is used up
    give_back(conn, key, ...)  the attempt was not the kind being limited
    clear(conn, key, ...)      forget earlier attempts (e.g. the password was right)

Attempts are counted BEFORE the work they guard and given back afterwards, so
a burst of parallel requests cannot slip past a limit. All three commit, so
they must run outside a transaction block: a failed request rolls back its own
work but keeps its count.

Windows are fixed: the counter restarts `window_seconds` after its first hit.
"""

from __future__ import annotations

import hashlib
import hmac
import ipaddress
import logging
import math
import threading
import time
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from dataclasses import dataclass
from typing import Any

from fastapi import HTTPException, Request, status
from psycopg import Connection, errors as pg_errors
from psycopg.pq import TransactionStatus

from .config import settings

logger = logging.getLogger("rallypos.security")

_MEMORY_MAX_BUCKETS = 10_000


@dataclass(frozen=True)
class RateLimit:
    scope: str
    max_hits: int
    window_seconds: int

    def key(self, *identity: Any) -> "LimitKey":
        """The counter for one caller. Only a keyed hash of `identity` is stored."""
        text = "\x1f".join([self.scope, *(str(part) for part in identity)])
        digest = hmac.new(settings.jwt_secret.encode(), f"rate-limit:{text}".encode(), hashlib.sha256)
        return LimitKey(limit=self, bucket=f"{self.scope}:{digest.hexdigest()[:40]}")


@dataclass(frozen=True)
class LimitKey:
    limit: RateLimit
    bucket: str


def too_many_requests(retry_after: int, message: str) -> HTTPException:
    return HTTPException(
        status_code=status.HTTP_429_TOO_MANY_REQUESTS,
        detail=message,
        headers={"Retry-After": str(retry_after)},
    )


def wait_text(seconds: int) -> str:
    """'40 seconds', '1 minute', '5 minutes' (rounded up)."""
    if seconds < 60:
        return "1 second" if seconds == 1 else f"{seconds} seconds"
    minutes = math.ceil(seconds / 60)
    return "1 minute" if minutes == 1 else f"{minutes} minutes"


def _default_message(retry_after: int) -> str:
    return f"Too many attempts. Please try again in {wait_text(retry_after)}."


def client_ip(request: Request) -> str:
    """The caller's address; an IPv6 network counts as one caller.

    Behind a reverse proxy, start uvicorn with --proxy-headers and
    --forwarded-allow-ips=<proxy address>, otherwise every visitor looks like
    the proxy. X-Forwarded-For is never read here: anybody can send it.
    """
    host = request.client.host if request.client else "unknown"
    try:
        address = ipaddress.ip_address(host)
    except ValueError:
        return host
    if isinstance(address, ipaddress.IPv6Address):
        if address.ipv4_mapped is not None:
            return str(address.ipv4_mapped)
        return str(ipaddress.ip_network((address, 64), strict=False))
    return str(address)


def take(
    conn: Connection[dict[str, Any]], *keys: LimitKey, message: Callable[[int], str] = _default_message
) -> None:
    """Count one attempt on every key. 429 if any of them is over its limit."""
    retry_after = 0
    try:
        with conn.cursor() as cur:
            for key in keys:
                cur.execute(
                    """
                    INSERT INTO public.rate_limits AS r (bucket, hits, expires_at)
                    VALUES (%(bucket)s, 1, clock_timestamp() + make_interval(secs => %(window)s))
                    ON CONFLICT (bucket) DO UPDATE SET
                        hits = CASE WHEN r.expires_at <= clock_timestamp() THEN 1 ELSE r.hits + 1 END,
                        expires_at = CASE WHEN r.expires_at <= clock_timestamp()
                                          THEN EXCLUDED.expires_at ELSE r.expires_at END
                    RETURNING hits, EXTRACT(EPOCH FROM expires_at - clock_timestamp())::FLOAT8 AS seconds_left
                    """,
                    {"bucket": key.bucket, "window": key.limit.window_seconds},
                )
                row = cur.fetchone()
                if row["hits"] > key.limit.max_hits:
                    retry_after = max(retry_after, math.ceil(row["seconds_left"]), 1)
        conn.commit()
    except pg_errors.UndefinedTable:
        conn.rollback()
        _warn_migration_016_missing()
        retry_after = max((_memory.take(key) for key in keys), default=0)
    if retry_after:
        raise too_many_requests(retry_after, message(retry_after))


@contextmanager
def count_failures(
    conn: Connection[dict[str, Any]],
    *keys: LimitKey,
    is_failure: Callable[[HTTPException], bool],
    message: Callable[[int], str] = _default_message,
) -> Iterator[None]:
    """Limit an attempt that may fail in a way worth counting (a wrong code).

    The attempt is counted first and given back when it succeeds, or fails for
    a reason that is not a guess.
    """
    take(conn, *keys, message=message)
    try:
        yield
    except BaseException as exc:
        if not (isinstance(exc, HTTPException) and is_failure(exc)):
            info = getattr(conn, "info", None)
            if info is not None and info.transaction_status != TransactionStatus.IDLE:
                conn.rollback()
            give_back(conn, *keys)
        raise
    give_back(conn, *keys)


def give_back(conn: Connection[dict[str, Any]], *keys: LimitKey) -> None:
    _update(conn, keys, "UPDATE public.rate_limits SET hits = GREATEST(hits - 1, 0) WHERE bucket = %s")
    _memory.give_back(keys)


def clear(conn: Connection[dict[str, Any]], *keys: LimitKey) -> None:
    _update(conn, keys, "DELETE FROM public.rate_limits WHERE bucket = %s")
    _memory.clear(keys)


def purge_expired(conn: Connection[dict[str, Any]]) -> None:
    """Housekeeping, run every minute by the API."""
    try:
        with conn.cursor() as cur:
            cur.execute("DELETE FROM public.rate_limits WHERE expires_at < clock_timestamp()")
        conn.commit()
    except pg_errors.UndefinedTable:
        conn.rollback()


def _update(conn: Connection[dict[str, Any]], keys: tuple[LimitKey, ...], sql: str) -> None:
    try:
        with conn.cursor() as cur:
            for key in keys:
                cur.execute(sql, (key.bucket,))
        conn.commit()
    except pg_errors.UndefinedTable:
        conn.rollback()


class _MemoryCounters:
    """Fallback until migration 016 is applied: this process only."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._buckets: dict[str, tuple[int, float]] = {}

    def take(self, key: LimitKey) -> int:
        """Seconds to wait when the limit is used up, else 0."""
        with self._lock:
            now = time.monotonic()
            if len(self._buckets) >= _MEMORY_MAX_BUCKETS:
                self._buckets = {b: v for b, v in self._buckets.items() if v[1] > now}
            hits, expires = self._buckets.get(key.bucket, (0, 0.0))
            if expires <= now:
                hits, expires = 0, now + key.limit.window_seconds
            self._buckets[key.bucket] = (hits + 1, expires)
            return max(1, math.ceil(expires - now)) if hits + 1 > key.limit.max_hits else 0

    def give_back(self, keys: tuple[LimitKey, ...]) -> None:
        with self._lock:
            for key in keys:
                if key.bucket in self._buckets:
                    hits, expires = self._buckets[key.bucket]
                    self._buckets[key.bucket] = (max(0, hits - 1), expires)

    def clear(self, keys: tuple[LimitKey, ...] | None = None) -> None:
        with self._lock:
            if keys is None:
                self._buckets.clear()
            else:
                for key in keys:
                    self._buckets.pop(key.bucket, None)


_memory = _MemoryCounters()
_migration_016_warned = False


def reset_memory() -> None:
    """Tests: forget everything counted by this process."""
    _memory.clear()


def _warn_migration_016_missing() -> None:
    global _migration_016_warned
    if not _migration_016_warned:
        _migration_016_warned = True
        logger.warning(
            "Migration 016 (sql/migrations/016_phase18_security_hardening.sql) is not applied: "
            "rate limits are only counted by this process."
        )
