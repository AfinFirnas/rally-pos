"""Shared pytest setup.

app.config reads the environment once at import time and refuses to start a
non-development deployment with a weak JWT_SECRET. Pin a development APP_ENV
before any test imports the app, so the suite never depends on (or is broken
by) the developer's own backend/.env or shell. Demo sign-in stays off unless a
test turns it on explicitly.
"""

from __future__ import annotations

import os
import sys
from pathlib import Path

import pytest

os.environ["APP_ENV"] = "test"
os.environ.pop("ALLOW_DEMO_LOGIN", None)
# Set, not removed: backend/.env fills in what is missing. No test sends an email.
os.environ["EMAIL_DELIVERY_MODE"] = "console"
for _name in ("SMTP_HOST", "SMTP_PORT", "SMTP_SECURITY", "SMTP_USERNAME", "SMTP_APP_PASSWORD", "SMTP_FROM_EMAIL"):
    os.environ[_name] = "465" if _name == "SMTP_PORT" else ""
# Any host: the test client calls itself "testserver", which no real list names.
os.environ["ALLOWED_HOSTS"] = ""
# The development app, not the real site a .env may list.
os.environ["CORS_ORIGINS"] = "http://localhost:5173"
os.environ["ENABLE_GOOGLE_SSO"] = "false"
# Off as in production; a bounty test switches them on (live_db.bounties_on).
os.environ["ENABLE_BOUNTIES"] = "false"

BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))


@pytest.fixture(autouse=True)
def _fresh_rate_limits(monkeypatch: pytest.MonkeyPatch):
    """Every test starts with unused limits. Unit tests that pass a fake
    connection (or none) count in memory, like a server before migration 016."""
    import psycopg

    from app import rate_limit

    rate_limit.reset_memory()
    url = os.getenv("RALLYPOS_TEST_DATABASE_URL", "").strip()
    if "test" in url.rsplit("/", 1)[-1].lower():
        with psycopg.connect(url, autocommit=True) as conn:
            if conn.execute("SELECT to_regclass('public.rate_limits')").fetchone()[0]:
                conn.execute("DELETE FROM public.rate_limits")

    real_take, real_update = rate_limit.take, rate_limit._update

    def take(conn, *keys, message=rate_limit._default_message):
        if isinstance(conn, psycopg.Connection):
            return real_take(conn, *keys, message=message)
        retry_after = max((rate_limit._memory.take(key) for key in keys), default=0)
        if retry_after:
            raise rate_limit.too_many_requests(retry_after, message(retry_after))

    def update(conn, keys, sql):
        if isinstance(conn, psycopg.Connection):
            real_update(conn, keys, sql)

    monkeypatch.setattr(rate_limit, "take", take)
    monkeypatch.setattr(rate_limit, "_update", update)
    yield
