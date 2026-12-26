"""Phase 23 over HTTP on a real database: the Floor Traffic Radar, password
reset by email, the POS visitor search, and migration 020."""

from __future__ import annotations

import asyncio
import logging
import uuid
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
from typing import Any
from unittest import mock

from app import limits, rate_limit
from app.identity import email_otp
from app.identity.passwords import hash_password
from app.identity.tokens import create_access_token
from app.services import email_service
from live_db import (
    ACTIVE_EVENT, KITSUNE, KITSUNE_BOOTH, ORGANIZER, PIXEL_BOOTH, PIXEL_NEKO, SQL_DIR, TEST_DB_URL, LiveDbCase,
)

MIGRATION_020 = SQL_DIR / "migrations" / "020_phase23_password_reset_otp.sql"
LOGIN, REGISTER = "/api/auth/login", "/api/auth/register"
FORGOT, RESET = "/api/auth/forgot-password", "/api/auth/reset-password"
VERIFY, RESEND = "/api/auth/verify-email-otp", "/api/auth/resend-email-otp"
OLD, NEW = "old-password-1", "new-password-2"
GENERIC = "If an account exists for that email, we sent a 6-digit reset code."


def other_than(code: str) -> str:
    return f"{(int(code) + 1) % 1_000_000:06d}"


class FloorTrafficTests(LiveDbCase):
    def new_event(self) -> str:
        event_id = str(uuid.uuid4())
        self.sql(
            "INSERT INTO public.events (id, name, status, admin_void_pin) VALUES (%s, 'Empty Hall', 'active', '482913')",
            (event_id,),
        )
        return event_id

    def register_booth(self, event_id: str, number: str, brand: str, owner: str) -> str:
        brand_id, booth_id = str(uuid.uuid4()), str(uuid.uuid4())
        self.sql("INSERT INTO public.tenants (id, owner_user_id, brand_name) VALUES (%s, %s, %s)", (brand_id, owner, brand))
        self.sql(
            "INSERT INTO public.tenant_events (id, event_id, tenant_id, booth_number) VALUES (%s, %s, %s, %s)",
            (booth_id, event_id, brand_id, number),
        )
        return booth_id

    def radar(self, event_id: str = ACTIVE_EVENT) -> list[dict[str, Any]]:
        return self.call("GET", f"/api/organizer/events/{event_id}/floor-traffic", ORGANIZER)["booths"]

    def test_a_new_booth_without_sales_is_on_the_radar(self) -> None:
        event_id = self.new_event()
        self.assertEqual(self.radar(event_id), [])  # no booth is registered at all
        booth = self.register_booth(event_id, "B-01", "RetaLOL", self.newcomer().id)
        (row,) = self.radar(event_id)
        self.assertEqual((row["tenant_event_id"], row["booth_number"], row["brand_name"]), (booth, "B-01", "RetaLOL"))
        self.assertEqual((row["order_count"], row["unique_buyers"], row["total_revenue_idr"]), (0, 0, 0))
        self.assertIsNone(row["last_sale_at"])
        self.assertFalse(row["is_organizer_booth"])

    def test_an_organizers_own_booth_is_shown_and_marked(self) -> None:
        event_id = self.new_event()
        self.register_booth(event_id, "HQ-1", "Head Office", ORGANIZER)
        (row,) = self.radar(event_id)
        self.assertEqual((row["brand_name"], row["is_organizer_booth"]), ("Head Office", True))

    def test_only_confirmed_sales_count_and_a_voided_booth_stays(self) -> None:
        booth = self.register_booth(ACTIVE_EVENT, "Z-99", "Voided Only", self.newcomer().id)
        sold = self.sale(None, 40_000, booth=booth)
        row = next(r for r in self.radar() if r["tenant_event_id"] == booth)
        self.assertEqual((row["order_count"], row["unique_buyers"], row["total_revenue_idr"]), (1, 0, 40_000))
        self.assertIsNotNone(row["last_sale_at"])

        self.void(sold["transaction"]["id"], user=ORGANIZER)
        row = next(r for r in self.radar() if r["tenant_event_id"] == booth)
        self.assertEqual((row["order_count"], row["total_revenue_idr"], row["last_sale_at"]), (0, 0, None))

    def test_every_booth_once_coldest_first_and_right(self) -> None:
        cold = self.register_booth(ACTIVE_EVENT, "Z-98", "Still Cold", self.newcomer().id)
        rows = self.radar()
        registered = {str(r["id"]) for r in self.sql(
            "SELECT id FROM public.tenant_events WHERE event_id = %s", (ACTIVE_EVENT,))}
        self.assertEqual(len(rows), len(registered))
        self.assertEqual({r["tenant_event_id"] for r in rows}, registered)
        self.assertEqual(rows[0]["tenant_event_id"], cold)
        order = [(r["unique_buyers"], r["order_count"], r["total_revenue_idr"]) for r in rows]
        self.assertEqual(order, sorted(order))
        for row in rows:
            (count,) = self.sql(
                """SELECT COUNT(*) AS n, COALESCE(SUM(actual_amount_idr), 0) AS idr FROM public.transactions
                   WHERE tenant_event_id = %s AND status = 'completed'""", (row["tenant_event_id"],))
            self.assertEqual((row["order_count"], row["total_revenue_idr"]), (count["n"], count["idr"]))

    def test_the_radar_is_for_organizers(self) -> None:
        path = f"/api/organizer/events/{ACTIVE_EVENT}/floor-traffic"
        self.call("GET", path, None, 401)
        self.call("GET", path, KITSUNE, 403)
        for event_id in (str(uuid.uuid4()), "not-an-id"):
            self.call("GET", f"/api/organizer/events/{event_id}/floor-traffic", ORGANIZER, 404)


