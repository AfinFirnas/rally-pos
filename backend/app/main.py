from __future__ import annotations

import asyncio
import logging
from contextlib import asynccontextmanager, suppress
from typing import Any

from fastapi import FastAPI, HTTPException, Request, status
from fastapi.exceptions import RequestValidationError
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse

from .config import settings
from .database import check_database_health, close_pool, init_pool
from .digital.router import router as digital_router
from .events.router import router as events_router
from .identity.router import router as auth_router
from .routers import leaderboard, live, meetups
from .sales.router import router as sales_router
from .services.ticketing import http as ticketing_http

logger = logging.getLogger(__name__)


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


async def _meetup_cleanup_loop() -> None:
    """Phase 14: delete expired meetups every minute and broadcast meetup.deleted."""
    while True:
        await asyncio.sleep(meetups.MEETUP_CLEANUP_INTERVAL_SECONDS)
        try:
            await asyncio.to_thread(meetups.purge_expired_meetups_everywhere)
        except Exception:
            logger.exception("Periodic meetup cleanup failed; retrying next interval.")


@asynccontextmanager
async def lifespan(_: FastAPI):
    init_pool()
    await ticketing_http.startup()
    cleanup_task = asyncio.create_task(_meetup_cleanup_loop())
    try:
        yield
    finally:
        cleanup_task.cancel()
        with suppress(asyncio.CancelledError):
            await cleanup_task
        await ticketing_http.shutdown()
        close_pool()


app = FastAPI(
    title="RallyPOS Backend API",
    version="1.0.0",
    description="FastAPI + PostgreSQL REST API for RallyPOS Event POS, Stamp Rally & Dual-IDR Leaderboard.",
    lifespan=lifespan,
)

app.add_middleware(
    CORSMiddleware,
    allow_origins=settings.cors_origins,
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)


@app.exception_handler(HTTPException)
async def http_exception_handler(_: Request, exc: HTTPException) -> JSONResponse:
    stock = getattr(exc, "stock", None)
    return _error_response(
        exc.status_code,
        str(exc.detail),
        exc.detail,
        headers=exc.headers,
        extra={"stock": stock} if stock is not None else None,
    )


@app.exception_handler(RequestValidationError)
async def validation_exception_handler(_: Request, exc: RequestValidationError) -> JSONResponse:
    # Drop `ctx`: custom validators store raw ValueError objects that fail JSON encoding.
    errors = [{k: v for k, v in err.items() if k != "ctx"} for err in exc.errors()]
    first_msg = (
        errors[0].get("msg", "Invalid request payload.") if errors else "Invalid request payload."
    ).removeprefix("Value error, ")
    return _error_response(status.HTTP_422_UNPROCESSABLE_ENTITY, first_msg, errors)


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