"""Phase 5 account & privacy settings: pure rules plus route handlers on a fake DB.

Runs without PostgreSQL:

    python -m pytest tests -q

The real-database counterpart is tests/test_phase5_account_db.py.
"""

from __future__ import annotations

import sys
from contextlib import contextmanager
from pathlib import Path
from typing import Any, Callable, Iterator

import pytest

BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

from fastapi import HTTPException  # noqa: E402
from psycopg import errors as pg_errors  # noqa: E402
from pydantic import ValidationError  # noqa: E402

from app.identity.display_names import normalize_display_name  # noqa: E402
from app.identity.passwords import (  # noqa: E402
    account_has_password,
    hash_password,
    validate_new_password,
    verify_password,
)
from app.identity.privacy import (  # noqa: E402
    ANONYMOUS_HANDLE,
    anonymize_leaderboard_entries,
    is_anonymous_on_leaderboard,
)
from app.sales.rules import compute_leaderboard_standing  # noqa: E402
from app.identity.routes.profile import change_password, update_me  # noqa: E402
from app.routers.leaderboard import get_event_leaderboard  # noqa: E402
from app.schemas import ChangePasswordRequest, UpdateProfileRequest, UserOut  # noqa: E402

USER_ID = "20000000-0000-4000-8000-000000000201"
EVENT_ID = "10000000-0000-4000-8000-000000000002"


def user_row(**overrides: Any) -> dict[str, Any]:
    row: dict[str, Any] = {
        "id": USER_ID,
        "email": "buyer@test.id",
        "username": "RallyRunner",
        "password_hash": hash_password("old-password"),
        "roles": ["buyer"],
        "event_roles": [],
        "active_view_mode": "buyer",
        "lifetime_actual_spent_idr": 0,
        "lifetime_sales_idr": 0,
        "events_count": 0,
        "earned_badges": [],
        "anonymous_leaderboard": False,
        "created_at": "2026-01-01T00:00:00Z",
        "updated_at": "2026-01-01T00:00:00Z",
    }
    row.update(overrides)
    return row


# ----------------------------------------------------------------------------
# Minimal psycopg stand-in: a handler maps (sql, params) -> rows or exception.
# ----------------------------------------------------------------------------
Handler = Callable[[str, tuple[Any, ...]], Any]


class FakeCursor:
    def __init__(self, conn: "FakeConn") -> None:
        self.conn = conn
        self._rows: list[dict[str, Any]] = []

    def __enter__(self) -> "FakeCursor":
        return self

    def __exit__(self, *exc: Any) -> None:
        return None

    def execute(self, sql: str, params: tuple[Any, ...] = ()) -> None:
        normalized = " ".join(sql.split())
        self.conn.executed.append((normalized, tuple(params)))
        if "user_role_assignments" in normalized:
            self._rows = []  # attach_roles(): no assignments needed for these tests
            return
        result = self.conn.handler(normalized, tuple(params))
        if isinstance(result, BaseException):
            raise result
        self._rows = list(result or [])

    def fetchone(self) -> dict[str, Any] | None:
        return self._rows[0] if self._rows else None

    def fetchall(self) -> list[dict[str, Any]]:
        return list(self._rows)


class FakeConn:
    def __init__(self, handler: Handler) -> None:
        self.handler = handler
        self.executed: list[tuple[str, tuple[Any, ...]]] = []

    def cursor(self) -> FakeCursor:
        return FakeCursor(self)

    @contextmanager
    def transaction(self) -> Iterator[None]:
        yield

    def statements(self, prefix: str) -> list[tuple[str, tuple[Any, ...]]]:
        return [(sql, p) for sql, p in self.executed if sql.startswith(prefix)]


def no_db(sql: str, params: tuple[Any, ...]) -> Any:
    raise AssertionError(f"unexpected query: {sql}")


# ============================================================================
# Display name rules
# ============================================================================


@pytest.mark.parametrize(
    ("raw", "expected"),
    [
        ("  Kitsune Ink  ", "Kitsune Ink"),
        ("Rally\t  Runner", "Rally Runner"),
        ("ab", "ab"),
        ("x" * 32, "x" * 32),
    ],
)
def test_display_name_is_trimmed_and_collapsed(raw: str, expected: str) -> None:
    assert normalize_display_name(raw) == expected