class PasswordResetTests(LiveDbCase):
    def setUp(self) -> None:
        super().setUp()
        self.resets: list[tuple[str, str]] = []
        self.verifications: list[tuple[str, str]] = []
        self.email_works = True

        def mailbox(inbox: list[tuple[str, str]]) -> Any:
            async def deliver(*, to: str, code: str, expires_in_minutes: int) -> None:
                if not self.email_works:
                    raise email_service.EmailDeliveryError("SMTPAuthenticationError")
                self.assertEqual(expires_in_minutes, 10)
                inbox.append((to, code))
            return deliver

        for name, inbox in (("send_password_reset_code", self.resets), ("send_verification_code", self.verifications)):
            patcher = mock.patch.object(email_service, name, mailbox(inbox))
            patcher.start()
            self.addCleanup(patcher.stop)

    # ------------------------------------------------------------------ helpers
    def account(self, password_hash: str | None = None) -> Any:
        person = self.newcomer()
        person.email = f"{person.name.lower()}@fans.test"
        self.sql("UPDATE public.users SET password_hash = %s WHERE id = %s",
                 (password_hash or hash_password(OLD), person.id))
        return person

    def forgot(self, email: str, status: int = 200) -> Any:
        return self.call("POST", FORGOT, None, status, json={"email": email})

    def reset(self, email: str, code: str, status: int = 200, password: str = NEW) -> Any:
        return self.call("POST", RESET, None, status, json={"email": email, "code": code, "new_password": password})

    def login(self, email: str, password: str, status: int = 200) -> Any:
        return self.call("POST", LOGIN, None, status, json={"email": email, "password": password})

    def wait_a_minute(self) -> None:
        self.sql("DELETE FROM public.rate_limits WHERE bucket LIKE 'email-otp-cooldown:%'")

    def codes(self, email: str, purpose: str = "reset_password") -> list[dict[str, Any]]:
        return self.sql(
            "SELECT * FROM public.email_otp_codes WHERE email = %s AND purpose = %s ORDER BY created_at", (email, purpose))

    # ------------------------------------------------------------ the happy path
    def test_a_code_changes_the_password(self) -> None:
        fan = self.account()
        self.assertEqual(self.forgot(f"  {fan.email.upper()} ")["message"], GENERIC)
        ((to, code),) = self.resets
        self.assertEqual(to, fan.email)
        self.assertRegex(code, r"^\d{6}$")
        self.assertEqual(self.verifications, [])
        (row,) = self.codes(fan.email)
        self.assertEqual(row["code_hash"], email_otp.hash_otp(fan.email, code, "reset_password"))
        self.assertAlmostEqual((row["expires_at"] - row["created_at"]).total_seconds(), 600, delta=1)

        answer = self.reset(fan.email, code)
        self.assertNotIn("token", answer)
        self.login(fan.email, OLD, 401)
        self.login(fan.email, NEW)
        self.assertEqual(self.reset(fan.email, code, 400, "third-password-3")["code"], "OTP_INVALID")  # once
        self.login(fan.email, NEW)

    def test_every_session_ends(self) -> None:
        fan = self.account()
        user = {"id": fan.id, "email": fan.email}
        before = create_access_token(user, now=datetime.now(timezone.utc) - timedelta(seconds=5))
        me = lambda token: self.client.get("/api/auth/me", headers={"Authorization": f"Bearer {token}"}).status_code
        self.assertEqual(me(before), 200)
        self.forgot(fan.email)
        self.assertEqual(me(before), 200)  # asking changes nothing
        self.reset(fan.email, self.resets[-1][1])
        self.assertEqual(me(before), 401)
        self.assertEqual(me(self.login(fan.email, NEW)["token"]), 200)

    def test_too_many_wrong_passwords_do_not_block_the_new_one(self) -> None:
        fan = self.account()
        for _ in range(limits.LOGIN_ACCOUNT_FROM_ADDRESS.max_hits):
            self.login(fan.email, "no idea", 401)
        self.login(fan.email, OLD, 429)
        self.forgot(fan.email)
        self.reset(fan.email, self.resets[-1][1])
        self.login(fan.email, NEW)

    # ---------------------------------------------------------- nothing is given away
    def test_an_unknown_email_gets_the_same_answer_and_no_email(self) -> None:
        fan = self.account()
        known, unknown = self.forgot(fan.email), self.forgot("nobody@fans.test")
        self.assertEqual(known, unknown)
        self.assertEqual([to for to, _ in self.resets], [fan.email])
        self.assertEqual(self.codes("nobody@fans.test"), [])

        def without_wait(body: Any) -> Any:
            return {k: v for k, v in body.items() if k not in ("retry_after_seconds", "message", "detail", "error")}
        self.assertEqual(without_wait(self.forgot(fan.email, 429)), without_wait(self.forgot("nobody@fans.test", 429)))
        wrong = other_than(self.resets[-1][1])
        for _ in range(6):  # also when the code of the real account is dead
            self.assertEqual(self.reset(fan.email, wrong, 400), self.reset("nobody@fans.test", wrong, 400))

    def test_a_failing_email_server_does_not_give_it_away_either(self) -> None:
        fan = self.account()
        self.email_works = False
        self.assertEqual(self.forgot(fan.email), self.forgot("nobody@fans.test"))
        self.assertEqual([self.forgot(e, 429)["code"] for e in (fan.email, "nobody@fans.test")], ["OTP_COOLDOWN"] * 2)
        self.assertIsNotNone(self.codes(fan.email)[0]["consumed_at"])
        with mock.patch.object(email_service, "can_send", return_value=False):
            self.assertEqual([self.forgot(e, 503)["code"] for e in (fan.email, "nobody@fans.test")],
                             ["EMAIL_UNAVAILABLE"] * 2)

    def test_the_code_is_only_logged_in_console_mode(self) -> None:
        mock.patch.stopall()
        fan = self.account()
        with self.assertLogs("rallypos.email", logging.WARNING) as logged:
            asyncio.run(email_service._send_code(
                email_service.build_password_reset_email, "Password reset", fan.email, "123456", 10))
        self.assertIn("Password reset code for", logged.output[0])

    # --------------------------------------------------------------- wrong codes
    def test_five_wrong_guesses_kill_the_code(self) -> None:
        fan = self.account()
        self.forgot(fan.email)
        code = self.resets[-1][1]
        for tries in (1, 2, 3, 4, 5):
            self.assertEqual(self.reset(fan.email, other_than(code), 400)["code"], "OTP_INVALID")
            self.assertEqual(self.codes(fan.email)[0]["attempts"], tries)
        self.assertIsNotNone(self.codes(fan.email)[0]["consumed_at"])
        self.reset(fan.email, code, 400)  # too late
        self.assertEqual(self.codes(fan.email)[0]["attempts"], 5)
        self.login(fan.email, OLD)

        self.wait_a_minute()
        self.forgot(fan.email)
        self.reset(fan.email, self.resets[-1][1])

    def test_guessing_and_redeeming_in_parallel(self) -> None:
        fan = self.account()
        self.forgot(fan.email)
        code = self.resets[-1][1]
        body = {"email": fan.email, "code": other_than(code), "new_password": NEW}
        with ThreadPoolExecutor(10) as pool:
            list(pool.map(lambda _: self.send("POST", RESET, None, json=body), range(10)))
        self.assertEqual(self.codes(fan.email)[0]["attempts"], 5)
        self.wait_a_minute()
        self.forgot(fan.email)
        body["code"] = self.resets[-1][1]
        with ThreadPoolExecutor(5) as pool:
            answers = list(pool.map(lambda _: self.send("POST", RESET, None, json=body).status_code, range(5)))
        self.assertEqual(sorted(answers), [200] + [400] * 4)

    def test_an_expired_code_is_refused(self) -> None:
        fan = self.account()
        self.forgot(fan.email)
        self.sql("UPDATE public.email_otp_codes SET expires_at = NOW() - INTERVAL '1 second'")
        self.reset(fan.email, self.resets[-1][1], 400)
        self.login(fan.email, OLD)

    def test_a_weak_password_or_a_malformed_code_costs_no_try(self) -> None:
        fan = self.account()
        self.forgot(fan.email)
        code = self.resets[-1][1]
        for weak in ("short77", " " * 10, "x" * 129):
            self.reset(fan.email, code, 422, weak)
        for bad in ("12345", "12a456", "١٢٣٤٥٦"):
            self.reset(fan.email, bad, 422)
        self.assertEqual(self.codes(fan.email)[0]["attempts"], 0)
        self.reset(fan.email, code)

    def test_a_code_only_works_for_its_own_account(self) -> None:
        fan, other = self.account(), self.account()
        self.forgot(fan.email)
        self.reset(other.email, self.resets[-1][1], 400)
        self.login(other.email, OLD)

    # ------------------------------------------------------------------- limits
    def test_cooldown_and_a_new_code_replaces_the_old_one(self) -> None:
        fan = self.account()
        self.forgot(fan.email)
        early = self.forgot(fan.email, 429)
        self.assertEqual(early["code"], "OTP_COOLDOWN")
        self.assertTrue(1 <= early["retry_after_seconds"] <= 60)
        self.wait_a_minute()
        with mock.patch.object(email_otp, "generate_otp", return_value=other_than(self.resets[0][1])):
            self.forgot(fan.email)
        self.reset(fan.email, self.resets[0][1], 400)
        self.assertEqual(sum(row["consumed_at"] is None for row in self.codes(fan.email)), 1)
        self.reset(fan.email, self.resets[1][1])

    def test_nobody_can_fill_an_inbox(self) -> None:
        fan = self.account()
        for _ in range(limits.OTP_SEND_EMAIL.max_hits):
            self.forgot(fan.email)
            self.wait_a_minute()
        self.assertEqual(self.forgot(fan.email, 429)["code"], "OTP_RATE_LIMITED")
        self.assertEqual(len(self.resets), limits.OTP_SEND_EMAIL.max_hits)
        with mock.patch.object(limits, "OTP_SEND_ADDRESS", rate_limit.RateLimit("email-otp-address-test", 2, 900)):
            for _ in range(2):
                self.forgot(f"{uuid.uuid4().hex}@fans.test")
            self.assertEqual(self.forgot(f"{uuid.uuid4().hex}@fans.test", 429)["code"], "OTP_RATE_LIMITED")

    # ------------------------------------------------------------ the two purposes
    def test_a_code_never_works_for_the_other_purpose(self) -> None:
        email = "waiting@fans.test"
        waiting = self.call("POST", REGISTER, None, 201, json={"email": email, "username": "Waiting", "password": OLD})
        self.wait_a_minute()
        verify_code = self.verifications[-1][1]
        with mock.patch.object(email_otp, "generate_otp", return_value=other_than(verify_code)):
            self.forgot(email)
        reset_code = self.resets[-1][1]
        self.assertEqual(len([c for c in self.codes(email, "verify_email") if c["consumed_at"] is None]), 1)

        self.reset(email, verify_code, 400)
        self.call("POST", VERIFY, None, 400, json={
            "email": email, "otp": reset_code, "verification_token": waiting["verification_token"]})
        self.assertEqual([c["attempts"] for p in ("reset_password", "verify_email") for c in self.codes(email, p)], [1, 1])

        # The reset code came through the same inbox, so it verifies the address too.
        self.login(email, OLD, 403)
        self.reset(email, reset_code)
        self.login(email, NEW)
        self.assertEqual([c for c in self.codes(email, "verify_email") if c["consumed_at"] is None], [])

    def test_verified_since_stays_as_it_was(self) -> None:
        fan = self.account()
        self.sql("UPDATE public.users SET email_verified_at = '2026-01-02T03:04:05Z' WHERE id = %s", (fan.id,))
        self.forgot(fan.email)
        self.reset(fan.email, self.resets[-1][1])
        (row,) = self.sql("SELECT email_verified_at FROM public.users WHERE id = %s", (fan.id,))
        self.assertEqual(row["email_verified_at"], datetime(2026, 1, 2, 3, 4, 5, tzinfo=timezone.utc))

    def test_seeded_demo_accounts_stay_closed(self) -> None:
        self.forgot("kitsune@demo.id")
        self.assertEqual(self.resets, [])

    def test_a_kyuucon_account_can_get_a_password(self) -> None:
        fan = self.account("OAUTH_KYUUCON")
        self.forgot(fan.email)
        self.reset(fan.email, self.resets[-1][1])
        self.login(fan.email, NEW)

    # ------------------------------------------------------------ migration 020
    def purpose_check(self) -> str:
        return self.sql("SELECT pg_get_constraintdef(oid) AS d FROM pg_constraint "
                        "WHERE conname = 'chk_email_otp_codes_purpose'")[0]["d"]

    def migrate(self) -> list[str]:
        notices: list[str] = []
        with self.psycopg.connect(TEST_DB_URL, autocommit=True) as conn:
            conn.add_notice_handler(lambda n: notices.append(n.message_primary))
            conn.execute(MIGRATION_020.read_text(encoding="utf-8"))
        return notices

    def undo_migration(self) -> None:
        self.sql("ALTER TABLE public.email_otp_codes DROP CONSTRAINT chk_email_otp_codes_purpose")
        self.sql("ALTER TABLE public.email_otp_codes ADD CONSTRAINT chk_email_otp_codes_purpose "
                 "CHECK (purpose IN ('verify_email'))")

    def test_migration_020_builds_the_same_schema_and_runs_twice(self) -> None:
        fresh, whole = self.purpose_check(), self.shape()
        self.assertIn("Migration 020 verified", self.migrate()[-1])  # on a new database it changes nothing
        self.assertEqual(self.purpose_check(), fresh)
        fan = self.account()
        self.undo_migration()
        self.assertNotEqual(self.purpose_check(), fresh)
        self.assertIn("020", self.forgot(fan.email, 503)["message"])
        self.assertIn("020", self.reset(fan.email, "123456", 503)["message"])
        self.call("POST", REGISTER, None, 201, json={"email": "a@fans.test", "username": "Before 020", "password": OLD})
        rows = self.sql("SELECT * FROM public.email_otp_codes")
        for _ in range(2):
            self.assertIn("Migration 020 verified", self.migrate()[-1])
            self.assertEqual(self.purpose_check(), fresh)
            self.assertEqual(self.shape(), whole)
            self.assertEqual(self.sql("SELECT * FROM public.email_otp_codes"), rows)
        self.forgot(fan.email)
        self.reset(fan.email, self.resets[-1][1])

    def test_migration_020_needs_019(self) -> None:
        self.sql("DROP TABLE public.email_otp_codes")
        with self.assertRaises(self.psycopg.errors.RaiseException):
            self.migrate()


