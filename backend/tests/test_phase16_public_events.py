"""Phase 16: GET /api/events/public (anonymous landing-page event list).

The pure tests always run. The DB class runs only against a DISPOSABLE
database (RALLYPOS_TEST_DATABASE_URL whose name contains "test"); it drops
and recreates the `public` schema, then loads sql/schema.sql + sql/seed.sql.
"""

from __future__ import annotations

import json
import os
import sys
import unittest
from datetime import date
from pathlib import Path
from typing import Any

import pytest

BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

TEST_DB_URL = os.getenv("RALLYPOS_TEST_DATABASE_URL", "").strip()
SQL_DIR = BACKEND_DIR / "sql"

PUBLIC_FIELDS = {
    "id",
    "name",
    "description",
    "date",
    "end_date",
    "time",
    "location",
    "status",
    "booth_count",
    "ticketing_label",
    "banner_url",
}
# Strings that must never appear anywhere in the public payload.
SECRET_MARKERS = ("admin_void_pin", "void_pin", "tenant_items", "stock", "ticket_uids", "qr_code", "price")


def _db_name(url: str) -> str:
    return url.rsplit("/", 1)[-1].split("?", 1)[0]


def _row(**over: Any) -> dict[str, Any]:
    """A full events row as SELECT * would return it (private columns included)."""
    base = {
        "id": "10000000-0000-4000-8000-0000000000aa",
        "name": "KYUUCON 2026",
        "description": "Artist alley + stamp rally",
        "status": "active",
        "start_date": date(2026, 12, 19),
        "end_date": date(2026, 12, 20),
        "event_time": "10:00 – 18:00 WIB",
        "venue_location": "ICE BSD City",
        "booth_count": 42,
        # Private columns that must be dropped:
        "admin_void_pin": "987654",
        "min_stamp_spend_idr": 20000,
        "hidden_bounty_bonus_idr": 25000,
        "created_by": "20000000-0000-4000-8000-000000000001",
    }
    base.update(over)
    return base


# ----------------------------------------------------------------------------
# Pure serialization / filtering
# ----------------------------------------------------------------------------
def test_public_event_exposes_only_whitelisted_fields() -> None:
    from app.events.routes.public import build_public_events

    [event] = build_public_events([_row()], {})
    dumped = event.model_dump()
    assert set(dumped) == PUBLIC_FIELDS
    assert dumped["date"] == "2026-12-19"
    assert dumped["end_date"] == "2026-12-20"
    assert dumped["time"] == "10:00 – 18:00 WIB"
    assert dumped["location"] == "ICE BSD City"
    assert dumped["booth_count"] == 42
    payload = json.dumps(dumped)
    assert "987654" not in payload, "Void PIN leaked"
    for marker in SECRET_MARKERS:
        assert marker not in payload


def test_drafts_and_archived_events_are_never_listed() -> None:
    from app.events.routes.public import build_public_events

    rows = [
        _row(id="a", status="active"),
        _row(id="d", status="draft"),
        _row(id="x", status="archived"),
    ]
    assert [e.id for e in build_public_events(rows, {})] == ["a"]


@pytest.mark.parametrize(
    ("badge", "label"),
    [
        (None, None),
        (("kyuucon_2026", True), "KYUUCON 2026 Ticket Supported"),
        (("custom_rest", True), "Custom REST API Ticket Supported"),
        (("kyuucon_2026", False), None),  # configured but switched off
        (("mock", True), None),  # internal QA provider is not advertised
    ],
)
def test_ticketing_label(badge: tuple[str, bool] | None, label: str | None) -> None:
    from app.events.routes.public import ticketing_label

    assert ticketing_label(badge) == label


def test_missing_schedule_fields_serialize_as_null() -> None:
    from app.events.routes.public import build_public_events

    [event] = build_public_events(
        [_row(start_date=None, end_date=None, event_time="", venue_location=None, booth_count=None)], {}
    )
    assert (event.date, event.end_date, event.time, event.location, event.booth_count) == (None, None, None, None, 0)


def test_sql_selects_explicit_public_columns_only() -> None:
    from app.events.routes.public import PUBLIC_EVENT_STATUSES, PUBLIC_EVENTS_SQL

    sql = " ".join(PUBLIC_EVENTS_SQL.split())
    assert "SELECT *" not in sql and "e.*" not in sql
    for private in ("admin_void_pin", "tenant_items", "ticket_uids", "transactions", "item_stock"):
        assert private not in sql
    assert PUBLIC_EVENT_STATUSES == ("active",)