@pytest.mark.parametrize("raw", ["", " a ", "a", "x" * 33, "   "])
def test_display_name_length_is_2_to_32(raw: str) -> None:
    with pytest.raises(ValueError, match="2-32 characters"):
        normalize_display_name(raw)


@pytest.mark.parametrize("raw", ["Anonymous", "anonymous", " ANONYMOUS "])
def test_display_name_cannot_impersonate_anonymous(raw: str) -> None:
    with pytest.raises(ValueError, match="reserved"):
        normalize_display_name(raw)


def test_display_name_rejects_control_characters() -> None:
    with pytest.raises(ValueError, match="control characters"):
        normalize_display_name("Bad\x00Name")


def test_update_profile_request_accepts_display_name_alias() -> None:
    req = UpdateProfileRequest.model_validate({"display_name": "  New Handle "})
    assert req.username == "New Handle"
    assert req.anonymous_leaderboard is None


def test_update_profile_request_requires_a_field() -> None:
    with pytest.raises(ValidationError, match="Nothing to update"):
        UpdateProfileRequest.model_validate({})


def test_update_profile_request_rejects_invalid_name() -> None:
    with pytest.raises(ValidationError, match="2-32 characters"):
        UpdateProfileRequest.model_validate({"username": "x"})


# ============================================================================
# UserOut: privacy flag fallback and has_password
# ============================================================================


def test_user_out_defaults_anonymous_flag_when_column_missing() -> None:
    row = user_row()
    del row["anonymous_leaderboard"]  # database without migration 003
    assert UserOut.model_validate(row).anonymous_leaderboard is False


def test_user_out_reports_has_password_and_still_redacts_hash() -> None:
    out = UserOut.model_validate(user_row())
    assert out.has_password is True
    assert out.password_hash == ""
    assert "has_password" in out.model_dump()


@pytest.mark.parametrize(
    ("stored", "expected"),
    [
        ("pbkdf2_sha256$salt$abc", True),
        ("DEMO_HASH_BUYER", True),
        ("DEMO_PW_secret", True),
        ("", False),
        (None, False),
        ("OAUTH_GOOGLE", False),
        ("GOOGLE_1234567890", False),
    ],
)
def test_account_has_password(stored: str | None, expected: bool) -> None:
    assert account_has_password(stored) is expected
    assert UserOut.model_validate(user_row(password_hash=stored)).has_password is expected


# ============================================================================
# PATCH /api/auth/me
# ============================================================================


def test_update_me_renames_and_returns_updated_user() -> None:
    def handler(sql: str, params: tuple[Any, ...]) -> Any:
        if sql.startswith("SELECT 1 FROM public.users"):
            return []  # name is free
        if sql.startswith("UPDATE public.users"):
            return [user_row(username=params[0])]
        return no_db(sql, params)

    conn = FakeConn(handler)
    res = update_me(UpdateProfileRequest(username="  Night Owl "), user_row(), conn)  # type: ignore[arg-type]

    assert res.user is not None and res.user.username == "Night Owl"
    (uniqueness_sql, uniqueness_params), = conn.statements("SELECT 1 FROM public.users")
    assert "LOWER(TRIM(username)) = LOWER(TRIM(%s))" in uniqueness_sql and "id <> %s" in uniqueness_sql
    assert uniqueness_params == ("Night Owl", USER_ID)
    (update_sql, update_params), = conn.statements("UPDATE public.users")
    assert "username = %s" in update_sql and "anonymous_leaderboard" not in update_sql
    assert update_params == ("Night Owl", USER_ID)


def test_update_me_rejects_a_taken_name_case_insensitively() -> None:
    def handler(sql: str, params: tuple[Any, ...]) -> Any:
        if sql.startswith("SELECT 1 FROM public.users"):
            return [{"id": "someone-else"}]
        return no_db(sql, params)

    conn = FakeConn(handler)
    with pytest.raises(HTTPException) as ctx:
        update_me(UpdateProfileRequest(username="kitsuneink"), user_row(), conn)  # type: ignore[arg-type]
    assert ctx.value.status_code == 409
    assert conn.statements("UPDATE") == []