class VisitorSearchTests(LiveDbCase):
    def setUp(self) -> None:
        super().setUp()
        self.sql("DELETE FROM public.rate_limits")

    def join(self, name: str, **kwargs: Any) -> Any:
        person = self.newcomer(name, **kwargs)
        self.sale(person.qr, 10_000)
        person.code = self.participant(person.id)["qr_code"]
        return person

    def search(self, q: str, user: str | None = KITSUNE, status: int = 200, event: str = ACTIVE_EVENT) -> Any:
        body = self.send("GET", f"/api/events/{event}/participants/search", user, params={"q": q})
        self.assertEqual(body.status_code, status, body.text)
        return body.json().get("results")

    def names(self, q: str, user: str = KITSUNE) -> list[str]:
        return [hit["username"] for hit in self.search(q, user)]

    def test_one_or_two_characters_find_nobody(self) -> None:
        self.join("ClaynoMercy")
        for user in (KITSUNE, ORGANIZER):
            for q in ("", "c", "cl", "  cl  ", "%", "__", "EV"):
                self.assertEqual(self.search(q, user), [], q)
            self.assertEqual(self.names("clay", user), ["ClaynoMercy"])
            self.assertIn("ClaynoMercy", self.names("cla", user))
            self.assertEqual(self.names(" NOMER ", user), ["ClaynoMercy"])

    def test_at_most_ten_with_the_closest_first(self) -> None:
        for i in range(12):
            self.join(f"a zebra{i:02d}")
        self.join("Zebra")
        self.assertEqual(self.names("zebra")[:2], ["Zebra", "a zebra00"])
        self.assertEqual(len(self.names("zebra")), 10)

    def test_wildcards_are_plain_characters(self) -> None:
        self.join("100%_sure")
        for q in ("%%%", "___", "a%a", "\\\\\\"):
            self.assertEqual(self.search(q), [], q)
        self.assertEqual(self.names("0%_s"), ["100%_sure"])

    def test_a_booth_gets_no_codes_and_no_anonymous_names(self) -> None:
        fan, hidden = self.join("VisibleFan"), self.join("HiddenFan", anonymous=True)
        (hit,) = self.search("fan")
        self.assertEqual((hit["username"], hit["participant"]["user_id"]), ("VisibleFan", fan.id))
        self.assertEqual((hit["participant"]["qr_code"], hit["participant"]["actual_spent_idr"]), ("", 0))
        self.assertEqual(self.search(fan.code[:5]), [])  # part of a pass code
        self.assertEqual(sorted(self.names("fan", ORGANIZER)), ["HiddenFan", "VisibleFan"])
        self.assertIn("VisibleFan", self.names(fan.code[:7], ORGANIZER))

        (exact,) = self.search(hidden.code.lower())
        self.assertEqual((exact["username"], exact["participant"]["qr_code"]), ("Anonymous", hidden.code))
        self.assertNotEqual(exact["participant"]["user_id"], hidden.id)
        (by_user_qr,) = self.search(hidden.qr)
        self.assertEqual(by_user_qr["username"], "Anonymous")

    def test_guessing_codes_is_limited_like_a_scan(self) -> None:
        for _ in range(limits.PASS_LOOKUP_MISS.max_hits):
            self.assertEqual(self.search("EV-ZZZZZZ"), [])
        self.search("EV-ZZZZZZ", status=429)
        self.call("GET", f"/api/events/{ACTIVE_EVENT}/participants/lookup?code=EV-ZZZZZZ", KITSUNE, 429)
        self.search("some name")  # searching by name still works

    def test_only_booths_at_the_event(self) -> None:
        self.search("fan", None, 401)
        self.search("fan", self.newcomer().id, 403)
        self.sql("DELETE FROM public.tenant_events WHERE id = %s", (PIXEL_BOOTH,))
        self.search("fan", PIXEL_NEKO, 403)
        self.search("fan", ORGANIZER, 404, event="not-an-id")
        self.search("x" * 65, status=422)

    def test_the_search_itself_is_limited(self) -> None:
        with mock.patch.object(limits, "VISITOR_SEARCH", rate_limit.RateLimit("visitor-search-test", 3, 60)):
            for _ in range(3):
                self.search("fan")
            self.search("fan", status=429)
