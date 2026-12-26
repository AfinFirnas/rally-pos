"""Void PINs are encrypted in the database: how they are stored, shown to
organizers and checked on a void, and the one-time script for older rows."""

from __future__ import annotations

import contextlib
import dataclasses
import importlib.util
import io
import os
import unittest
from pathlib import Path
from typing import Any
from unittest import mock

from app.config import settings
from app.events.void_pin_storage import (
    ENCRYPTED_PREFIX,
    VoidPinUnreadable,
    decrypt_void_pin,
    encrypt_void_pin,
    is_encrypted,
    void_pin_for_organizer,
)
from app.services.ticketing.crypto import SecretDecryptError, SecretStoreUnavailable, decrypt_secret
from live_db import ACTIVE_EVENT, ARCHIVED_EVENT, KITSUNE, ORGANIZER, TEST_DB_URL, VOID_PIN, LiveDbCase

EVENT = f"/api/organizer/events/{ACTIVE_EVENT}"
ARCHIVED_PIN = "882024"  # seed.sql
NEW_PIN = "482913"
KEY = "unit-test-master-passphrase-0123456789"
OTHER_KEY = "another-master-passphrase-0123456789ab"
SCRIPT = Path(__file__).resolve().parents[1] / "scripts" / "encrypt_void_pins.py"


def server(key: str = KEY, app_env: str = "production") -> Any:
    """Patch: what this server's environment says. Both are read on every call."""
    return mock.patch.dict(os.environ, {"TICKETING_MASTER_KEY": key, "APP_ENV": app_env})


class StorageTests(unittest.TestCase):
    def test_round_trip(self) -> None:
        with server():
            first, second = encrypt_void_pin(NEW_PIN), encrypt_void_pin(NEW_PIN)
            self.assertTrue(first.startswith(ENCRYPTED_PREFIX))
            self.assertNotIn(NEW_PIN, first)
            self.assertNotEqual(first, second)  # equal PINs can't be spotted
            self.assertEqual({decrypt_void_pin(first), decrypt_void_pin(second)}, {NEW_PIN})

    def test_a_plain_pin_from_before_still_reads(self) -> None:
        with server(key=""):
            self.assertFalse(is_encrypted(VOID_PIN))
            self.assertEqual(decrypt_void_pin(VOID_PIN), VOID_PIN)

    def test_key_rotation(self) -> None:
        with server():
            stored = encrypt_void_pin(NEW_PIN)
        with server(f"{OTHER_KEY}, {KEY}"):
            self.assertEqual(decrypt_void_pin(stored), NEW_PIN)
            newer = encrypt_void_pin(NEW_PIN)
        with server(OTHER_KEY):
            self.assertEqual(decrypt_void_pin(newer), NEW_PIN)
            with self.assertRaises(VoidPinUnreadable):
                decrypt_void_pin(stored)
            self.assertEqual(void_pin_for_organizer(stored), "")

    def test_a_changed_value_does_not_read(self) -> None:
        with server():
            stored = encrypt_void_pin(NEW_PIN)
            for broken in (ENCRYPTED_PREFIX, ENCRYPTED_PREFIX + "é", stored[:-4], stored[:20] + "A" + stored[21:]):
                with self.subTest(broken=broken), self.assertRaises(VoidPinUnreadable):
                    decrypt_void_pin(broken)

    def test_without_a_key_only_development_works(self) -> None:
        for app_env in ("production", "staging", ""):
            with self.subTest(app_env=app_env), server("", app_env), self.assertRaises(SecretStoreUnavailable):
                encrypt_void_pin(NEW_PIN)
        with server("", "development"):
            stored = encrypt_void_pin(NEW_PIN)
        with server(KEY, "development"):  # a key added later
            self.assertEqual(decrypt_void_pin(stored), NEW_PIN)
        with server(), self.assertRaises(VoidPinUnreadable):
            decrypt_void_pin(stored)  # the public key opens nothing in production

    def test_pins_and_ticketing_secrets_use_different_keys(self) -> None:
        with server():
            token = encrypt_void_pin(NEW_PIN).removeprefix(ENCRYPTED_PREFIX)
            with self.assertRaises(SecretDecryptError):
                decrypt_secret(token)

    def test_ticketing_secrets_saved_before_still_open(self) -> None:
        saved = {
            KEY: "gAAAAABrL_vT9zA0-q3EfNQ3jKYv7brMfHAS3Z8_-OSaiBYKIGSYZtxAg7WMS-Cewrv4dimVWYhFmDucAQWMNq-"
                 "YGKJxmDTAW2p0k306fz5JDijlAp1qUwo=",
            "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=":
                "gAAAAABrL_vTFIvSsiDHRFjmngE36utaO8q0R4gZF9hL6OboAvv2T-1xxnUdQyZ71EpGfpeXbOZ41Qx0W4odCMCeqPpavg-"
                "TlBHU8QnlEQpUJYD7nzG_Tn8=",
        }
        for key, token in saved.items():
            with self.subTest(key=key), server(key):
                self.assertEqual(decrypt_secret(token), "api-key-from-before")