def test_update_me_maps_unique_violation_race_to_409() -> None:
    def handler(sql: str, params: tuple[Any, ...]) -> Any:
        if sql.startswith("SELECT 1 FROM public.users"):
            return []
        return pg_errors.UniqueViolation("duplicate key value violates unique constraint")

    with pytest.raises(HTTPException) as ctx:
        update_me(UpdateProfileRequest(username="Racer"), user_row(), FakeConn(handler))  # type: ignore[arg-type]
    assert ctx.value.status_code == 409


def test_update_me_toggles_leaderboard_privacy_without_a_rename_check() -> None:
    def handler(sql: str, params: tuple[Any, ...]) -> Any:
        if sql.startswith("UPDATE public.users"):
            return [user_row(anonymous_leaderboard=params[0])]
        return no_db(sql, params)

    conn = FakeConn(handler)
    res = update_me(
        UpdateProfileRequest(anonymous_leaderboard=True), user_row(), conn  # type: ignore[arg-type]
    )
    assert res.user is not None and res.user.anonymous_leaderboard is True
    assert conn.statements("SELECT 1 FROM public.users") == []


def test_update_me_same_name_is_a_no_op() -> None:
    conn = FakeConn(no_db)
    res = update_me(UpdateProfileRequest(username="RallyRunner"), user_row(), conn)  # type: ignore[arg-type]
    assert res.user is not None and res.user.username == "RallyRunner"
    assert conn.executed == []


def test_update_me_before_migration_003_is_a_clean_503() -> None:
    def handler(sql: str, params: tuple[Any, ...]) -> Any:
        return pg_errors.UndefinedColumn('column "anonymous_leaderboard" does not exist')

    with pytest.raises(HTTPException) as ctx:
        update_me(
            UpdateProfileRequest(anonymous_leaderboard=True), user_row(), FakeConn(handler)  # type: ignore[arg-type]
        )
    assert ctx.value.status_code == 503
    assert "003" in str(ctx.value.detail)


# ============================================================================
# POST /api/auth/change-password
# ============================================================================


def test_new_password_rules() -> None:
    validate_new_password("old-password", "brand-new-pass")
    with pytest.raises(ValueError, match="at least 8"):
        validate_new_password("old-password", "short")
    with pytest.raises(ValueError, match="different"):
        validate_new_password("same-password", "same-password")
    with pytest.raises(ValueError, match="only spaces"):
        validate_new_password("old-password", " " * 10)


def test_change_password_stores_a_new_verifiable_hash() -> None:
    conn = FakeConn(lambda sql, params: [])
    res = change_password(
        ChangePasswordRequest(current_password="old-password", new_password="brand-new-pass"),
        user_row(),
        conn,  # type: ignore[arg-type]
    )
    assert res.ok is True
    assert res.token  # fresh session for this device
    (_, (new_hash, user_id)), (cutoff_sql, (cutoff, cutoff_user)) = conn.statements("UPDATE public.users")
    assert user_id == USER_ID
    # Every older session of the account is signed out.
    assert "tokens_valid_after" in cutoff_sql and cutoff_user == USER_ID and cutoff.microsecond == 0
    assert new_hash.startswith("pbkdf2_sha256$")
    assert verify_password("brand-new-pass", new_hash)
    assert not verify_password("old-password", new_hash)


def test_change_password_rejects_wrong_current_password() -> None:
    conn = FakeConn(no_db)
    with pytest.raises(HTTPException) as ctx:
        change_password(
            ChangePasswordRequest(current_password="guess", new_password="brand-new-pass"),
            user_row(),
            conn,  # type: ignore[arg-type]
        )
    assert ctx.value.status_code == 403
    assert conn.executed == []


def test_change_password_rejects_weak_new_password() -> None:
    with pytest.raises(HTTPException) as ctx:
        change_password(
            ChangePasswordRequest(current_password="old-password", new_password="short"),
            user_row(),
            FakeConn(no_db),  # type: ignore[arg-type]
        )
    assert ctx.value.status_code == 422


