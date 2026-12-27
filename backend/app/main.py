from __future__ import annotations

import asyncio
import logging
from contextlib import asynccontextmanager, suppress
from typing import Any

from fastapi import FastAPI, HTTPException, Request, status
from fastapi.exceptions import RequestValidationError
from fastapi.middleware.cors import CORSMiddleware
from fastapi.middleware.trustedhost import TrustedHostMiddleware
from fastapi.responses import JSONResponse
from psycopg import DataError

from . import rate_limit
from .api_error import ApiError
from .config import is_development, settings
from .database import check_database_health, close_pool, init_pool, pool
from .digital.router import router as digital_router
from .digital.storage import LOCAL_STORAGE_PATH
from .events.router import router as events_router
from .events.routes.banner import UPLOAD_LIMIT as BANNER_UPLOAD_LIMIT
from .idempotency import IDEMPOTENCY_HEADER
from .http_security import BodyLimitMiddleware, SecurityHeadersMiddleware, UnexpectedErrorMiddleware
from .identity.router import router as auth_router
from .routers import leaderboard, live, meetups
from .sales.router import router as sales_router
from .services.ticketing import http as ticketing_http

logger = logging.getLogger(__name__)

UNUSABLE_VALUE_MESSAGE = "This request contains an id or value that is not valid."


def _error_response(
    status_code: int,
    message: str,
    detail: Any,
    *,
    headers: dict[str, str] | None = None,
    extra: dict[str, Any] | None = None,
) -> JSONResponse:
    content: dict[str, Any] = {
        "error": message,
        "message": message,
        "detail": detail,
    }
    if extra:
        content.update(extra)
    return JSONResponse(status_code=status_code, content=content, headers=headers)


def _purge_rate_limits() -> None:
    with pool.connection() as conn:
        rate_limit.purge_expired(conn)


async def _cleanup_loop() -> None:
    """Every minute: delete expired meetups (and broadcast meetup.deleted) and used-up rate limits."""
    while True:
        await asyncio.sleep(meetups.MEETUP_CLEANUP_INTERVAL_SECONDS)
        try:
            await asyncio.to_thread(meetups.purge_expired_meetups_everywhere)
        except Exception:
            logger.exception("Periodic meetup cleanup failed; retrying next interval.")
        try:
            await asyncio.to_thread(_purge_rate_limits)
        except Exception:
            logger.exception("Periodic rate limit cleanup failed; retrying next interval.")


@asynccontextmanager
async def lifespan(_: FastAPI):
    init_pool()
    await ticketing_http.startup()
    cleanup_task = asyncio.create_task(_cleanup_loop())
    try:
        yield
    finally:
        cleanup_task.cancel()
        with suppress(asyncio.CancelledError):
            await cleanup_task
        await ticketing_http.shutdown()
        close_pool()


# The API description helps development, and everybody looking for a way in.
_docs = is_development()

app = FastAPI(
    title="RallyPOS Backend API",
    version="1.0.0",
    description="FastAPI + PostgreSQL REST API for RallyPOS Event POS, Stamp Rally & Dual-IDR Leaderboard.",
    lifespan=lifespan,
    docs_url="/docs" if _docs else None,
    redoc_url="/redoc" if _docs else None,
    openapi_url="/openapi.json" if _docs else None,
)

# The last one added runs first.
app.add_middleware(UnexpectedErrorMiddleware)
app.add_middleware(
    BodyLimitMiddleware, exempt_prefix=f"{LOCAL_STORAGE_PATH}/", larger=(BANNER_UPLOAD_LIMIT,)
)
app.add_middleware(
    CORSMiddleware,
    allow_origins=settings.cors_origins,
    # Sessions travel in the Authorization header, never in a cookie.
    allow_credentials=False,
    allow_methods=["GET", "POST", "PUT", "PATCH", "DELETE"],
    # Every header the app sends. A missing one stops the browser before the
    # request, and the app then falls back to Demo Mode.
    allow_headers=["Authorization", "Content-Type", IDEMPOTENCY_HEADER, "If-None-Match"],
    expose_headers=["Retry-After", "ETag"],
)
if settings.allowed_hosts:
    app.add_middleware(TrustedHostMiddleware, allowed_hosts=settings.allowed_hosts, www_redirect=False)
app.add_middleware(
    SecurityHeadersMiddleware,
    hsts=not is_development(),
    csp_exempt_paths=frozenset({"/docs", "/redoc"} if _docs else ()),
)


@app.exception_handler(HTTPException)
async def http_exception_handler(_: Request, exc: HTTPException) -> JSONResponse:
    stock = getattr(exc, "stock", None)
    extra = {"stock": stock} if stock is not None else {}
    if isinstance(exc, ApiError):
        extra = {"code": exc.code, **exc.extra}
    return _error_response(exc.status_code, str(exc.detail), exc.detail, headers=exc.headers, extra=extra)


@app.exception_handler(RequestValidationError)
async def validation_exception_handler(_: Request, exc: RequestValidationError) -> JSONResponse:
    # Only where and why. `input` would echo passwords and codes back (into
    # logs and bug reports); `ctx` can hold objects that fail JSON encoding.
    errors = [{k: err[k] for k in ("type", "loc", "msg") if k in err} for err in exc.errors()]
    first_msg = (
        errors[0].get("msg", "Invalid request payload.") if errors else "Invalid request payload."
    ).removeprefix("Value error, ")
    return _error_response(status.HTTP_422_UNPROCESSABLE_ENTITY, first_msg, errors)


@app.exception_handler(DataError)
async def data_error_handler(request: Request, exc: DataError) -> JSONResponse:
    """PostgreSQL refused a value, e.g. an id in the path that is no UUID."""
    logger.info("Unusable value in %s %s (%s)", request.method, request.url.path, type(exc).__name__)
    return _error_response(status.HTTP_422_UNPROCESSABLE_ENTITY, UNUSABLE_VALUE_MESSAGE, UNUSABLE_VALUE_MESSAGE)


@app.get("/health", tags=["health"])
def health_check() -> dict[str, Any]:
    db_ok = check_database_health()
    return {
        "status": "ok" if db_ok else "degraded",
        "database": "connected" if db_ok else "unreachable",
    }


app.include_router(auth_router)
app.include_router(live.router)
app.include_router(events_router)
app.include_router(leaderboard.router)
app.include_router(sales_router)
app.include_router(digital_router)
app.include_router(meetups.router)