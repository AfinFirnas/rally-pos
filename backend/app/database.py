from __future__ import annotations

import logging
from collections.abc import Callable, Iterator
from contextlib import AbstractContextManager, ExitStack, contextmanager
from typing import Any

from fastapi import HTTPException, status
from psycopg import Connection
from psycopg.rows import dict_row
from psycopg_pool import ConnectionPool

from .config import settings

logger = logging.getLogger(__name__)

DATABASE_UNAVAILABLE_MESSAGE = "RallyPOS cannot reach its database right now. Please try again in a moment."

_POOL_MIN_SIZE = 1
_POOL_MAX_SIZE = 10
_ACQUIRE_TIMEOUT_SECONDS = 10.0
_HEALTH_TIMEOUT_SECONDS = 3.0

pool = ConnectionPool(
    conninfo=settings.database_url,
    min_size=_POOL_MIN_SIZE,
    max_size=_POOL_MAX_SIZE,
    open=False,
    kwargs={
        "row_factory": dict_row,
        "autocommit": False,
    },
)


def init_pool() -> None:
    pool.open(wait=True, timeout=_ACQUIRE_TIMEOUT_SECONDS)


def close_pool() -> None:
    pool.close()


def get_db() -> Iterator[Connection[dict[str, Any]]]:
    """Yield a pooled DB connection. Only connection acquisition failures map to 503."""
    with ExitStack() as stack:
        try:
            conn = stack.enter_context(pool.connection(timeout=_ACQUIRE_TIMEOUT_SECONDS))
        except Exception as exc:
            # The reason can name the host, user and database: for the log only.
            logger.error("Database connection unavailable: %s", exc)
            raise HTTPException(
                status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
                detail=DATABASE_UNAVAILABLE_MESSAGE,
            ) from exc
        yield conn


DbScope = Callable[[], AbstractContextManager[Connection[dict[str, Any]]]]


def get_db_scope() -> DbScope:
    """`with db() as conn:` for a route that also waits for something slow (an
    email server) and must not hold one of the few connections meanwhile."""
    return contextmanager(get_db)


def check_database_health() -> bool:
    try:
        with pool.connection(timeout=_HEALTH_TIMEOUT_SECONDS) as conn:
            with conn.cursor() as cur:
                cur.execute("SELECT 1 AS ok")
                row = cur.fetchone()
                return bool(row and row.get("ok") == 1)
    except Exception:
        return False