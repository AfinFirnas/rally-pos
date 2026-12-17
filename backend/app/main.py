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
from .routers import admin, auth, booths, events, leaderboard, live, meetups, orders, pos, ticketing
from .services.ticketing import http as ticketing_http


logger = logging.getLogger(__name__)


async def _meetup_cleanup_loop() -> None:
    """Phase 14: delete expired meetups every minute (and tell live clients)."""
    while True:
        await asyncio.sleep(meetups.MEETUP_CLEANUP_INTERVAL_SECONDS)
        try:
            await asyncio.to_thread(meetups.purge_expired_meetups_everywhere)
        except Exception:
            logger.exception("Periodic meetup cleanup failed; retrying next interval.")


@asynccontextmanager
async def lifespan(_: FastAPI):
    init_pool()
    # One pooled HTTP client for 3rd-party ticket lookups (Phase 12).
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
    message = str(exc.detail)
    content: dict[str, Any] = {
        "error": message,
        "message": message,
        "detail": exc.detail,
    }
    # Phase 13: a 409 out-of-stock checkout names the item and what is left.
    stock = getattr(exc, "stock", None)
    if stock is not None:
        content["stock"] = stock
    return JSONResponse(
        status_code=exc.status_code,
        content=content,
        headers=exc.headers,
    )


@app.exception_handler(RequestValidationError)
async def validation_exception_handler(_: Request, exc: RequestValidationError) -> JSONResponse:
    # Drop `ctx`: for custom validators it holds the raw ValueError object, which
    # is not JSON-serializable and would turn this 422 into a 500.
    errors = [{k: v for k, v in err.items() if k != "ctx"} for err in exc.errors()]
    first_msg = errors[0].get("msg", "Invalid request payload.") if errors else "Invalid request payload."
    first_msg = first_msg.removeprefix("Value error, ")
    return JSONResponse(
        status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
        content={
            "error": first_msg,
            "message": first_msg,
            "detail": errors,
        },
    )


@app.get("/health", tags=["health"])
def health_check() -> dict[str, Any]:
    db_ok = check_database_health()
    return {
        "status": "ok" if db_ok else "degraded",
        "database": "connected" if db_ok else "unreachable",
    }


app.include_router(auth.router)
app.include_router(live.router)
app.include_router(events.router)
app.include_router(leaderboard.router)
app.include_router(pos.router)
app.include_router(orders.router)
app.include_router(booths.router)
app.include_router(booths.tenants_router)
app.include_router(meetups.router)
app.include_router(admin.router)
app.include_router(ticketing.events_router)
app.include_router(ticketing.admin_router)
