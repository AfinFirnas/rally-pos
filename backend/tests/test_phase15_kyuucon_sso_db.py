"""Phase 15 "Continue with KYUUCON" end to end (real PostgreSQL).

Skipped unless RALLYPOS_TEST_DATABASE_URL points at a DISPOSABLE database whose
name contains "test". Every run drops and recreates its `public` schema.

The browser half of KYUUCON (the authorize screen) is replaced by issuing a
code on the in-process MockKyuuconProvider; everything after that (state
consumption, token exchange with client_secret + PKCE, RS256 id_token check,
userinfo, account resolution) runs through the real routes.
"""

from __future__ import annotations

import asyncio
import dataclasses
import os
import sys
import unittest
from contextlib import contextmanager
from pathlib import Path
from typing import Any, Iterator
from unittest import mock
from urllib.parse import parse_qs, urlsplit

BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

from app.api_error import ApiError  # noqa: E402
from helpers import fake_request  # noqa: E402

TEST_DB_URL = os.getenv("RALLYPOS_TEST_DATABASE_URL", "").strip()
SQL_DIR = BACKEND_DIR / "sql"
MIGRATION_013 = SQL_DIR / "migrations" / "013_phase15_kyuucon_sso.sql"

SORA_ID = "20000000-0000-4000-8000-000000000202"
BROWSER = "test-browser-secret-0123456789abcdef"
NADIA_ID = "20000000-0000-4000-8000-000000000204"


def _db_name(url: str) -> str:
    return url.rsplit("/", 1)[-1].split("?", 1)[0]


def _fragment(response: Any) -> dict[str, str]:
    location = response.headers["location"]
    return {k: v[0] for k, v in parse_qs(urlsplit(location).fragment).items()}