class PinDbCase(LiveDbCase):
    def stored(self, event_id: str = ACTIVE_EVENT) -> str:
        return self.sql("SELECT admin_void_pin FROM public.events WHERE id = %s", (event_id,))[0]["admin_void_pin"]

    def seen_by(self, user: str | None, event_id: str = ACTIVE_EVENT) -> dict[str, Any]:
        return next(e for e in self.call("GET", "/api/events", user)["events"] if e["id"] == event_id)

    def new_sale(self) -> str:
        return self.sale(self.newcomer().qr, 25_000)["transaction"]["id"]

    def void(self, pin: str | None, status: int = 200, user: str = KITSUNE, sale: str | None = None) -> Any:
        body = {"transaction_id": sale or self.new_sale(), "admin_void_pin": pin}
        return self.call("POST", "/api/pos/reverse", user, status, json=body)


class StoredPinTests(PinDbCase):
    def test_new_and_changed_pins_are_stored_encrypted(self) -> None:
        with server():
            body = {"name": "Vault Fest", "min_stamp_spend_idr": 20_000, "admin_void_pin": " 4321 "}
            created = self.call("POST", "/api/organizer/events", ORGANIZER, 201, json=body)["event"]
            edited = self.call("PATCH", EVENT, ORGANIZER, json={"global_void_pin": NEW_PIN})["event"]
            for event, pin in ((created, "4321"), (edited, NEW_PIN)):
                self.assertEqual((event["admin_void_pin"], event["has_void_pin"]), (pin, True))
                stored = self.stored(event["id"])
                self.assertTrue(is_encrypted(stored))
                self.assertNotIn(pin, stored)
                self.assertEqual(decrypt_void_pin(stored), pin)

    def test_every_answer_has_the_pin_for_organizers_only(self) -> None:
        with server():
            self.call("PATCH", EVENT, ORGANIZER, json={"global_void_pin": NEW_PIN})
            asks = (
                ("PATCH", EVENT, {"title": "Renamed"}), ("PATCH", EVENT, {}),
                ("PATCH", f"{EVENT}/status", {"status": "active"}),
                ("GET", "/api/events", None), ("GET", f"/api/events/{ACTIVE_EVENT}", None),
            )
            for method, path, body in asks:
                with self.subTest(path=path, body=body):
                    kwargs = {} if body is None else {"json": body}
                    answer = self.send(method, path, ORGANIZER, **kwargs)
                    self.assertEqual(answer.status_code, 200, answer.text)
                    self.assertIn(NEW_PIN, answer.text)
                    self.assertNotIn(ENCRYPTED_PREFIX, answer.text)
            for user in (KITSUNE, self.newcomer().id, None):
                text = self.send("GET", "/api/events", user).text
                self.assertNotIn(NEW_PIN, text)
                self.assertNotIn(ENCRYPTED_PREFIX, text)

    def test_voids_check_the_encrypted_pin(self) -> None:
        with server():
            self.void(VOID_PIN)  # still plain text, from seed.sql
            self.call("PATCH", EVENT, ORGANIZER, json={"global_void_pin": NEW_PIN})
            self.void(VOID_PIN, 403)
            self.void(self.stored(), 422)  # longer than any PIN
            self.void(NEW_PIN)

    def test_an_unreadable_pin_asks_for_a_new_one(self) -> None:
        with server(OTHER_KEY):
            self.sql("UPDATE public.events SET admin_void_pin = %s WHERE id = %s",
                     (encrypt_void_pin(NEW_PIN), ACTIVE_EVENT))
        with server():
            seen = self.seen_by(ORGANIZER)
            self.assertEqual((seen["admin_void_pin"], seen["has_void_pin"]), ("", False))
            sale = self.new_sale()
            for _ in range(7):  # not a wrong guess: never the lockout
                self.assertEqual(self.void(NEW_PIN, 503, sale=sale)["code"], "VOID_PIN_UNREADABLE")
            self.void(None, user=ORGANIZER)  # organizers void without a PIN
            self.call("PATCH", EVENT, ORGANIZER, json={"global_void_pin": "7777"})
            self.void("7777", sale=sale)

    def test_without_a_key_a_pin_is_refused_not_saved_as_plain_text(self) -> None:
        with server(key=""):
            before = self.sql("SELECT * FROM public.events ORDER BY id")
            body = {"name": "No Key Fest", "min_stamp_spend_idr": 20_000, "admin_void_pin": NEW_PIN}
            for method, path, changes in (
                ("POST", "/api/organizer/events", body),
                ("PATCH", EVENT, {"title": "Not saved", "global_void_pin": NEW_PIN}),
            ):
                answer = self.call(method, path, ORGANIZER, 503, json=changes)
                self.assertEqual(answer["code"], "VOID_PIN_KEY_MISSING")
                self.assertNotIn(NEW_PIN, str(answer))
            self.assertEqual(self.sql("SELECT * FROM public.events ORDER BY id"), before)
            self.call("PATCH", EVENT, ORGANIZER, json={"title": "Other edits still work"})