def test_change_password_unavailable_for_google_only_accounts() -> None:
    with pytest.raises(HTTPException) as ctx:
        change_password(
            ChangePasswordRequest(current_password="anything", new_password="brand-new-pass"),
            user_row(password_hash="OAUTH_GOOGLE"),
            FakeConn(no_db),  # type: ignore[arg-type]
        )
    assert ctx.value.status_code == 400
    assert "Google" in str(ctx.value.detail)


# ============================================================================
# GET /api/events/{event_id}/leaderboard
# ============================================================================


def lb_row(user_id: str, username: str, idr: int, stamps: int, **extra: Any) -> dict[str, Any]:
    return {
        "participant_id": f"p-{user_id}",
        "event_id": EVENT_ID,
        "user_id": user_id,
        "username": username,
        "points": idr,
        "leaderboard_idr": idr,
        "streak_expires_at": None,
        "stamps_count": stamps,
        **extra,
    }


def test_anonymizing_happens_after_ranking() -> None:
    rows = [
        lb_row("u1", "Zed", 100, 1, anonymous_leaderboard=True),
        lb_row("u2", "Amy", 100, 1, anonymous_leaderboard=False),
        lb_row("u3", "Top", 500, 0),  # no flag at all: pre-migration row
    ]
    anonymous = {r["user_id"] for r in rows if is_anonymous_on_leaderboard(r)}
    ranked = anonymize_leaderboard_entries(compute_leaderboard_standing(rows), anonymous, viewer_id="u2")

    assert [(e["participant_id"], e["username"], e["rank_position"]) for e in ranked] == [
        ("p-u3", "Top", 1),
        ("p-u2", "Amy", 2),
        ("p-u1", ANONYMOUS_HANDLE, 3),  # tie-break still used the real handle
    ]
    # Only the viewer's own account id and Rupiah total are on the board.
    assert [e["user_id"] in {"u1", "u2", "u3"} for e in ranked] == [False, True, False]
    assert [e["leaderboard_idr"] for e in ranked] == [0, 100, 0]


def test_leaderboard_endpoint_masks_opted_out_handles() -> None:
    rows = [
        lb_row("u1", "SecretFan", 300, 2, anonymous_leaderboard=True),
        lb_row("u2", "OpenFan", 200, 1, anonymous_leaderboard=False),
    ]

    def handler(sql: str, params: tuple[Any, ...]) -> Any:
        if sql.startswith("SELECT * FROM public.events"):
            return [{"id": EVENT_ID, "status": "active", "min_stamp_spend_idr": 20_000}]
        if "FROM public.transactions" in sql:
            return [
                {"id": f"tx-{i}", "participant_id": pid, "tenant_event_id": "b1", "actual_amount_idr": amount,
                 "multiplier_applied": 1, "hidden_bounty_bonus_idr": 0, "status": "completed",
                 "created_at": f"2026-12-05T0{i}:00:00Z"}
                for i, (pid, amount) in enumerate([("p-u1", 100_000), ("p-u2", 20_000)])
            ]
        if "FROM public.event_participants" in sql:
            assert "to_jsonb(u) ->> 'anonymous_leaderboard'" in sql
            assert "actual_spent_idr" not in sql
            return rows
        return no_db(sql, params)

    res = get_event_leaderboard(EVENT_ID, None, FakeConn(handler))  # type: ignore[arg-type]
    assert [(e.username, e.rank_position) for e in res.entries] == [
        (ANONYMOUS_HANDLE, 1),
        ("OpenFan", 2),
    ]
    assert [e.points for e in res.entries] == [150, 110]
    assert "SecretFan" not in res.model_dump_json()


def test_leaderboard_endpoint_404_for_unknown_event() -> None:
    with pytest.raises(HTTPException) as ctx:
        get_event_leaderboard(EVENT_ID, None, FakeConn(lambda sql, params: []))  # type: ignore[arg-type]
    assert ctx.value.status_code == 404
