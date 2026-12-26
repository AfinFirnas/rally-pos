"""Security hardening: demo sign-in gating, JWT secret policy, session
revocation, bootstrap redaction and the require_booth ownership contract.

Pure unit tests (no database): a tiny fake connection stands in for psycopg.
"""

from __future__ import annotations

import ast
import dataclasses
import inspect
import os
import unittest
from contextlib import contextmanager, nullcontext
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Callable, Iterator
from unittest import mock

import jwt
from fastapi import HTTPException
from psycopg import errors as pg_errors

from app import config
from app.identity import dependencies, passwords, tokens
from app.identity.routes import session as session_routes
from app.events import visibility

BACKEND_DIR = Path(__file__).resolve().parents[1]
USER_ID = "20000000-0000-4000-8000-000000000201"
OTHER_ID = "20000000-0000-4000-8000-000000000999"
EVENT_ID = "10000000-0000-4000-8000-000000000002"


# ----------------------------------------------------------------------------
# Helpers
# ----------------------------------------------------------------------------
@contextmanager
def patched_settings(**changes: Any) -> Iterator[None]:
    """Swap the frozen Settings object everywhere it was imported by name."""
    new = dataclasses.replace(config.settings, **changes)
    with (
        mock.patch.object(passwords, "settings", new),
        mock.patch.object(tokens, "settings", new),
        mock.patch.object(session_routes, "settings", new),
    ):
        yield


class FakeCursor:
    def __init__(self, conn: "FakeConn") -> None:
        self.conn = conn
        self.connection = conn
        self._rows: list[dict[str, Any]] = []

    def __enter__(self) -> "FakeCursor":
        return self

    def __exit__(self, *exc: Any) -> None:
        return None

    def execute(self, sql: str, params: Any = ()) -> None:
        self.conn.executed.append((" ".join(sql.split()), params))
        self._rows = list(self.conn.respond(sql, params))

    def fetchone(self) -> dict[str, Any] | None:
        return self._rows[0] if self._rows else None

    def fetchall(self) -> list[dict[str, Any]]:
        return self._rows


class FakeConn:
    def __init__(self, respond: Callable[[str, Any], list[dict[str, Any]]]) -> None:
        self.respond = respond
        self.executed: list[tuple[str, Any]] = []
        self.rollbacks = 0

    def cursor(self) -> FakeCursor:
        return FakeCursor(self)

    def transaction(self) -> Any:
        return nullcontext()

    def rollback(self) -> None:
        self.rollbacks += 1


def user_row(**overrides: Any) -> dict[str, Any]:
    row = {
        "id": USER_ID,
        "email": "rizky@example.test",
        "username": "RizkyPratama",
        "password_hash": "pbkdf2_sha256$x$y",
        "active_view_mode": "buyer",
        "anonymous_leaderboard": False,
        "avatar_url": "/a.webp",
        "lifetime_actual_spent_idr": 1000,
        "tokens_valid_after": None,
    }
    row.update(overrides)
    return row


def db_with(user: dict[str, Any] | None, *, revoked: set[str] | None = None) -> FakeConn:
    revoked = revoked or set()

    def respond(sql: str, params: Any) -> list[dict[str, Any]]:
        if sql.lstrip().startswith("SELECT") and "FROM public.revoked_tokens" in sql:
            return [{"?column?": 1}] if params[0] in revoked else []
        if "FROM public.users" in sql:
            return [user] if user else []
        return []  # role assignments, inserts, deletes

    return FakeConn(respond)


# ----------------------------------------------------------------------------
# 1. JWT secret policy and demo flag (config)
# ----------------------------------------------------------------------------
class ConfigTests(unittest.TestCase):
    STRONG = "s" * 48

    def load(self, **env: str) -> config.Settings:
        """load_settings() with exactly these security variables set."""
        with mock.patch.dict(os.environ):  # restores everything on exit
            for key in ("APP_ENV", "JWT_SECRET", "ALLOW_DEMO_LOGIN", "EMAIL_DELIVERY_MODE"):
                os.environ.pop(key, None)
            os.environ.update(env)
            return config.load_settings()

    def test_weak_secret_refused_outside_development(self) -> None:
        for app_env in ("production", "prod", "staging", ""):
            for secret in ("", config.DEFAULT_JWT_SECRET, "short-secret"):
                with self.subTest(app_env=app_env, secret=secret):
                    with self.assertRaises(config.InsecureConfigError):
                        self.load(APP_ENV=app_env, JWT_SECRET=secret)

    def test_missing_app_env_is_not_development(self) -> None:
        with self.assertRaises(config.InsecureConfigError):
            self.load(JWT_SECRET=config.DEFAULT_JWT_SECRET)

    def test_strong_secret_accepted_everywhere(self) -> None:
        self.assertTrue(self.load(APP_ENV="production", JWT_SECRET=self.STRONG).is_production)
        self.assertEqual(self.load(JWT_SECRET=self.STRONG).app_env, "unset")

    def test_weak_secret_tolerated_in_development(self) -> None:
        self.assertEqual(self.load(APP_ENV="development").jwt_secret, config.DEFAULT_JWT_SECRET)

    def test_demo_login_needs_flag_and_development(self) -> None:
        self.assertFalse(self.load(APP_ENV="development").demo_login_enabled)
        self.assertTrue(self.load(APP_ENV="development", ALLOW_DEMO_LOGIN="1").demo_login_enabled)
        self.assertFalse(
            self.load(APP_ENV="production", JWT_SECRET=self.STRONG, ALLOW_DEMO_LOGIN="1").demo_login_enabled
        )
        self.assertFalse(self.load(JWT_SECRET=self.STRONG, ALLOW_DEMO_LOGIN="1").demo_login_enabled)


