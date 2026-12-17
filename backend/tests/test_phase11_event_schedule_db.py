"""Event date, time & location (migration 008) against a real PostgreSQL database.

Skipped unless RALLYPOS_TEST_DATABASE_URL points at a DISPOSABLE database whose
name contains "test". Every run drops and recreates its `public` schema, then
loads sql/schema.sql + sql/seed.sql. Never point it at a database you care about.

    $env:RALLYPOS_TEST_DATABASE_URL = "postgresql://postgres:postgres@localhost:5432/rallypos_test"
    python -m pytest tests -q
"""

from __future__ import annotations

import os
import sys
import unittest
from contextlib import contextmanager
from datetime import date
from pathlib import Path
from typing import Any, Iterator

BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

TEST_DB_URL = os.getenv("RALLYPOS_TEST_DATABASE_URL", "").strip()
SQL_DIR = BACKEND_DIR / "sql"
MIGRATION_008 = SQL_DIR / "migrations" / "008_event_schedule_location.sql"

ARCHIVED_EVENT = "10000000-0000-4000-8000-000000000001"
ACTIVE_EVENT = "10000000-0000-4000-8000-000000000002"
ORGANIZER_ID = "20000000-0000-4000-8000-000000000001"


def _db_name(url: str) -> str:
    return url.rsplit("/", 1)[-1].split("?", 1)[0]


def test_schedule_request_validation() -> None:
    """Pure schema checks (no database)."""
    import pytest
    from pydantic import ValidationError

    from app.schemas import CreateEventRequest

    base = {"name": "Schedule Fest", "min_stamp_spend_idr": 20000, "admin_void_pin": "1234"}
    ok = CreateEventRequest.model_validate(
        {
            **base,
            "start_date": "2026-11-14",
            "end_date": "2026-11-15",
            "event_time": "  10:00 –  18:00 WIB ",
            "venue_location": " ICE BSD City,  Hall 5–7 ",
        }
    )
    assert ok.start_date == date(2026, 11, 14)
    assert ok.end_date == date(2026, 11, 15)
    assert ok.event_time == "10:00 – 18:00 WIB"
    assert ok.venue_location == "ICE BSD City, Hall 5–7"

    blank = CreateEventRequest.model_validate(
        {**base, "start_date": "", "end_date": "", "event_time": "  ", "venue_location": ""}
    )
    assert (blank.start_date, blank.end_date, blank.event_time, blank.venue_location) == (None, None, None, None)

    single = CreateEventRequest.model_validate({**base, "start_date": "2026-11-14", "end_date": "2026-11-14"})
    assert single.end_date is None, "same-day end date is stored as a single-day event"

    with pytest.raises(ValidationError, match="before the start date"):
        CreateEventRequest.model_validate({**base, "start_date": "2026-11-15", "end_date": "2026-11-14"})
    with pytest.raises(ValidationError, match="start date before"):
        CreateEventRequest.model_validate({**base, "end_date": "2026-11-14"})
    with pytest.raises(ValidationError, match="at most 60"):
        CreateEventRequest.model_validate({**base, "event_time": "x" * 61})
    with pytest.raises(ValidationError, match="at most 160"):
        CreateEventRequest.model_validate({**base, "venue_location": "x" * 161})


