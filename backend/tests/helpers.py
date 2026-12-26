"""Small stand-ins shared by the test modules (tests/ is on sys.path under pytest)."""

from __future__ import annotations

import asyncio
from types import SimpleNamespace
from typing import Any


def fake_request(host: str = "203.0.113.7") -> Any:
    """The only part of a Request the sign-in and limit code reads: the caller's address."""
    return SimpleNamespace(client=SimpleNamespace(host=host))


def register_verified(request_conn: Any, email: str, username: str, password: str = "pw123456") -> str:
    """Sign up like the app does, skip the emailed code, and return the user id."""
    from app.identity.routes.session import register
    from app.schemas import RegisterRequest

    payload = RegisterRequest(email=email, username=username, password=password)
    asyncio.run(register(payload, fake_request(), request_conn))
    with request_conn() as conn:
        row = conn.execute(
            "UPDATE public.users SET email_verified_at = NOW() WHERE email = %s RETURNING id", (payload.email,)
        ).fetchone()
        conn.commit()
    return str(row["id"])