# ----------------------------------------------------------------------------
# 2. Demo sign-in and password verification
# ----------------------------------------------------------------------------
class PasswordAndDemoTests(unittest.TestCase):
    def test_demo_hashes_rejected_when_demo_login_disabled(self) -> None:
        with patched_settings(demo_login_enabled=False):
            self.assertFalse(passwords.verify_password("anything", "DEMO_HASH_ADMIN"))
            self.assertFalse(passwords.verify_password("pw", "DEMO_PW_pw"))

    def test_demo_hashes_accepted_when_enabled(self) -> None:
        with patched_settings(demo_login_enabled=True):
            self.assertTrue(passwords.verify_password("anything", "DEMO_HASH_ADMIN"))
            self.assertTrue(passwords.verify_password("pw", "DEMO_PW_pw"))
            self.assertFalse(passwords.verify_password("nope", "DEMO_PW_pw"))
            self.assertFalse(passwords.verify_password("", "DEMO_HASH_ADMIN"))

    def test_unknown_formats_never_compared_as_plaintext(self) -> None:
        for stored in ("hunter2", "OAUTH_google_123", "SUPABASE_AUTH_MANAGED"):
            with self.subTest(stored=stored):
                self.assertFalse(passwords.verify_password(stored, stored))

    def test_pbkdf2_round_trip(self) -> None:
        stored = passwords.hash_password("correct horse")
        self.assertTrue(passwords.verify_password("correct horse", stored))
        self.assertFalse(passwords.verify_password("wrong horse", stored))

    def test_demo_endpoint_is_404_when_disabled(self) -> None:
        from app.schemas import DemoAuthRequest

        with patched_settings(demo_login_enabled=False):
            with self.assertRaises(HTTPException) as ctx:
                session_routes.login_demo(DemoAuthRequest(preset="admin"), conn=None)  # type: ignore[arg-type]
        self.assertEqual(ctx.exception.status_code, 404)