@unittest.skipUnless(
    TEST_DB_URL and "test" in _db_name(TEST_DB_URL).lower(),
    "set RALLYPOS_TEST_DATABASE_URL to a disposable *test* database to run DB tests",
)
class EventScheduleDbTests(unittest.TestCase):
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

    @contextmanager
    def request_conn(self) -> Iterator[Any]:
        conn = self.psycopg.connect(TEST_DB_URL, row_factory=self.dict_row, autocommit=False)
        try:
            yield conn
            conn.commit()
        except BaseException:
            conn.rollback()
            raise
        finally:
            conn.close()

    def run_sql(self, sql: str, params: tuple[Any, ...] = ()) -> None:
        with self.psycopg.connect(TEST_DB_URL, autocommit=True) as conn:
            conn.execute(sql, params or None)

    def query_one(self, sql: str, params: tuple[Any, ...] = ()) -> dict[str, Any]:
        with self.request_conn() as conn:
            row = conn.execute(sql, params).fetchone()
        assert row is not None
        return row

    def organizer(self) -> dict[str, Any]:
        from app.identity.users_repo import find_by_id

        with self.request_conn() as conn:
            user = find_by_id(conn, ORGANIZER_ID)
        assert user is not None
        return user

    def create(self, **body: Any):
        from app.events.routes.organizer import create_event
        from app.schemas import CreateEventRequest

        payload = CreateEventRequest.model_validate(
            {"min_stamp_spend_idr": 20000, "admin_void_pin": "1234", **body}
        )
        with self.request_conn() as conn:
            return create_event(payload, self.organizer(), conn).event

    def update(self, event_id: str, **body: Any):
        from app.events.routes.organizer import update_event
        from app.schemas import UpdateEventRequest

        with self.request_conn() as conn:
            return update_event(event_id, UpdateEventRequest.model_validate(body), self.organizer(), conn).event

    def test_seed_events_carry_schedule_and_venue(self) -> None:
        from app.schemas import EventOut

        active = EventOut.model_validate(
            self.query_one("SELECT * FROM public.events WHERE id = %s", (ACTIVE_EVENT,))
        )
        self.assertEqual((active.start_date, active.end_date), ("2026-12-05", "2026-12-06"))
        self.assertEqual(active.event_time, "10:00 – 18:00 WIB")
        self.assertEqual(active.venue_location, "ICE BSD City, Hall 5–7, Tangerang")
        archived = EventOut.model_validate(
            self.query_one("SELECT * FROM public.events WHERE id = %s", (ARCHIVED_EVENT,))
        )
        self.assertEqual((archived.start_date, archived.end_date), ("2024-11-16", "2024-11-17"))
        self.assertEqual(archived.venue_location, "JIExpo Kemayoran, Hall C, Jakarta")

    def test_create_event_with_and_without_schedule(self) -> None:
        full = self.create(
            name="Schedule Fest",
            start_date="2026-11-14",
            end_date="2026-11-15",
            event_time="10:00 – 18:00 WIB",
            venue_location="ICE BSD City, Hall 5–7",
        )
        self.assertEqual(full.status, "draft")
        self.assertEqual((full.start_date, full.end_date), ("2026-11-14", "2026-11-15"))
        self.assertEqual(full.event_time, "10:00 – 18:00 WIB")
        self.assertEqual(full.venue_location, "ICE BSD City, Hall 5–7")

        bare = self.create(name="No Schedule Fest")
        self.assertEqual(
            (bare.start_date, bare.end_date, bare.event_time, bare.venue_location), (None, None, None, None)
        )

    def test_update_sets_and_clears_schedule_fields(self) -> None:
        from fastapi import HTTPException

        ev = self.create(name="Editable Fest", start_date="2026-10-01", venue_location="Old Hall")
        updated = self.update(ev.id, end_date="2026-10-03", event_time="09:00 – 17:00 WIB")
        self.assertEqual((updated.start_date, updated.end_date), ("2026-10-01", "2026-10-03"))
        self.assertEqual(updated.venue_location, "Old Hall", "unsent fields stay unchanged")

        cleared = self.update(ev.id, venue_location="", event_time=None)
        self.assertIsNone(cleared.venue_location)
        self.assertIsNone(cleared.event_time)
        self.assertEqual(cleared.end_date, "2026-10-03")

        with self.assertRaises(HTTPException) as ctx:
            self.update(ev.id, end_date="2026-09-30")
        self.assertEqual(ctx.exception.status_code, 422)

        # Meetup-location edits keep working alongside the new fields.
        moved = self.update(ev.id, meetup_locations=["Main Stage", "Food Court"])
        self.assertEqual(moved.meetup_locations, ["Main Stage", "Food Court"])
        self.assertEqual(moved.start_date, "2026-10-01")

    def test_migration_008_backfills_only_nulls_and_is_idempotent(self) -> None:
        sql = MIGRATION_008.read_text(encoding="utf-8")
        self.addCleanup(
            self.run_sql,
            "UPDATE public.events SET venue_location = 'ICE BSD City, Hall 5–7, Tangerang', "
            "event_time = '10:00 – 18:00 WIB' WHERE id = %s",
            (ACTIVE_EVENT,),
        )
        # An organizer-set venue must survive; a missing time gets the sample value.
        self.run_sql(
            "UPDATE public.events SET venue_location = 'Custom Hall', event_time = NULL WHERE id = %s",
            (ACTIVE_EVENT,),
        )
        self.run_sql(
            """
            INSERT INTO public.events (id, name, status, admin_void_pin)
            VALUES ('10000000-0000-4000-8000-0000000000aa', 'kyuufest', 'active', '4321')
            ON CONFLICT (id) DO NOTHING
            """
        )
        self.run_sql(sql)
        self.run_sql(sql)

        active = self.query_one("SELECT * FROM public.events WHERE id = %s", (ACTIVE_EVENT,))
        self.assertEqual(active["venue_location"], "Custom Hall")
        self.assertEqual(active["event_time"], "10:00 – 18:00 WIB")
        kyuu = self.query_one("SELECT * FROM public.events WHERE id = '10000000-0000-4000-8000-0000000000aa'")
        self.assertEqual((kyuu["start_date"], kyuu["end_date"]), (date(2026, 12, 12), date(2026, 12, 13)))
        self.assertEqual(kyuu["venue_location"], "Smesco Convention Hall, Jakarta")

        with self.assertRaises(self.psycopg.errors.CheckViolation):
            self.run_sql(
                "UPDATE public.events SET start_date = '2026-12-10', end_date = '2026-12-01' WHERE id = %s",
                (ACTIVE_EVENT,),
            )


if __name__ == "__main__":
    unittest.main()
