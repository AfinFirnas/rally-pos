"""Phase 15: 3rd-party ticketing API inside "Create New Event" (real PostgreSQL).

POST /api/organizer/events accepts an optional `ticketing_verification`
config (same validation as PUT /api/admin/events/{id}/ticketing-config) and
saves the event and the config in ONE transaction. Also covers the pre-save
"Test Connection" endpoint and the provider badge on the events list.

Skipped unless RALLYPOS_TEST_DATABASE_URL points at a DISPOSABLE *test* database.
"""

from __future__ import annotations

import os
import sys
import unittest
import uuid
from contextlib import contextmanager
from pathlib import Path
from typing import Any, Iterator
from unittest import mock

BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

TEST_DB_URL = os.getenv("RALLYPOS_TEST_DATABASE_URL", "").strip()
SQL_DIR = BACKEND_DIR / "sql"
ORGANIZER_ID = "20000000-0000-4000-8000-000000000001"
MASTER_KEY = "phase15-test-master-passphrase-for-ticketing"
API_KEY = "kyk_phase15_KEY_0123456789abcdef"
ACCEPTED = ["kyuucon-presale-day1", "kyuucon-presale-day2", "kyuucon-presale-2day"]

CUSTOM_ADAPTER = {
    "method": "POST",
    "headers": {"Authorization": "Bearer {api_key}"},
    "body_template": {"ticketCode": "{ticket_code}"},
    "response_mapping": {
        "valid": "data.valid",
        "ticket_status": "data.status",
        "holder_name": "data.holder.name",
        "event_id": "data.event.id",
    },
    "status_rules": {
        "paid_values": ["PAID"],
        "unpaid_values": ["UNPAID"],
        "inactive_values": ["REFUNDED"],
    },
}


def _db_name(url: str) -> str:
    return url.rsplit("/", 1)[-1].split("?", 1)[0]


async def public_resolver(host: str, port: int) -> list[str]:
    return ["93.184.215.14"]