# ----------------------------------------------------------------------------
# 3. Session tokens: logout and password-change cut-off
# ----------------------------------------------------------------------------
class SessionRevocationTests(unittest.TestCase):
    def setUp(self) -> None:
        tokens._REVOKED_JTIS.clear()

    def token(self, *, now: datetime | None = None) -> str:
        return tokens.create_access_token({"id": USER_ID, "email": "x@example.test", "roles": []}, now=now)

    def test_valid_token_authenticates(self) -> None:
        user = tokens.authenticate_token(db_with(user_row()), self.token())
        self.assertEqual(user["id"], USER_ID)

    def test_token_without_jti_rejected(self) -> None:
        now = int(datetime.now(timezone.utc).timestamp())
        bare = jwt.encode(
            {"sub": USER_ID, "iat": now, "exp": now + 60}, config.settings.jwt_secret, algorithm="HS256"
        )
        with self.assertRaises(HTTPException) as ctx:
            tokens.authenticate_token(db_with(user_row()), bare)
        self.assertEqual(ctx.exception.status_code, 401)

    def test_logout_persists_jti_and_rejects_token(self) -> None:
        token = self.token()
        jti = jwt.decode(token, options={"verify_signature": False})["jti"]
        conn = db_with(user_row())
        tokens.revoke_token(conn, token)
        inserts = [p for sql, p in conn.executed if sql.startswith("INSERT INTO public.revoked_tokens")]
        self.assertEqual(inserts[0][0], jti)

        # Another worker / after restart: only the database knows.
        tokens._REVOKED_JTIS.clear()
        with self.assertRaises(HTTPException) as ctx:
            tokens.authenticate_token(db_with(user_row(), revoked={jti}), token)
        self.assertEqual(ctx.exception.status_code, 401)

    def test_revocation_is_keyed_by_jti_not_raw_token(self) -> None:
        token = self.token()
        tokens.revoke_token(db_with(user_row()), token)
        claims = jwt.decode(token, config.settings.jwt_secret, algorithms=["HS256"])
        # Same claims re-encoded (different bytes) must stay signed out.
        reencoded = jwt.encode(claims, config.settings.jwt_secret, algorithm="HS256", headers={"x": 1})
        self.assertNotEqual(reencoded, token)
        with self.assertRaises(HTTPException):
            tokens.authenticate_token(db_with(user_row()), reencoded)

    def test_logout_before_migration_010_falls_back_to_memory(self) -> None:
        def respond(sql: str, params: Any) -> list[dict[str, Any]]:
            if "revoked_tokens" in sql:
                raise pg_errors.UndefinedTable("relation does not exist")
            if "FROM public.users" in sql:
                return [user_row()]
            return []

        token = self.token()
        tokens.revoke_token(FakeConn(respond), token)
        with self.assertRaises(HTTPException):
            tokens.authenticate_token(FakeConn(respond), token)

    def test_password_change_cutoff_rejects_older_tokens_only(self) -> None:
        changed_at = datetime.now(timezone.utc).replace(microsecond=0)
        old = self.token(now=changed_at - timedelta(minutes=5))
        fresh = self.token(now=changed_at)
        conn_user = user_row(tokens_valid_after=changed_at)
        with self.assertRaises(HTTPException) as ctx:
            tokens.authenticate_token(db_with(conn_user), old)
        self.assertEqual(ctx.exception.status_code, 401)
        self.assertEqual(tokens.authenticate_token(db_with(conn_user), fresh)["id"], USER_ID)

    def test_end_other_sessions_stores_whole_second_cutoff(self) -> None:
        conn = db_with(user_row())
        now = datetime(2026, 12, 12, 10, 0, 0, 900_000, tzinfo=timezone.utc)
        self.assertTrue(tokens.end_other_sessions(conn, USER_ID, now=now))
        sql, params = conn.executed[-1]
        self.assertIn("tokens_valid_after", sql)
        self.assertEqual(params[0], now.replace(microsecond=0))


# ----------------------------------------------------------------------------
# 4. GET /api/events redaction
# ----------------------------------------------------------------------------
class BootstrapRedactionTests(unittest.TestCase):
    viewer = {"id": OTHER_ID, "roles": ["buyer"], "event_roles": []}
    organizer = {"id": OTHER_ID, "roles": ["organizer"], "event_roles": []}

    def participant(self) -> dict[str, Any]:
        return {"user_id": USER_ID, "event_id": EVENT_ID, "qr_code": "EV-ABC234", "actual_spent_idr": 5}

    def test_other_users_lose_email(self) -> None:
        out = visibility.sanitize_user_for_viewer(user_row(), self.viewer)
        self.assertEqual(out["email"], "")
        self.assertEqual(out["username"], "RizkyPratama")
        self.assertEqual(visibility.sanitize_user_for_viewer(user_row(), None)["email"], "")

    def test_owner_and_organizer_keep_email(self) -> None:
        owner = {"id": USER_ID, "roles": ["buyer"], "event_roles": []}
        self.assertEqual(visibility.sanitize_user_for_viewer(user_row(), owner)["email"], "rizky@example.test")
        self.assertEqual(visibility.sanitize_user_for_viewer(user_row(), self.organizer)["email"], "rizky@example.test")

    def test_anonymous_users_lose_handle_and_photo(self) -> None:
        out = visibility.sanitize_user_for_viewer(user_row(anonymous_leaderboard=True), None)
        self.assertEqual(out["username"], "Anonymous")
        self.assertIsNone(out["avatar_url"])

    def test_pass_code_only_for_owner_organizer_and_the_booth_that_scanned_it(self) -> None:
        self.assertEqual(visibility.sanitize_participant_for_viewer(self.participant(), None)["qr_code"], "")
        self.assertEqual(visibility.sanitize_participant_for_viewer(self.participant(), self.viewer)["qr_code"], "")
        booth_view = visibility.sanitize_participant_for_viewer(self.participant(), self.viewer, scanned=True)
        self.assertEqual(booth_view["qr_code"], "EV-ABC234")
        self.assertEqual((booth_view["actual_spent_idr"], booth_view["leaderboard_idr"]), (0, 0))
        organizer_view = visibility.sanitize_participant_for_viewer(self.participant(), self.organizer)
        self.assertEqual(organizer_view["qr_code"], "EV-ABC234")


