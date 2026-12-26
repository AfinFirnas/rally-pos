"""Phase 21 over HTTP on a real database: codes by email, what an unverified
account cannot do, buying without a ticket or a check-in, and migration 019."""

from __future__ import annotations

import uuid
from concurrent.futures import ThreadPoolExecutor
from typing import Any
from unittest import mock

import httpx

from app import limits, rate_limit
from app.identity import email_otp
from app.identity.tokens import create_access_token
from app.services import email_service
from live_db import (
    ACTIVE_EVENT, KITSUNE, KITSUNE_BOOTH, ORGANIZER, PIXEL_BOOTH, SQL_DIR, TEST_DB_URL, LiveDbCase,
)

MIGRATION_019 = SQL_DIR / "migrations" / "019_phase21_email_otp_verification.sql"
MIGRATION_020 = SQL_DIR / "migrations" / "020_phase23_password_reset_otp.sql"  # widens a rule of 019
PASSWORD = "pw-for-tests-1"
REGISTER, LOGIN = "/api/auth/register", "/api/auth/login"
VERIFY, RESEND = "/api/auth/verify-email-otp", "/api/auth/resend-email-otp"


def other_than(code: str) -> str:
    return f"{(int(code) + 1) % 1_000_000:06d}"


class EmailOtpDbTests(LiveDbCase):
    def setUp(self) -> None:
        super().setUp()
        self.inbox: list[tuple[str, str]] = []
        self.email_works = True

        async def deliver(*, to: str, code: str, expires_in_minutes: int) -> None:
            if not self.email_works:
                raise email_service.EmailDeliveryError("SMTPAuthenticationError")
            self.assertEqual(expires_in_minutes, 10)
            self.inbox.append((to, code))

        patcher = mock.patch.object(email_service, "send_verification_code", deliver)
        patcher.start()
        self.addCleanup(patcher.stop)

    # ------------------------------------------------------------------ helpers
    def sign_up(self, email: str | None = None, name: str | None = None, status: int = 201, **extra: Any) -> Any:
        email = email or f"{uuid.uuid4().hex[:10]}@fans.test"
        body = {"email": email, "username": name or f"Fan{uuid.uuid4().hex[:8]}", "password": PASSWORD, **extra}
        return self.call("POST", REGISTER, None, status, json=body)

    def verify(self, waiting: Any, code: str, status: int = 200, *, token: bool = True) -> Any:
        body = {"email": waiting["email"], "otp": code}
        if token:
            body["verification_token"] = waiting["verification_token"]
        return self.call("POST", VERIFY, None, status, json=body)

    def new_fan(self) -> Any:
        """Signed up and verified over HTTP; never near a ticket or a check-in."""
        return self.verify(self.sign_up(), self.inbox[-1][1])

    def as_user(self, session: Any, method: str, path: str, status: int = 200, **kwargs: Any) -> Any:
        """With the token this account was really given."""
        response = self.client.request(
            method, path, headers={"Authorization": f"Bearer {session['token']}"}, **kwargs)
        self.assertEqual(response.status_code, status, response.text)
        return response.json()

    def wait_a_minute(self) -> None:
        self.sql("DELETE FROM public.rate_limits WHERE bucket LIKE 'email-otp-cooldown:%'")

    def verified_at(self, email: str) -> Any:
        return self.sql("SELECT email_verified_at FROM public.users WHERE email = %s", (email,))[0]["email_verified_at"]

    def codes(self, email: str) -> list[dict[str, Any]]:
        return self.sql("SELECT * FROM public.email_otp_codes WHERE email = %s ORDER BY created_at", (email,))

    # -------------------------------------------------------------- the happy path
    def test_a_code_stands_between_sign_up_and_session(self) -> None:
        waiting = self.sign_up("New.Fan@Fans.test")
        self.assertEqual(
            {k: v for k, v in waiting.items() if k != "verification_token"},
            {"verification_required": True, "email": "new.fan@fans.test", "code_sent": True,
             "expires_in_seconds": 600, "resend_available_in_seconds": 60})
        self.assertIsNone(self.verified_at("new.fan@fans.test"))
        ((to, code),) = self.inbox
        self.assertEqual(to, "new.fan@fans.test")
        self.assertRegex(code, r"^\d{6}$")

        (row,) = self.codes("new.fan@fans.test")
        self.assertEqual(row["code_hash"], email_otp.hash_otp("new.fan@fans.test", code))
        self.assertNotIn(code, str(row["code_hash"]))
        self.assertEqual((row["attempts"], row["max_attempts"], row["consumed_at"]), (0, 5, None))
        self.assertAlmostEqual((row["expires_at"] - row["created_at"]).total_seconds(), 600, delta=1)

        login = self.call("POST", LOGIN, None, 403, json={"email": "new.fan@fans.test", "password": PASSWORD})
        self.assertEqual((login["code"], login["verification_required"]), ("EMAIL_NOT_VERIFIED", True))
        self.assertNotIn("token", login)
        self.assertTrue(login["code_sent"])
        self.assertEqual(len(self.inbox), 1)  # the first code still works: no second email

        session = self.verify(login, code)
        self.assertEqual(session["user"]["email"], "new.fan@fans.test")
        self.assertRegex(session["user"]["user_qr_code"], r"^RP-[0-9A-F]{12}$")
        self.assertIsNotNone(self.verified_at("new.fan@fans.test"))
        self.as_user(session, "GET", "/api/auth/me")
        self.call("POST", LOGIN, None, 200, json={"email": "new.fan@fans.test", "password": PASSWORD})

        # Once means once.
        self.assertEqual(self.verify(waiting, code, 409)["code"], "EMAIL_ALREADY_VERIFIED")
        self.assertEqual(self.verify(waiting, code, 400, token=False)["code"], "OTP_INVALID")

    def test_a_wrong_password_learns_nothing_about_verification(self) -> None:
        waiting = self.sign_up()
        answer = self.call("POST", LOGIN, None, 401, json={"email": waiting["email"], "password": "not it"})
        self.assertNotIn("code", answer)

    def test_an_unverified_account_is_locked_out_everywhere(self) -> None:
        waiting = self.sign_up()
        (user,) = self.sql("SELECT id, user_qr_code FROM public.users WHERE email = %s", (waiting["email"],))
        forged = {"token": create_access_token({"id": user["id"], "email": waiting["email"]})}
        self.as_user(forged, "GET", "/api/auth/me", 401)
        self.as_user({"token": waiting["verification_token"]}, "GET", "/api/auth/me", 401)
        self.sale(user["user_qr_code"], 50_000, status=404)
        self.as_user(forged, "POST", "/api/orders/claim", 401,
                     json={"claim_token": self.sale(None, 50_000)["claim_token"]})
        self.assertIsNone(self.participant(str(user["id"])))

    # --------------------------------------------------------------- wrong codes
    def test_five_wrong_guesses_kill_the_code(self) -> None:
        waiting = self.sign_up()
        code = self.inbox[-1][1]
        for left in (4, 3, 2, 1):
            answer = self.verify(waiting, other_than(code), 400)
            self.assertEqual((answer["code"], answer["attempts_left"]), ("OTP_INVALID", left))
            self.assertEqual(self.codes(waiting["email"])[0]["attempts"], 5 - left)
        self.assertEqual(self.verify(waiting, other_than(code), 400)["code"], "OTP_LOCKED")
        self.assertIsNotNone(self.codes(waiting["email"])[0]["consumed_at"])
        self.assertEqual(self.verify(waiting, code, 400)["code"], "OTP_LOCKED")  # too late
        self.assertIsNone(self.verified_at(waiting["email"]))

        self.wait_a_minute()
        self.call("POST", RESEND, None, json={"email": waiting["email"]})
        self.verify(waiting, self.inbox[-1][1])

    def test_guessing_in_parallel_gives_no_extra_tries(self) -> None:
        waiting = self.sign_up()
        code = self.inbox[-1][1]
        with ThreadPoolExecutor(12) as pool:
            answers = list(pool.map(lambda _: self.send("POST", VERIFY, None, json={
                "email": waiting["email"], "otp": other_than(code)}).json()["code"], range(12)))
        self.assertEqual((answers.count("OTP_INVALID"), answers.count("OTP_LOCKED")), (4, 8))
        self.assertEqual(self.codes(waiting["email"])[0]["attempts"], 5)

    def test_one_code_opens_one_session(self) -> None:
        waiting = self.sign_up()
        code = self.inbox[-1][1]
        with ThreadPoolExecutor(6) as pool:
            answers = list(pool.map(lambda _: self.send("POST", VERIFY, None, json={
                "email": waiting["email"], "otp": code}).status_code, range(6)))
        self.assertEqual(sorted(answers), [200] + [400] * 5)

    def test_an_expired_code_is_refused(self) -> None:
        waiting = self.sign_up()
        self.sql("UPDATE public.email_otp_codes SET expires_at = NOW() - INTERVAL '1 second'")
        self.assertEqual(self.verify(waiting, self.inbox[-1][1], 400)["code"], "OTP_EXPIRED")
        self.assertIsNone(self.verified_at(waiting["email"]))
        # Signing in then sends a new one by itself.
        self.wait_a_minute()
        login = self.call("POST", LOGIN, None, 403, json={"email": waiting["email"], "password": PASSWORD})
        self.assertTrue(login["code_sent"])
        self.assertEqual(len(self.inbox), 2)
        self.verify(login, self.inbox[-1][1])

    def test_a_malformed_code_is_not_a_guess(self) -> None:
        waiting = self.sign_up()
        for code in ("12345", "1234567", "12a456", "١٢٣٤٥٦", ""):
            self.verify(waiting, code, 422)
        self.assertEqual(self.codes(waiting["email"])[0]["attempts"], 0)

    # ------------------------------------------------------------------- resend
    def test_a_new_code_replaces_the_old_one(self) -> None:
        waiting = self.sign_up()
        early = self.call("POST", RESEND, None, 429, json={"email": waiting["email"]})
        self.assertEqual(early["code"], "OTP_COOLDOWN")
        self.assertTrue(1 <= early["retry_after_seconds"] <= 60)
        self.assertEqual(len(self.inbox), 1)

        self.wait_a_minute()
        with mock.patch.object(email_otp, "generate_otp", return_value=other_than(self.inbox[0][1])):
            answer = self.call("POST", RESEND, None, json={"email": waiting["email"]})
        self.assertEqual(answer["resend_available_in_seconds"], 60)
        self.assertNotIn("verification_token", answer)
        self.assertEqual(self.verify(waiting, self.inbox[0][1], 400)["code"], "OTP_INVALID")
        self.assertEqual(sum(row["consumed_at"] is None for row in self.codes(waiting["email"])), 1)
        self.verify(waiting, self.inbox[1][1])

    def test_an_inbox_gets_five_codes_in_fifteen_minutes(self) -> None:
        waiting = self.sign_up()
        for _ in range(limits.OTP_SEND_EMAIL.max_hits - 1):
            self.wait_a_minute()
            self.call("POST", RESEND, None, json={"email": waiting["email"]})
        self.wait_a_minute()
        refused = self.send("POST", RESEND, None, json={"email": waiting["email"]})
        self.assertEqual((refused.status_code, refused.json()["code"]), (429, "OTP_RATE_LIMITED"))
        self.assertGreater(int(refused.headers["Retry-After"]), 60)
        self.wait_a_minute()
        self.sign_up(waiting["email"], status=429)  # not by signing up again either
        self.assertEqual(len(self.inbox), 5)

    def test_one_address_cannot_mail_the_whole_world(self) -> None:
        with mock.patch.object(limits, "OTP_SEND_ADDRESS", rate_limit.RateLimit("email-otp-address", 3, 900)):
            for _ in range(3):
                self.sign_up()
            self.assertEqual(self.sign_up(status=429)["code"], "OTP_RATE_LIMITED")
        self.assertEqual(len(self.inbox), 3)

    def test_resend_does_not_tell_who_has_an_account(self) -> None:
        known = self.call("POST", RESEND, None, json={"email": "kitsune@demo.id"})
        unknown = self.call("POST", RESEND, None, json={"email": "nobody@fans.test"})
        self.assertEqual({**known, "email": ""}, {**unknown, "email": ""})
        self.assertEqual(self.inbox, [])

    def test_a_mistyped_address_can_be_corrected(self) -> None:
        waiting = self.sign_up("typo@fans.tets")
        old_code = self.inbox[-1][1]
        change = {"email": waiting["email"], "new_email": "right@fans.test"}
        self.call("POST", RESEND, None, 422, json=change)  # only whoever signed up
        change["verification_token"] = waiting["verification_token"]
        self.assertEqual(
            self.call("POST", RESEND, None, 409, json={**change, "new_email": "kitsune@demo.id"})["code"], "EMAIL_TAKEN")
        moved = self.call("POST", RESEND, None, json=change)
        self.assertEqual((moved["email"], self.inbox[-1][0]), ("right@fans.test", "right@fans.test"))
        self.assertEqual(self.verify(waiting, old_code, 409)["code"], "SIGN_UP_ENDED")
        self.assertEqual(self.verify({**waiting, "email": "right@fans.test"}, self.inbox[-1][1])["user"]["email"],
                         "right@fans.test")

    # ---------------------------------------------------- somebody else's address
    def test_signing_up_first_does_not_block_or_catch_the_owner(self) -> None:
        email = "owner@fans.test"
        self.sign_up(email, "Squatter")
        self.wait_a_minute()
        owner = self.sign_up(email, "Squatter")  # the same name too: that sign-up is gone
        self.wait_a_minute()
        self.sign_up(email, "Squatter2", password="attackers-password")
        # The code of the attacker's sign-up is in the owner's inbox now. Typed into
        # the owner's own screen it must not confirm the attacker's password.
        self.assertEqual(self.verify(owner, self.inbox[-1][1], 409)["code"], "SIGN_UP_ENDED")
        self.assertIsNone(self.verified_at(email))
        self.assertEqual(self.sql("SELECT COUNT(*) AS n FROM public.users WHERE email = %s", (email,))[0]["n"], 1)

    def test_a_verified_address_is_taken(self) -> None:
        self.assertEqual(self.sign_up("KITSUNE@demo.id", status=409)["message"],
                         "An account with this email already exists.")
        self.assertEqual(self.inbox, [])

    def test_an_abandoned_sign_up_gives_its_name_back(self) -> None:
        self.sign_up("first@fans.test", "Wanted Name")
        self.sign_up("second@fans.test", "wanted name", status=409)
        self.sql("UPDATE public.users SET created_at = NOW() - INTERVAL '25 hours' WHERE email = 'first@fans.test'")
        self.assertTrue(self.call("GET", "/api/auth/display-name-available?name=Wanted%20Name", None)["available"])
        self.sign_up("second@fans.test", "wanted name")
        self.assertEqual(self.sql("SELECT 1 FROM public.users WHERE email = 'first@fans.test'"), [])

    # ------------------------------------------------------------- broken email
    def test_a_failing_email_server_loses_nothing(self) -> None:
        self.email_works = False
        waiting = self.sign_up()
        self.assertEqual((waiting["code_sent"], waiting["resend_available_in_seconds"]), (False, 0))
        failed = self.call("POST", RESEND, None, 503, json={"email": waiting["email"]})
        self.assertEqual(failed["code"], "EMAIL_SEND_FAILED")
        self.assertNotIn("SMTP", str(failed))
        login = self.call("POST", LOGIN, None, 403, json={"email": waiting["email"], "password": PASSWORD})
        self.assertFalse(login["code_sent"])

        self.email_works = True  # and no minute to wait
        self.call("POST", RESEND, None, json={"email": waiting["email"]})
        self.verify(waiting, self.inbox[-1][1])

    def test_without_email_nobody_signs_up_but_everybody_signs_in(self) -> None:
        with mock.patch.object(email_service, "can_send", return_value=False):
            self.assertEqual(self.sign_up("later@fans.test", status=503)["code"], "EMAIL_UNAVAILABLE")
            self.assertEqual(self.sql("SELECT 1 FROM public.users WHERE email = 'later@fans.test'"), [])
        fan = self.new_fan()
        with mock.patch.object(email_service, "can_send", return_value=False):
            self.call("POST", LOGIN, None, json={"email": fan["user"]["email"], "password": PASSWORD})

    # ------------------------------------- 3. leaderboards without a check-in
    def assert_on_both_boards(self, user: Any, amount: int) -> None:
        (entry,) = [e for e in self.leaderboard() if e["username"] == user["username"]]
        self.assertEqual(entry["total_spend_idr"], amount)
        (supporter,) = [s for s in self.board()["supporters"] if s["display_name"] == user["username"]]
        self.assertEqual(supporter["total_spend_idr"], amount)

    def no_check_in(self, user_id: str) -> None:
        """No ticket was used and no check-in was made: only the sale is there."""
        self.assertEqual(self.sql("SELECT 1 FROM public.ticket_uids WHERE claimed_by_user_id = %s", (user_id,)), [])

    def test_a_new_fan_ranks_by_showing_the_user_qr(self) -> None:
        session = self.new_fan()
        fan, user_id = session["user"], session["user"]["id"]
        self.assertIsNone(self.participant(user_id))
        event = self.as_user(session, "GET", f"/api/events?event_id={ACTIVE_EVENT}")["events"][0]
        self.assertEqual(event["check_in_mode"], "open")

        seen = self.call("GET", f"/api/events/{ACTIVE_EVENT}/participants/lookup?code={fan['user_qr_code']}", KITSUNE)
        self.assertEqual(seen["username"], fan["username"])
        self.assertIsNone(self.participant(user_id))  # looking joins nobody

        before = self.board()["supporters"]
        amount = 10_000
        self.sale(fan["user_qr_code"], amount)
        self.assertIsNotNone(self.participant(user_id))
        self.no_check_in(user_id)
        mine = self.as_user(
            session, "GET", f"/api/events/{ACTIVE_EVENT}/booths/{KITSUNE_BOOTH}/fanmeet/me?scope=event")
        self.assertEqual(mine["total_spend_idr"], amount)
        above = before[mine["rank"] - 2]
        self.assertEqual(mine["gap_to_next_rank_idr"], above["total_spend_idr"] - amount + 1)
        self.assert_on_both_boards(fan, amount)

        self.sale(fan["user_qr_code"], 2_345_678)
        self.sale(fan["user_qr_code"], 5_000, booth=PIXEL_BOOTH)  # another booth: the event board only
        entry = self.leaderboard()[0]
        self.assertEqual((entry["username"], entry["total_spend_idr"]), (fan["username"], amount + 2_345_678 + 5_000))
        top = self.board()["supporters"][0]
        self.assertEqual((top["display_name"], top["total_spend_idr"]), (fan["username"], amount + 2_345_678))
        self.assert_rollups_match_the_sales()

    def test_a_walk_up_buyer_signs_up_at_the_booth_and_ranks(self) -> None:
        token = self.sale(None, 3_210_987)["claim_token"]  # paid before having an account
        session = self.new_fan()
        fan = session["user"]
        claimed = self.as_user(session, "POST", "/api/orders/claim", json={"claim_token": token})
        self.assertTrue(claimed["newly_claimed"] and claimed["joined_event"])
        self.no_check_in(fan["id"])
        mine = self.as_user(
            session, "GET", f"/api/events/{ACTIVE_EVENT}/booths/{KITSUNE_BOOTH}/fanmeet/me?scope=event")
        self.assertEqual((mine["rank"], mine["total_spend_idr"]), (1, 3_210_987))
        self.assertFalse(mine["gap_to_next_rank_idr"])
        self.assert_on_both_boards(fan, 3_210_987)

    def test_the_claim_outlives_the_sign_up(self) -> None:
        """The Claim QR must not expire while its buyer waits for the code."""
        sale = self.sale(None, 50_000)
        (row,) = self.sql(
            "SELECT EXTRACT(EPOCH FROM claim_expires_at - NOW()) AS s FROM public.transactions WHERE claim_token = %s",
            (sale["claim_token"],))
        self.assertGreater(row["s"], email_otp.OTP_TTL.total_seconds() + 120)

    def test_everybody_may_look(self) -> None:
        bystander = self.new_fan()
        for path in (self.board_path(), self.board_path("all_time"), f"/api/events/{ACTIVE_EVENT}/leaderboard",
                     f"/api/events/{ACTIVE_EVENT}"):
            with self.subTest(path):
                self.call("GET", path, None)
                self.as_user(bystander, "GET", path)
        mine = self.as_user(
            bystander, "GET", f"/api/events/{ACTIVE_EVENT}/booths/{KITSUNE_BOOTH}/fanmeet/me?scope=event")
        self.assertIsNone(mine["rank"])
        self.assertIsNone(self.participant(bystander["user"]["id"]))

    # ------------------------------------------------------------ migration 019
    def undo_migration(self) -> None:
        self.sql("DROP TABLE public.email_otp_codes")
        self.sql("ALTER TABLE public.users DROP COLUMN email_verified_at")

    def migrate(self) -> list[str]:
        notices: list[str] = []
        with self.psycopg.connect(TEST_DB_URL, autocommit=True) as conn:
            conn.add_notice_handler(lambda n: notices.append(n.message_primary))
            conn.execute(MIGRATION_019.read_text(encoding="utf-8"))
            conn.execute(MIGRATION_020.read_text(encoding="utf-8"))
        return notices

    def test_migration_019_builds_the_same_schema_and_keeps_everybody(self) -> None:
        fresh = self.shape()
        people = self.sql("SELECT * FROM public.users ORDER BY id")
        self.undo_migration()
        self.assertNotEqual(self.shape(), fresh)
        self.assertIn("Migration 019 verified", " ".join(self.migrate()))
        self.assertEqual(self.shape(), fresh)
        after = self.sql("SELECT * FROM public.users ORDER BY id")
        self.assertTrue(all(row["email_verified_at"] for row in after))
        drop = "email_verified_at"
        self.assertEqual([{**r, drop: 0} for r in after], [{**r, drop: 0} for r in people])  # updated_at too

        # Again: nothing changes, and whoever waits for a code still waits.
        waiting = self.sign_up()
        self.migrate()
        self.assertEqual(self.shape(), fresh)
        self.assertIsNone(self.verified_at(waiting["email"]))
        self.verify(waiting, self.inbox[-1][1])

    def test_migration_019_needs_018(self) -> None:
        self.undo_migration()
        self.sql("DROP TABLE public.event_user_standings")
        with self.assertRaises(self.psycopg.errors.RaiseException):
            self.migrate()

    def test_the_seed_is_verified(self) -> None:
        self.assertEqual(self.sql("SELECT 1 FROM public.users WHERE email_verified_at IS NULL"), [])

    def test_the_api_runs_before_the_migration(self) -> None:
        fan = self.new_fan()
        self.wait_a_minute()
        self.undo_migration()
        login: httpx.Response = self.send("POST", LOGIN, None, json={"email": fan["user"]["email"], "password": PASSWORD})
        self.assertEqual(login.status_code, 200, login.text)
        self.as_user(fan, "PATCH", "/api/auth/me", json={"username": f"Re{uuid.uuid4().hex[:8]}"})
        self.sale(fan["user"]["user_qr_code"], 20_000)
        for path, body in (
            (REGISTER, {"email": "x@fans.test", "username": "Too Early", "password": PASSWORD}),
            (VERIFY, {"email": fan["user"]["email"], "otp": "123456"}),
            (RESEND, {"email": fan["user"]["email"]}),
        ):
            answer = self.send("POST", path, None, json=body)
            self.assertIn(answer.status_code, (200, 400, 503), answer.text)
        self.assertIn("019", self.sign_up(status=503)["message"])
        self.assertEqual(self.inbox[1:], [])


del LiveDbCase  # imported for its helpers only