@unittest.skipUnless(
    TEST_DB_URL and "test" in _db_name(TEST_DB_URL).lower(),
    "set RALLYPOS_TEST_DATABASE_URL to a disposable *test* database to run DB tests",
)
class Phase15EventTicketingDbTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        import psycopg
        from psycopg.rows import dict_row

        from app.services.ticketing import service as service_mod

        cls.psycopg = psycopg
        cls.dict_row = staticmethod(dict_row)
        with psycopg.connect(TEST_DB_URL, autocommit=True) as conn:
            conn.execute("DROP SCHEMA IF EXISTS public CASCADE")
            conn.execute("CREATE SCHEMA public")
            conn.execute((SQL_DIR / "schema.sql").read_text(encoding="utf-8"))
            conn.execute((SQL_DIR / "seed.sql").read_text(encoding="utf-8"))
        cls._env = mock.patch.dict(os.environ, {"TICKETING_MASTER_KEY": MASTER_KEY})
        cls._env.start()
        service_mod.set_connection_factory(lambda: psycopg.connect(TEST_DB_URL, row_factory=dict_row))
        cls._old_resolver = service_mod.verification_service.resolver
        service_mod.verification_service.resolver = public_resolver

    @classmethod
    def tearDownClass(cls) -> None:
        from app.services.ticketing import service as service_mod

        service_mod.set_connection_factory(None)
        service_mod.verification_service.resolver = cls._old_resolver
        cls._env.stop()

    # ------------------------------------------------------------------ helpers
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

    def query_one(self, sql: str, params: tuple[Any, ...] = ()) -> dict[str, Any] | None:
        with self.request_conn() as conn:
            return conn.execute(sql, params).fetchone()

    def organizer(self) -> dict[str, Any]:
        from app.identity.users_repo import find_by_id

        with self.request_conn() as conn:
            user = find_by_id(conn, ORGANIZER_ID)
        assert user is not None
        return user

    def create(self, ticketing: dict[str, Any] | None, name: str | None = None):
        from app.events.routes.organizer import create_event
        from app.schemas import CreateEventRequest

        payload = CreateEventRequest.model_validate(
            {
                "name": name or f"P15 Event {uuid.uuid4().hex[:6]}",
                "min_stamp_spend_idr": 20000,
                "admin_void_pin": "1234",
                "ticketing_verification": ticketing,
            }
        )
        with self.request_conn() as conn:
            return create_event(payload, self.organizer(), conn).event

    def config_view(self, event_id: str):
        from app.events.routes.ticketing import get_ticketing_config

        with self.request_conn() as conn:
            return get_ticketing_config(event_id, self.organizer(), conn)

    def event_count(self, name: str) -> int:
        return self.query_one("SELECT COUNT(*) AS n FROM public.events WHERE name = %s", (name,))["n"]

    def assert_http(self, status: int, fn, *args: Any, **kwargs: Any) -> str:
        from fastapi import HTTPException

        with self.assertRaises(HTTPException) as ctx:
            fn(*args, **kwargs)
        self.assertEqual(ctx.exception.status_code, status, ctx.exception.detail)
        return str(ctx.exception.detail)

    def bootstrap_event(self, event_id: str):
        from app.events.routes.directory import list_events_bootstrap

        with self.request_conn() as conn:
            res = list_events_bootstrap(viewer=self.organizer(), conn=conn, event_id=None)
        return next(e for e in res.events if e.id == event_id)

    # -------------------------------------------------------------------- tests
    def test_none_creates_plain_event(self) -> None:
        event = self.create(None)
        self.assertIsNone(event.ticketing_provider_type)
        self.assertIsNone(
            self.query_one("SELECT 1 FROM public.event_ticketing_configs WHERE event_id = %s", (event.id,))
        )
        view = self.config_view(event.id)
        self.assertFalse(view.enabled)
        self.assertIsNone(self.bootstrap_event(event.id).ticketing_provider_type)

    def test_kyuucon_config_saved_with_event_and_encrypted(self) -> None:
        event = self.create(
            {
                "enabled": True,
                "provider_type": "kyuucon_2026",
                "endpoint_url": "",
                "api_key": API_KEY,
                "hmac_enabled": True,
                "signing_secret": "phase15-signing-secret",
                "accepted_event_ids": ACCEPTED,
                "requested_fields": ["holder.name"],
            }
        )
        self.assertEqual(event.status, "draft")
        self.assertEqual(event.ticketing_provider_type, "kyuucon_2026")
        self.assertTrue(event.ticketing_enabled)
        row = self.query_one("SELECT * FROM public.event_ticketing_configs WHERE event_id = %s", (event.id,))
        self.assertNotIn(API_KEY, str(row))  # encrypted at rest
        view = self.config_view(event.id)
        self.assertTrue(view.enabled)
        self.assertEqual(view.provider_type, "kyuucon_2026")
        self.assertEqual(view.endpoint_url, "https://kyuucon-api.jagadsaga.group/v1/external/tickets/lookup")
        self.assertEqual(view.accepted_event_ids, ACCEPTED)
        self.assertTrue(view.has_api_key)
        self.assertEqual(view.api_key_hint, "••••cdef")
        self.assertTrue(view.hmac_enabled and view.has_signing_secret)
        self.assertEqual(view.requested_fields, ["holder.name"])
        self.assertEqual(self.bootstrap_event(event.id).ticketing_provider_type, "kyuucon_2026")

    def test_kyuucon_with_env_var_key(self) -> None:
        with mock.patch.dict(os.environ, {"KYUUCON_API_KEY": API_KEY}):
            event = self.create(
                {"enabled": True, "provider_type": "kyuucon_2026", "secret_env_key": "KYUUCON_API_KEY"}
            )
            view = self.config_view(event.id)
        self.assertEqual(view.api_key_source, "env")
        self.assertEqual(view.secret_env_key, "KYUUCON_API_KEY")

    def test_custom_rest_config_saved(self) -> None:
        event = self.create(
            {
                "enabled": True,
                "provider_type": "custom_rest",
                "endpoint_url": "https://tickets.example.com/v2/lookup",
                "api_key": "custom-key-123456",
                "custom_adapter_config": CUSTOM_ADAPTER,
            }
        )
        self.assertEqual(event.ticketing_provider_type, "custom_rest")
        view = self.config_view(event.id)
        self.assertEqual(view.endpoint_url, "https://tickets.example.com/v2/lookup")
        self.assertEqual(view.custom_adapter_config["response_mapping"]["holder_name"], "data.holder.name")

    def test_mock_config_saved_without_key(self) -> None:
        event = self.create({"enabled": True, "provider_type": "mock"})
        view = self.config_view(event.id)
        self.assertEqual((view.provider_type, view.enabled, view.has_api_key), ("mock", True, False))

    def test_invalid_configs_roll_back_event_creation(self) -> None:
        cases = [
            ({"enabled": True, "provider_type": "kyuucon_2026", "endpoint_url": "http://kyuucon-api.jagadsaga.group/x",
              "api_key": API_KEY}, "https"),
            ({"enabled": True, "provider_type": "custom_rest", "endpoint_url": "https://10.0.0.5/lookup",
              "api_key": "k-123456789", "custom_adapter_config": CUSTOM_ADAPTER}, ""),
            ({"enabled": True, "provider_type": "custom_rest", "endpoint_url": "https://169.254.169.254/latest",
              "api_key": "k-123456789", "custom_adapter_config": CUSTOM_ADAPTER}, ""),
            ({"enabled": True, "provider_type": "kyuucon_2026"}, "API key"),
            ({"enabled": True, "provider_type": "kyuucon_2026", "api_key": API_KEY, "hmac_enabled": True},
             "signing secret"),
            ({"enabled": True, "provider_type": "custom_rest", "endpoint_url": "https://tickets.example.com/x",
              "api_key": "k-123456789", "custom_adapter_config": {**CUSTOM_ADAPTER, "headers": {"X-Code": "{ticket_code}"}}}, "custom adapter"),
        ]
        for config, expect in cases:
            name = f"P15 Rollback {uuid.uuid4().hex[:6]}"
            with self.subTest(config=config):
                detail = self.assert_http(422, self.create, config, name)
                if expect:
                    self.assertIn(expect.lower(), detail.lower())
                self.assertEqual(self.event_count(name), 0)

    def test_db_failure_while_saving_config_rolls_back_event(self) -> None:
        from fastapi import HTTPException

        from app.events.routes import organizer as admin

        name = f"P15 Atomic {uuid.uuid4().hex[:6]}"
        with mock.patch.object(
            admin, "insert_new_event_config", side_effect=HTTPException(status_code=422, detail="boom")
        ):
            self.assert_http(422, self.create, {"enabled": True, "provider_type": "mock"}, name)
        self.assertEqual(self.event_count(name), 0)

    def test_bad_ticketing_payload_is_pydantic_422(self) -> None:
        from pydantic import ValidationError

        from app.schemas import CreateEventRequest

        with self.assertRaises(ValidationError):
            CreateEventRequest.model_validate(
                {
                    "name": "Bad",
                    "min_stamp_spend_idr": 0,
                    "admin_void_pin": "1234",
                    "ticketing_verification": {"provider_type": "eventbrite"},
                }
            )

    def test_presave_test_connection_without_event(self) -> None:
        from app.events.routes.ticketing import test_presave_ticketing_config
        from app.schemas import TicketingPresaveTestRequest

        before = self.query_one("SELECT COUNT(*) AS n FROM public.ticket_verification_logs")["n"]
        ok = test_presave_ticketing_config(
            TicketingPresaveTestRequest.model_validate(
                {"ticket_code": "KYC26-VALID-0001", "config": {"enabled": True, "provider_type": "mock"}}
            ),
            self.organizer(),
        )
        self.assertTrue(ok.valid)
        self.assertEqual(ok.status, "VALID")
        self.assertEqual(ok.holder_name, "Akira Kazama")
        self.assertFalse(ok.tested_saved_config)
        bad = test_presave_ticketing_config(
            TicketingPresaveTestRequest.model_validate(
                {"ticket_code": "KYC26-UNPAID-0003", "config": {"enabled": True, "provider_type": "mock"}}
            ),
            self.organizer(),
        )
        self.assertFalse(bad.valid)
        after = self.query_one("SELECT COUNT(*) AS n FROM public.ticket_verification_logs")["n"]
        self.assertEqual(before, after)  # nothing recorded for a draft config
        # Same SSRF guard as saving.
        self.assert_http(
            422,
            test_presave_ticketing_config,
            TicketingPresaveTestRequest.model_validate(
                {
                    "ticket_code": "X-1",
                    "config": {"provider_type": "custom_rest", "endpoint_url": "https://127.0.0.1/x",
                               "custom_adapter_config": CUSTOM_ADAPTER},
                }
            ),
            self.organizer(),
        )


if __name__ == "__main__":
    unittest.main()