# ----------------------------------------------------------------------------
# 5. require_booth routes must check ownership
# ----------------------------------------------------------------------------
OWNERSHIP_MARKERS = ("owner_user_id", "fetch_user_booth")
APP_DIR = BACKEND_DIR / "app"
# Every folder that holds HTTP routes, old layout and per-domain packages.
ROUTE_FILES = sorted(
    {
        *(APP_DIR / "routers").glob("*.py"),
        *APP_DIR.glob("*/routes/*.py"),
    }
)


class _Module:
    """One app module: its top-level functions and where its imported names come from."""

    _cache: dict[Path, "_Module"] = {}

    def __init__(self, path: Path) -> None:
        tree = ast.parse(path.read_text(encoding="utf-8"))
        self.path = path
        self.funcs = {n.name: n for n in tree.body if isinstance(n, ast.FunctionDef)}
        self.imports: dict[str, tuple[Path, str]] = {}
        for node in tree.body:
            if isinstance(node, ast.ImportFrom) and node.level:
                base = path.parent
                for _ in range(node.level - 1):
                    base = base.parent
                target = base.joinpath(*(node.module or "").split(".")) if node.module else base
                for alias in node.names:
                    module_file = target.with_suffix(".py")
                    if module_file.is_file():
                        self.imports[alias.asname or alias.name] = (module_file, alias.name)

    @classmethod
    def load(cls, path: Path) -> "_Module":
        if path not in cls._cache:
            cls._cache[path] = cls(path)
        return cls._cache[path]

    def resolve(self, name: str) -> tuple["_Module", ast.FunctionDef] | None:
        if name in self.funcs:
            return self, self.funcs[name]
        if name in self.imports:
            module_file, original = self.imports[name]
            module = _Module.load(module_file)
            if original in module.funcs:
                return module, module.funcs[original]
        return None


def _uses_require_booth(fn: ast.FunctionDef) -> bool:
    for default in [*fn.args.defaults, *fn.args.kw_defaults]:
        if (
            isinstance(default, ast.Call)
            and getattr(default.func, "id", None) == "Depends"
            and default.args
            and getattr(default.args[0], "id", None) in ("require_booth", "require_booth_or_cashier")
        ):
            return True
    return False


def _checks_ownership(
    module: _Module,
    fn: ast.FunctionDef,
    seen: set[tuple[Path, str]],
    markers: tuple[str, ...] = OWNERSHIP_MARKERS,
) -> bool:
    """True when fn, or a function it calls (followed across app modules), checks ownership."""
    key = (module.path, fn.name)
    if key in seen:
        return False
    seen.add(key)
    if any(marker in ast.unparse(fn) for marker in markers):
        return True
    for node in ast.walk(fn):
        if isinstance(node, ast.Call) and isinstance(node.func, ast.Name):
            found = module.resolve(node.func.id)
            if found and _checks_ownership(*found, seen, markers):
                return True
    return False


class RequireBoothContractTests(unittest.TestCase):
    def test_every_require_booth_route_checks_ownership(self) -> None:
        checked = 0
        for path in ROUTE_FILES:
            module = _Module.load(path)
            for fn in module.funcs.values():
                if not _uses_require_booth(fn):
                    continue
                checked += 1
                with self.subTest(route=f"{path.relative_to(APP_DIR)}:{fn.name}"):
                    self.assertTrue(
                        _checks_ownership(module, fn, set()),
                        "require_booth only proves the merchant role, which any user can self-grant. "
                        "Check that the caller owns the booth/brand/order (or is an organizer).",
                    )
        self.assertGreater(checked, 5)

    def test_every_route_open_to_cashiers_keeps_them_to_their_booth(self) -> None:
        """Phase 25: owning the booth is not enough, a locked device belongs to one of them."""
        checked = 0
        for path in ROUTE_FILES:
            module = _Module.load(path)
            for fn in module.funcs.values():
                if "require_booth_or_cashier" not in ast.unparse(fn.args):
                    continue
                checked += 1
                with self.subTest(route=f"{path.relative_to(APP_DIR)}:{fn.name}"):
                    self.assertTrue(
                        _checks_ownership(module, fn, set(), ("require_booth_in_scope", "require_event_in_scope")),
                        "This route lets a device in Cashier Mode in without checking which booth it is locked to.",
                    )
        self.assertEqual(checked, 7)

    def test_require_booth_docstring_states_contract(self) -> None:
        for guard in (dependencies.require_booth, dependencies.require_booth_or_cashier):
            self.assertIn("NOT an authorization check", inspect.getdoc(guard) or "")


if __name__ == "__main__":
    unittest.main()