class EncryptScriptTests(PinDbCase):
    def run_script(self, *args: str, expect: int = 0) -> str:
        spec = importlib.util.spec_from_file_location("encrypt_void_pins", SCRIPT)
        script = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(script)
        out = io.StringIO()
        with (
            mock.patch.object(script, "settings", dataclasses.replace(settings, database_url=TEST_DB_URL)),
            contextlib.redirect_stdout(out), contextlib.redirect_stderr(out),
        ):
            self.assertEqual(script.main(list(args)), expect, out.getvalue())
        return out.getvalue()

    def pins(self) -> list[str]:
        return [self.stored(ACTIVE_EVENT), self.stored(ARCHIVED_EVENT)]

    def test_it_only_reports_unless_told_to_apply(self) -> None:
        with server():
            text = self.run_script()
        self.assertIn("Plain-text PINs: 2.", text)
        self.assertIn("--apply to encrypt 2", text)
        self.assertEqual(self.pins(), [VOID_PIN, ARCHIVED_PIN])

    def test_apply_keeps_every_pin_working(self) -> None:
        with server():
            text = self.run_script("--apply")
            self.assertIn("Done: 2 encrypted.", text)
            self.assertIn("old default PIN, set a new one in Edit Event: Comifuro Demo", text)
            self.assertNotIn(ARCHIVED_PIN, text)
            stored = self.pins()
            self.assertTrue(all(map(is_encrypted, stored)))
            self.assertEqual([decrypt_void_pin(pin) for pin in stored], [VOID_PIN, ARCHIVED_PIN])
            self.assertEqual(self.seen_by(ORGANIZER)["admin_void_pin"], VOID_PIN)
            self.void("000000", 403)
            self.void(VOID_PIN)

            self.assertIn("Nothing to do.", self.run_script("--apply"))
            self.assertEqual(self.pins(), stored)

    def test_it_needs_a_real_key(self) -> None:
        for key, app_env in (("", "production"), ("", "development"), ("too short", "production")):
            with self.subTest(key=key, app_env=app_env), server(key, app_env):
                self.assertIn("nothing was changed", self.run_script("--apply", expect=1))
        self.assertEqual(self.pins(), [VOID_PIN, ARCHIVED_PIN])

    def test_another_key_in_use_stops_it(self) -> None:
        with server(OTHER_KEY):
            self.sql("UPDATE public.events SET admin_void_pin = %s WHERE id = %s",
                     (encrypt_void_pin(NEW_PIN), ACTIVE_EVENT))
        before = self.pins()
        with server():
            self.assertIn("Comifuro Demo", self.run_script("--apply", expect=1))
        self.assertEqual(self.pins(), before)


if __name__ == "__main__":
    unittest.main()