def test_route_is_registered_before_event_detail() -> None:
    """/api/events/public must not be swallowed by /api/events/{event_id}."""
    from app.main import app

    paths = list(app.openapi()["paths"])
    assert paths.index("/api/events/public") < paths.index("/api/events/{event_id}")


def test_endpoint_over_http_with_fake_db(monkeypatch: pytest.MonkeyPatch) -> None:
    pytest.importorskip("httpx")
    from fastapi.testclient import TestClient

    from app.database import get_db
    from app.events.routes import public
    from app.main import app

    monkeypatch.setattr(
        public,
        "fetch_public_event_rows",
        lambda conn: [_row(), _row(id="draft-1", status="draft")],
    )
    monkeypatch.setattr(
        public,
        "ticketing_badges",
        lambda conn: {"10000000-0000-4000-8000-0000000000aa": ("kyuucon_2026", True)},
    )
    app.dependency_overrides[get_db] = lambda: object()
    try:
        # No Authorization header: the endpoint is anonymous.
        res = TestClient(app).get("/api/events/public")
    finally:
        app.dependency_overrides.pop(get_db, None)

    assert res.status_code == 200, res.text
    assert res.headers["cache-control"] == "public, max-age=60"
    body = res.json()
    assert [e["id"] for e in body["events"]] == ["10000000-0000-4000-8000-0000000000aa"]
    event = body["events"][0]
    assert set(event) == PUBLIC_FIELDS
    assert event["ticketing_label"] == "KYUUCON 2026 Ticket Supported"
    assert "987654" not in res.text
    for marker in SECRET_MARKERS:
        assert marker not in res.text


# ----------------------------------------------------------------------------
# Against the real schema + seed
# ----------------------------------------------------------------------------
@unittest.skipUnless(
    TEST_DB_URL and "test" in _db_name(TEST_DB_URL).lower(),
    "set RALLYPOS_TEST_DATABASE_URL to a disposable *test* database to run DB tests",
)
class PublicEventsDbTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        import psycopg
        from psycopg.rows import dict_row

        cls.psycopg = psycopg
        cls.dict_row = staticmethod(dict_row)
        with psycopg.connect(TEST_DB_URL, autocommit=True) as conn:
            conn.execute("DROP SCHEMA IF EXISTS public CASCADE")
            conn.execute("CREATE SCHEMA public")
            conn.execute((SQL_DIR / "schema.sql").read_text(encoding="utf-8"))
            conn.execute((SQL_DIR / "seed.sql").read_text(encoding="utf-8"))

    def list_public(self) -> list[dict[str, Any]]:
        from app.events.routes.public import list_public_events
        from fastapi import Response

        with self.psycopg.connect(TEST_DB_URL, row_factory=self.dict_row) as conn:
            return [e.model_dump() for e in list_public_events(Response(), conn).events]

    def statuses(self) -> dict[str, str]:
        with self.psycopg.connect(TEST_DB_URL, row_factory=self.dict_row) as conn:
            return {str(r["id"]): r["status"] for r in conn.execute("SELECT id, status FROM public.events")}

    def test_only_active_events_with_public_fields(self) -> None:
        events = self.list_public()
        statuses = self.statuses()
        self.assertTrue(events, "seed has at least one active event")
        for e in events:
            self.assertEqual(set(e), PUBLIC_FIELDS)
            self.assertEqual(statuses[e["id"]], "active")
            self.assertEqual(e["status"], "active")
        hidden = {i for i, s in statuses.items() if s != "active"}
        self.assertFalse(hidden & {e["id"] for e in events})

    def test_no_void_pin_or_menu_leak(self) -> None:
        with self.psycopg.connect(TEST_DB_URL, row_factory=self.dict_row) as conn:
            pins = [r["admin_void_pin"] for r in conn.execute("SELECT admin_void_pin FROM public.events")]
            item_names = [r["item_name"] for r in conn.execute("SELECT item_name FROM public.tenant_items")]
        payload = json.dumps(self.list_public())
        for pin in pins:
            self.assertNotIn(f'"{pin}"', payload)
        for name in item_names:
            self.assertNotIn(name, payload)

    def test_booth_count_matches_tenant_events(self) -> None:
        with self.psycopg.connect(TEST_DB_URL, row_factory=self.dict_row) as conn:
            counts = {
                str(r["event_id"]): r["n"]
                for r in conn.execute("SELECT event_id, COUNT(*)::INT AS n FROM public.tenant_events GROUP BY 1")
            }
        for e in self.list_public():
            self.assertEqual(e["booth_count"], counts.get(e["id"], 0))