@unittest.skipUnless(
    TEST_DB_URL and "test" in _db_name(TEST_DB_URL).lower(),
    "set RALLYPOS_TEST_DATABASE_URL to a disposable *test* database to run DB tests",
)
class Phase15KyuuconSsoDbTests(unittest.TestCase):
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

    def setUp(self) -> None:
        from app.identity.kyuucon import mock_provider as mock_mod
        from app.identity.kyuucon import service as sso_mod
        from app.identity.routes import kyuucon as kyuucon_routes
        from app.identity.routes import kyuucon_mock as kyuucon_mock_routes
        from app.identity.routes import session as session_routes

        self.auth = kyuucon_routes
        self.session_routes = session_routes
        self.sso = sso_mod
        self.mock = mock_mod
        sso_settings = dataclasses.replace(
            sso_mod.settings.kyuucon_sso,
            enabled_flag=True,
            mode="mock",
            app_env="test",
            client_id="rallypos-test-client",
            client_secret="rallypos-test-secret",
            redirect_uri="http://localhost:8000/api/auth/kyuucon/callback",
            frontend_url="http://localhost:3000",
        )
        patched = dataclasses.replace(sso_mod.settings, kyuucon_sso=sso_settings)
        for module in (kyuucon_routes, kyuucon_mock_routes, sso_mod, mock_mod):
            p = mock.patch.object(module, "settings", patched)
            p.start()
            self.addCleanup(p.stop)
        self.sso_settings = sso_settings
        sso_mod.jwks_cache.clear()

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

    def run_sql(self, sql: str, params: tuple[Any, ...] = ()) -> None:
        with self.psycopg.connect(TEST_DB_URL, autocommit=True) as conn:
            conn.execute(sql, params or None)

    def query_one(self, sql: str, params: tuple[Any, ...] = ()) -> dict[str, Any] | None:
        with self.request_conn() as conn:
            return conn.execute(sql, params).fetchone()

    def start(self, redirect: str | None = "/events") -> dict[str, str]:
        with self.request_conn() as conn:
            location = self.start_response(conn, redirect).authorize_url
        self.assertTrue(location.startswith("http://localhost:8000/api/auth/kyuucon/mock/authorize?"), location)
        return {k: v[0] for k, v in parse_qs(urlsplit(location).query).items()}

    def start_response(self, conn: Any, redirect: str | None) -> Any:
        from app.schemas import KyuuconStartRequest

        return self.auth.kyuucon_start(
            KyuuconStartRequest(browser_secret=BROWSER, redirect=redirect), fake_request(), conn
        )

    def authorize(self, params: dict[str, str], account: Any, *, challenge: str | None = None) -> str:
        return self.mock.mock_provider.issue_code(
            client_id=params["client_id"],
            redirect_uri=params["redirect_uri"],
            code_challenge=challenge or params["code_challenge"],
            nonce=params["nonce"],
            account=account,
        )

    def callback(self, code: str | None, state: str | None, error: str | None = None) -> dict[str, str]:
        with self.request_conn() as conn:
            response = self.auth.kyuucon_callback(code=code, state=state, error=error, conn=conn)
        self.assertEqual(response.status_code, 303)
        self.assertTrue(response.headers["location"].startswith("http://localhost:3000/auth/kyuucon/complete#"))
        return _fragment(response)

    def sign_in(self, account: Any) -> dict[str, str]:
        params = self.start()
        return self.callback(self.authorize(params, account), params["state"])

    def redeem(self, ticket: str, browser: str = BROWSER) -> Any:
        from app.schemas import KyuuconSessionRequest

        payload = KyuuconSessionRequest(login_ticket=ticket, browser_secret=browser)
        return asyncio.run(self.auth.kyuucon_session(payload, fake_request(), self.request_conn))

    def complete(self, token: str, name: str, browser: str = BROWSER, email: str | None = None) -> Any:
        from app.schemas import KyuuconCompleteRequest

        payload = KyuuconCompleteRequest(
            onboarding_token=token, display_name=name, browser_secret=browser, email=email
        )
        return asyncio.run(self.auth.kyuucon_complete(payload, fake_request(), self.request_conn))

    def assert_http(self, status: int, fn, *args: Any, **kwargs: Any) -> str:
        from fastapi import HTTPException

        with self.assertRaises(HTTPException) as ctx:
            fn(*args, **kwargs)
        self.assertEqual(ctx.exception.status_code, status, ctx.exception.detail)
        return str(ctx.exception.detail)

    def account(self, sub: str, name: str, email: str, verified: bool = True) -> Any:
        return self.mock.MockAccount(sub=sub, name=name, email=email, email_verified=verified, hint="test")

    # -------------------------------------------------------------------- tests
    def test_start_stores_s256_challenge_of_a_server_side_verifier(self) -> None:
        params = self.start("/claim/abc123")
        self.assertEqual(params["code_challenge_method"], "S256")
        self.assertEqual(params["response_type"], "code")
        self.assertEqual(params["scope"], "openid profile email")
        row = self.query_one("SELECT * FROM public.oauth_states WHERE state = %s", (params["state"],))
        self.assertIsNotNone(row)
        self.assertEqual(self.sso.code_challenge_s256(row["code_verifier"]), params["code_challenge"])
        self.assertNotIn(row["code_verifier"], str(params))  # verifier never leaves the server
        self.assertEqual(row["redirect_to"], "/claim/abc123")
        ttl = (row["expires_at"] - row["created_at"]).total_seconds()
        self.assertAlmostEqual(ttl, 300, delta=1)

    def test_offsite_redirect_is_replaced(self) -> None:
        params = self.start("https://evil.example/steal")
        row = self.query_one("SELECT redirect_to FROM public.oauth_states WHERE state = %s", (params["state"],))
        self.assertEqual(row["redirect_to"], "/events")

    def test_state_is_single_use_and_required(self) -> None:
        akira = self.account("ks_t_state", "State Tester", "state@kyuucon.example")
        params = self.start()
        code = self.authorize(params, akira)
        first = self.callback(code, params["state"])
        self.assertIn("onboarding_token", first)
        self.assertIsNone(self.query_one("SELECT 1 FROM public.oauth_states WHERE state = %s", (params["state"],)))
        # Replayed state (even with a fresh, valid code) is rejected: CSRF.
        replay = self.callback(self.authorize(params, akira), params["state"])
        self.assertEqual(replay["error"], self.sso.STATE_INVALID_MESSAGE)
        self.assertEqual(self.callback(code, None)["error"], self.sso.STATE_INVALID_MESSAGE)
        self.assertEqual(self.callback(code, "x" * 43)["error"], self.sso.STATE_INVALID_MESSAGE)

    def test_expired_state_rejected(self) -> None:
        params = self.start()
        self.run_sql(
            "UPDATE public.oauth_states SET expires_at = NOW() - INTERVAL '1 second' WHERE state = %s",
            (params["state"],),
        )
        out = self.callback(self.authorize(params, self.mock.MOCK_ACCOUNTS[0]), params["state"])
        self.assertEqual(out["error"], self.sso.STATE_INVALID_MESSAGE)

    def test_wrong_pkce_verifier_fails_token_exchange(self) -> None:
        params = self.start()
        other_challenge = self.sso.code_challenge_s256(self.sso.generate_code_verifier())
        code = self.authorize(params, self.mock.MOCK_ACCOUNTS[0], challenge=other_challenge)
        out = self.callback(code, params["state"])
        self.assertEqual(out["error"], self.sso.SSO_FAILED_MESSAGE)

    def test_cancelled_at_kyuucon(self) -> None:
        params = self.start()
        out = self.callback(None, params["state"], error="access_denied")
        self.assertEqual(out["error"], "KYUUCON sign-in was cancelled.")

    def test_new_user_onboarding_unique_name_then_returning_login(self) -> None:
        akira = self.account("ks_t_akira", "Akira Kazama", "akira.t@kyuucon.example")
        first = self.sign_in(akira)
        self.assertNotIn("login_ticket", first)
        token = first["onboarding_token"]
        self.assertEqual(first["next"], "/events")
        claims = self.sso.decode_onboarding_token(token)
        self.assertEqual((claims["sub"], claims["name"]), ("ks_t_akira", "Akira Kazama"))

        # Phase 14 rule: taken names (any case / spacing) are a 409; nothing is created.
        for taken in ("RizkyPratama", "  rizkypratama "):
            self.assertEqual(self.assert_http(409, self.complete, token, taken), "Display name is already taken.")
        self.assertIsNone(self.query_one("SELECT 1 FROM public.users WHERE kyuucon_sub = 'ks_t_akira'"))

        out = self.complete(token, "  Akira  Kazama ")
        self.assertEqual(out.user.username, "Akira Kazama")
        self.assertEqual(out.user.email, "akira.t@kyuucon.example")
        self.assertFalse(out.user.has_password)
        self.assertTrue(out.user.kyuucon_linked)
        self.assertIn("buyer", out.user.roles)
        row = self.query_one("SELECT * FROM public.users WHERE kyuucon_sub = 'ks_t_akira'")
        self.assertEqual(row["password_hash"], self.sso.KYUUCON_PASSWORD_SENTINEL)
        self.assertNotIn("kyuucon_sub", out.user.model_dump())

        # The onboarding token works once.
        self.assert_http(409, self.complete, token, "AkiraAgain")

        # Returning user: straight in, no username step.
        again = self.sign_in(akira)
        self.assertNotIn("onboarding_token", again)
        session = self.redeem(again["login_ticket"])
        self.assertEqual(session.user.id, out.user.id)
        from app.identity.tokens import decode_access_token

        self.assertEqual(decode_access_token(session.token)["sub"], out.user.id)
        # Login ticket is single use.
        self.assert_http(401, self.redeem, again["login_ticket"])

    def test_returning_user_matched_by_sub_even_if_email_changed(self) -> None:
        original = self.account("ks_t_mover", "Mover", "mover.old@kyuucon.example")
        created = self.complete(self.sign_in(original)["onboarding_token"], "MoverPrime")
        moved = self.account("ks_t_mover", "Mover", "mover.NEW@kyuucon.example")
        out = self.sign_in(moved)
        self.assertEqual(self.redeem(out["login_ticket"]).user.id, created.user.id)
        # A different sub with the old email does NOT reach that account.
        imposter = self.account("ks_t_imposter", "Imposter", "mover.old@kyuucon.example", verified=False)
        self.assertIn("onboarding_token", self.sign_in(imposter))

    def test_verified_email_links_existing_account(self) -> None:
        sora = self.account("ks_t_sora", "Sora Aoi", "Sora.Aoi@demo.id", verified=True)
        out = self.sign_in(sora)
        self.assertEqual(out.get("linked"), "1")
        session = self.redeem(out["login_ticket"])
        self.assertEqual(session.user.id, SORA_ID)
        row = self.query_one("SELECT kyuucon_sub FROM public.users WHERE id = %s", (SORA_ID,))
        self.assertEqual(row["kyuucon_sub"], "ks_t_sora")
        # A second KYUUCON account with the same verified email never re-links it.
        other = self.account("ks_t_sora_2", "Sora Two", "sora.aoi@demo.id", verified=True)
        self.assertIn("onboarding_token", self.sign_in(other))
        row = self.query_one("SELECT kyuucon_sub FROM public.users WHERE id = %s", (SORA_ID,))
        self.assertEqual(row["kyuucon_sub"], "ks_t_sora")

    def test_unverified_email_never_links_existing_account(self) -> None:
        nadia = self.account("ks_t_nadia", "Nadia Unverified", "nadia.putri@demo.id", verified=False)
        out = self.sign_in(nadia)
        self.assertNotIn("login_ticket", out)
        row = self.query_one("SELECT kyuucon_sub FROM public.users WHERE id = %s", (NADIA_ID,))
        self.assertIsNone(row["kyuucon_sub"])
        # Somebody else's address cannot be used for the new account either.
        self.assertIn("already exists", self.assert_http(409, self.complete, out["onboarding_token"], "NadiaKyuucon"))

        # An address of their own works, once its emailed code is entered.
        waiting = self.complete(out["onboarding_token"], "NadiaKyuucon", email="Nadia.Own@test.id")
        self.assertTrue(waiting.verification_required)
        self.assertFalse(hasattr(waiting, "token"))
        self.assertEqual(waiting.email, "nadia.own@test.id")
        again = self.sign_in(nadia)
        with self.assertRaises(ApiError) as caught:
            self.redeem(again["login_ticket"])
        self.assertEqual((caught.exception.status_code, caught.exception.code), (403, "EMAIL_NOT_VERIFIED"))

        # KYUUCON verifying that same address later is as good as the code.
        verified = self.account("ks_t_nadia", "Nadia", "nadia.own@test.id", verified=True)
        session = self.redeem(self.sign_in(verified)["login_ticket"])
        self.assertEqual(session.user.email, "nadia.own@test.id")
        self.assertNotEqual(session.user.id, NADIA_ID)

    def test_an_address_kyuucon_did_not_verify_gets_a_code(self) -> None:
        nobody = self.account("ks_t_plain", "Plain", "plain@kyuucon.example", verified=False)
        waiting = self.complete(self.sign_in(nobody)["onboarding_token"], "PlainOne")
        self.assertEqual((waiting.verification_required, waiting.email), (True, "plain@kyuucon.example"))
        row = self.query_one("SELECT email_verified_at FROM public.users WHERE kyuucon_sub = 'ks_t_plain'")
        self.assertIsNone(row["email_verified_at"])

        blank = self.account("ks_t_blank", "Blank", "not an address", verified=False)
        token = self.sign_in(blank)["onboarding_token"]
        with self.assertRaises(ApiError) as caught:
            self.complete(token, "BlankOne")
        self.assertEqual((caught.exception.status_code, caught.exception.code), (422, "EMAIL_REQUIRED"))
        self.assertTrue(self.complete(token, "BlankOne", email="blank@test.id").verification_required)

    def test_linking_confirms_an_unverified_sign_up(self) -> None:
        self.run_sql(
            """INSERT INTO public.users (email, username, password_hash)
               VALUES ('waiting@kyuucon.example', 'WaitingOne', 'x')"""
        )
        out = self.sign_in(self.account("ks_t_waiting", "Waiting", "waiting@kyuucon.example"))
        self.assertEqual(out.get("linked"), "1")
        self.assertEqual(self.redeem(out["login_ticket"]).user.username, "WaitingOne")

    def test_sso_account_cannot_password_login(self) -> None:
        from app.schemas import LoginRequest

        acct = self.account("ks_t_nopw", "No Password", "nopw@kyuucon.example")
        self.complete(self.sign_in(acct)["onboarding_token"], "NoPasswordUser")
        payload = LoginRequest(email="nopw@kyuucon.example", password="OAUTH_KYUUCON")
        self.assert_http(
            401, lambda: asyncio.run(self.session_routes.login(payload, fake_request(), self.request_conn))
        )

    def test_live_mode_exchange_sends_secret_and_verifier(self) -> None:
        """Live code path against an httpx.MockTransport KYUUCON."""
        import httpx

        seen: list[dict[str, str]] = []

        def transport(request: httpx.Request) -> httpx.Response:
            if request.url.path.endswith("/oauth/token"):
                seen.append({k: v[0] for k, v in parse_qs(request.content.decode()).items()})
            return self.mock.mock_provider.handle(request)

        live = dataclasses.replace(self.sso_settings, mode="live")
        patched = dataclasses.replace(self.sso.settings, kyuucon_sso=live)
        with mock.patch.object(self.auth, "settings", patched), mock.patch.object(self.sso, "settings", patched):
            self.sso.set_transport_override(httpx.MockTransport(transport))
            try:
                with self.request_conn() as conn:
                    location = self.start_response(conn, "/events").authorize_url
                self.assertTrue(location.startswith("https://kyuucon.jagadsaga.group/oauth/authorize?"), location)
                params = {k: v[0] for k, v in parse_qs(urlsplit(location).query).items()}
                code = self.authorize(params, self.account("ks_t_live", "Live User", "live@kyuucon.example"))
                out = self.callback(code, params["state"])
            finally:
                self.sso.set_transport_override(None)
        self.assertIn("onboarding_token", out)
        self.assertEqual(len(seen), 1)
        form = seen[0]
        self.assertEqual(form["grant_type"], "authorization_code")
        self.assertEqual(form["client_secret"], "rallypos-test-secret")
        self.assertEqual(form["redirect_uri"], live.redirect_uri)
        self.assertEqual(self.sso.code_challenge_s256(form["code_verifier"]), params["code_challenge"])

    def test_disabled_sso_rejects_everything(self) -> None:
        off = dataclasses.replace(self.sso_settings, enabled_flag=False)
        patched = dataclasses.replace(self.sso.settings, kyuucon_sso=off)
        with mock.patch.object(self.auth, "settings", patched):
            self.assertFalse(self.auth.kyuucon_config().enabled)
            with self.request_conn() as conn:
                detail = self.assert_http(404, self.start_response, conn, None)
            self.assertEqual(detail, self.sso.SSO_DISABLED_MESSAGE)
            self.assert_http(404, self.complete, "x" * 40, "Whoever")

    def test_migration_013_idempotent_on_existing_database(self) -> None:
        # Simulate a database from before migration 013, then apply it twice.
        self.run_sql("DROP TABLE IF EXISTS public.oauth_states")
        self.run_sql("DROP INDEX IF EXISTS public.idx_users_kyuucon_sub")
        self.run_sql("ALTER TABLE public.users DROP CONSTRAINT IF EXISTS users_kyuucon_sub_format")
        self.run_sql("ALTER TABLE public.users DROP COLUMN IF EXISTS kyuucon_sub CASCADE")
        sql = MIGRATION_013.read_text(encoding="utf-8")
        self.run_sql(sql)
        self.run_sql(sql)  # no-op
        cols = self.query_one(
            """
            SELECT COUNT(*) AS n FROM information_schema.columns
            WHERE table_schema = 'public' AND table_name = 'users' AND column_name = 'kyuucon_sub'
            """
        )
        self.assertEqual(cols["n"], 1)
        idx = self.query_one("SELECT indexdef FROM pg_indexes WHERE indexname = 'idx_users_kyuucon_sub'")
        self.assertIn("UNIQUE", idx["indexdef"])
        self.assertIsNotNone(self.query_one("SELECT to_regclass('public.oauth_states') AS t")["t"])
        # Uniqueness holds; NULL stays allowed for many accounts.
        self.run_sql("UPDATE public.users SET kyuucon_sub = 'ks_dup' WHERE id = %s", (SORA_ID,))
        with self.assertRaises(self.psycopg.errors.UniqueViolation):
            self.run_sql("UPDATE public.users SET kyuucon_sub = 'ks_dup' WHERE id = %s", (NADIA_ID,))
        self.run_sql("UPDATE public.users SET kyuucon_sub = NULL WHERE kyuucon_sub = 'ks_dup'")


if __name__ == "__main__":
    unittest.main()
