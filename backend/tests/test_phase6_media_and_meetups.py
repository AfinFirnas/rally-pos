"""Phase 6 media & live meetups: pure rules plus route handlers on a fake DB.

Runs without PostgreSQL:

    python -m pytest tests -q

The real-database counterpart is tests/test_phase6_media_meetups_db.py.
"""

from __future__ import annotations

import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

import pytest

BACKEND_DIR = Path(__file__).resolve().parents[1]
TESTS_DIR = Path(__file__).resolve().parent
for path in (BACKEND_DIR, TESTS_DIR):
    if str(path) not in sys.path:
        sys.path.insert(0, str(path))

from fastapi import HTTPException  # noqa: E402
from psycopg import errors as pg_errors  # noqa: E402
from pydantic import ValidationError  # noqa: E402

from app.identity.privacy import ANONYMOUS_HANDLE, anonymize_leaderboard_entries  # noqa: E402
from app.sales.rules import compute_leaderboard_standing  # noqa: E402
from app.media import MAX_IMAGE_URL_LENGTH, normalize_image_url  # noqa: E402
from app.meetup_timers import (  # noqa: E402
    can_close_meetup,
    compute_expires_at,
    is_meetup_active,
    meetup_status,
)
from app.identity.routes.profile import update_me  # noqa: E402
from app.sales.routes.brands import create_menu_item, update_menu_item  # noqa: E402
from app.routers.meetups import (  # noqa: E402
    close_meetup,
    create_meetup_message,
    list_event_meetups,
    toggle_meetup_interest,
)
from app.schemas import (  # noqa: E402
    CreateBoothItemRequest,
    CreateMeetupRequest,
    EventChatMessageOut,
    TenantItemOut,
    UpdateBoothItemRequest,
    UpdateProfileRequest,
    UserOut,
)
from test_phase5_account_settings import FakeConn, no_db, user_row  # noqa: E402

USER_ID = "20000000-0000-4000-8000-000000000201"
OTHER_ID = "20000000-0000-4000-8000-000000000202"
ORGANIZER_ID = "20000000-0000-4000-8000-000000000001"
EVENT_ID = "10000000-0000-4000-8000-000000000002"
TENANT_ID = "31000000-0000-4000-8000-000000000001"
MEETUP_ID = "90000000-0000-4000-8000-0000000000aa"

PNG = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=="
WEBP = "data:image/webp;base64,UklGRhoAAABXRUJQVlA4TA0AAAAvAAAAEAcQERGIiP4HAA=="
NOW = datetime(2026, 12, 1, 12, 0, tzinfo=timezone.utc)


def chat_row(**overrides: Any) -> dict[str, Any]:
    row: dict[str, Any] = {
        "id": MEETUP_ID,
        "event_id": EVENT_ID,
        "sender_user_id": USER_ID,
        "sender_username": "RallyRunner",
        "sender_role": "buyer",
        "message_type": "looking_for",
        "announcement_text": None,
        "target_character": "Gojo Satoru",
        "target_location": "Main Stage",
        "target_activity": "Photoshoot",
        "interested_user_ids": [],
        "is_pinned": False,
        "expires_at": None,
        "closed_at": None,
        "created_at": NOW,
    }
    row.update(overrides)
    return row


def announcement_row(**overrides: Any) -> dict[str, Any]:
    return chat_row(
        message_type="admin_announcement",
        sender_role="organizer",
        sender_user_id=ORGANIZER_ID,
        announcement_text="Stage opens at 10:00",
        target_character=None,
        target_location=None,
        target_activity=None,
        is_pinned=True,
        **overrides,
    )


def event_access(sql: str) -> Any:
    """The event is live and the caller checked in; None for any other query."""
    if sql.startswith("SELECT * FROM public.events"):
        return [{"id": EVENT_ID, "status": "active"}]
    if sql.startswith("SELECT EXISTS") and "public.event_participants" in sql:
        return [{"joined": True}]
    if sql.startswith("SELECT u.id") and "anonymous_leaderboard" in sql:
        return []
    return None


def organizer_row() -> dict[str, Any]:
    return user_row(id=ORGANIZER_ID, username="ComifuroAdmin", roles=["buyer", "organizer"])


# ============================================================================
# Image references (avatars and catalog thumbnails)
# ============================================================================


@pytest.mark.parametrize(
    "value",
    [PNG, WEBP, "data:image/jpeg;base64,/9j/4AAQSkZJRg==", "/uploads/a.png"],
)
def test_image_url_accepts_raster_data_urls_and_paths(value: str) -> None:
    assert normalize_image_url(f"  {value}  ") == value


@pytest.mark.parametrize("value", [None, "", "   "])
def test_blank_image_url_means_no_image(value: str | None) -> None:
    assert normalize_image_url(value) is None


@pytest.mark.parametrize(
    "value",
    [
        "data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=",
        "javascript:alert(1)",
        "//evil.example.com/x.png",
        "/\\evil.example.com/x.png",
        "https://tracker.example.com/who-is-here.png",
        "data:text/html;base64,PGgxPg==",
        "not a url",
        "data:image/png;base64,not base64!",
    ],
)
def test_image_url_rejects_unsafe_or_unknown_values(value: str) -> None:
    with pytest.raises(ValueError, match="PNG, JPEG or WebP"):
        normalize_image_url(value)


def test_image_url_size_cap() -> None:
    too_big = "data:image/webp;base64," + "A" * MAX_IMAGE_URL_LENGTH
    with pytest.raises(ValueError, match="too large"):
        normalize_image_url(too_big)


# ============================================================================
# PATCH /api/auth/me avatar
# ============================================================================


def test_update_profile_request_avatar_alone_is_a_change() -> None:
    req = UpdateProfileRequest.model_validate({"avatar_url": WEBP})
    assert req.avatar_sent and req.avatar_url == WEBP


def test_update_profile_request_null_avatar_means_remove() -> None:
    req = UpdateProfileRequest.model_validate({"avatar_url": None})
    assert req.avatar_sent and req.avatar_url is None
    assert not UpdateProfileRequest.model_validate({"username": "Night Owl"}).avatar_sent


def test_update_profile_request_rejects_bad_avatar() -> None:
    with pytest.raises(ValidationError, match="PNG, JPEG or WebP"):
        UpdateProfileRequest.model_validate({"avatar_url": "javascript:alert(1)"})


def test_update_me_sets_avatar_without_rename_check() -> None:
    def handler(sql: str, params: tuple[Any, ...]) -> Any:
        if sql.startswith("UPDATE public.users"):
            return [user_row(avatar_url=params[0])]
        return no_db(sql, params)

    conn = FakeConn(handler)
    res = update_me(UpdateProfileRequest(avatar_url=WEBP), user_row(), conn)  # type: ignore[arg-type]
    assert res.user is not None and res.user.avatar_url == WEBP
    (sql, params), = conn.statements("UPDATE public.users")
    assert "avatar_url = %s" in sql and "username" not in sql.split("WHERE")[0]
    assert params == (WEBP, USER_ID)


def test_update_me_removes_avatar_with_null() -> None:
    def handler(sql: str, params: tuple[Any, ...]) -> Any:
        if sql.startswith("UPDATE public.users"):
            return [user_row(avatar_url=params[0])]
        return no_db(sql, params)

    conn = FakeConn(handler)
    res = update_me(
        UpdateProfileRequest(avatar_url=None), user_row(avatar_url=PNG), conn  # type: ignore[arg-type]
    )
    assert res.user is not None and res.user.avatar_url is None
    (_, params), = conn.statements("UPDATE public.users")
    assert params == (None, USER_ID)


def test_update_me_same_avatar_is_a_no_op() -> None:
    conn = FakeConn(no_db)
    update_me(UpdateProfileRequest(avatar_url=PNG), user_row(avatar_url=PNG), conn)  # type: ignore[arg-type]
    assert conn.executed == []


def test_update_me_avatar_before_migration_004_is_a_clean_503() -> None:
    def handler(sql: str, params: tuple[Any, ...]) -> Any:
        return pg_errors.UndefinedColumn('column "avatar_url" of relation "users" does not exist')

    with pytest.raises(HTTPException) as ctx:
        update_me(UpdateProfileRequest(avatar_url=PNG), user_row(), FakeConn(handler))  # type: ignore[arg-type]
    assert ctx.value.status_code == 503
    assert "004" in str(ctx.value.detail)


def test_user_out_avatar_defaults_to_none_before_migration() -> None:
    assert UserOut.model_validate(user_row()).avatar_url is None
    assert UserOut.model_validate(user_row(avatar_url=PNG)).avatar_url == PNG


# ============================================================================
# Leaderboard avatars respect anonymity
# ============================================================================


def test_leaderboard_keeps_avatar_but_hides_it_for_anonymous_users() -> None:
    rows = [
        {"participant_id": "p1", "event_id": EVENT_ID, "user_id": "u1", "username": "Shy",
         "points": 300, "leaderboard_idr": 300, "stamps_count": 1, "avatar_url": PNG},
        {"participant_id": "p2", "event_id": EVENT_ID, "user_id": "u2", "username": "Open",
         "points": 200, "leaderboard_idr": 200, "stamps_count": 1, "avatar_url": WEBP},
        {"participant_id": "p3", "event_id": EVENT_ID, "user_id": "u3", "username": "NoPhoto",
         "points": 100, "leaderboard_idr": 100, "stamps_count": 1},
    ]
    ranked = anonymize_leaderboard_entries(compute_leaderboard_standing(rows), {"u1"})
    assert [(e["username"], e["avatar_url"]) for e in ranked] == [
        (ANONYMOUS_HANDLE, None),
        ("Open", WEBP),
        ("NoPhoto", None),
    ]


# ============================================================================
# Catalog item images
# ============================================================================


def item_row(**overrides: Any) -> dict[str, Any]:
    row: dict[str, Any] = {
        "id": "item-1",
        "tenant_id": TENANT_ID,
        "item_name": "Sticker Pack",
        "price_idr": 15000,
        "sort_order": 1,
        "is_active": True,
        "created_at": NOW,
    }
    row.update(overrides)
    return row


def brand_handler(extra: Any) -> Any:
    def handler(sql: str, params: tuple[Any, ...]) -> Any:
        if sql.startswith("SELECT * FROM public.tenants"):
            return [{"id": TENANT_ID, "owner_user_id": USER_ID}]
        return extra(sql, params)

    return handler


def test_create_item_with_image_writes_the_column() -> None:
    def handler(sql: str, params: tuple[Any, ...]) -> Any:
        if sql.startswith("INSERT INTO public.tenant_items"):
            assert "image_url" in sql
            return [item_row(image_url=params[-1])]
        return no_db(sql, params)

    conn = FakeConn(brand_handler(handler))
    res = create_menu_item(
        TENANT_ID,
        CreateBoothItemRequest(item_name="Sticker Pack", price_idr=15000, sort_order=1, image_url=WEBP),
        user_row(roles=["buyer", "merchant"]),
        conn,  # type: ignore[arg-type]
    )
    assert res.item.image_url == WEBP


def test_create_item_without_image_never_mentions_the_column() -> None:
    """Keeps photo-less items working before migration 004."""

    def handler(sql: str, params: tuple[Any, ...]) -> Any:
        if sql.startswith("INSERT INTO public.tenant_items"):
            assert "image_url" not in sql
            return [item_row()]
        return no_db(sql, params)

    conn = FakeConn(brand_handler(handler))
    res = create_menu_item(
        TENANT_ID,
        CreateBoothItemRequest(item_name="Sticker Pack", price_idr=15000, sort_order=1),
        user_row(roles=["buyer", "merchant"]),
        conn,  # type: ignore[arg-type]
    )
    assert res.item.image_url is None


def test_create_item_with_image_before_migration_004_is_503() -> None:
    def handler(sql: str, params: tuple[Any, ...]) -> Any:
        if sql.startswith("INSERT INTO public.tenant_items"):
            return pg_errors.UndefinedColumn('column "image_url" does not exist')
        return no_db(sql, params)

    with pytest.raises(HTTPException) as ctx:
        create_menu_item(
            TENANT_ID,
            CreateBoothItemRequest(item_name="X", price_idr=1000, sort_order=1, image_url=PNG),
            user_row(roles=["buyer", "merchant"]),
            FakeConn(brand_handler(handler)),  # type: ignore[arg-type]
        )
    assert ctx.value.status_code == 503 and "004" in str(ctx.value.detail)


@pytest.mark.parametrize(
    ("payload", "expect_image_sql", "expected"),
    [
        ({"image_url": WEBP}, True, WEBP),  # replace
        ({"image_url": None}, True, None),  # remove
        ({"price_idr": 20000}, False, PNG),  # untouched
    ],
)
def test_update_item_image_replace_remove_and_keep(
    payload: dict[str, Any], expect_image_sql: bool, expected: str | None
) -> None:
    existing = item_row(image_url=PNG)

    def handler(sql: str, params: tuple[Any, ...]) -> Any:
        if sql.startswith("SELECT * FROM public.tenant_items"):
            return [existing]
        if sql.startswith("UPDATE public.tenant_items"):
            assert ("image_url = %s" in sql) is expect_image_sql
            image = params[4] if expect_image_sql else existing["image_url"]
            return [item_row(image_url=image, price_idr=params[1])]
        return no_db(sql, params)

    res = update_menu_item(
        TENANT_ID,
        "item-1",
        UpdateBoothItemRequest.model_validate(payload),
        user_row(roles=["buyer", "merchant"]),
        FakeConn(brand_handler(handler)),  # type: ignore[arg-type]
    )
    assert res.item.image_url == expected


def test_tenant_item_out_image_defaults_to_none() -> None:
    assert TenantItemOut.model_validate(item_row()).image_url is None


# ============================================================================
# Meetup timer rules
# ============================================================================


def test_compute_expires_at_bounds() -> None:
    assert compute_expires_at(NOW, 30) == NOW + timedelta(minutes=30)
    assert compute_expires_at(NOW, 5) == NOW + timedelta(minutes=5)
    assert compute_expires_at(NOW, 180) == NOW + timedelta(hours=3)
    for bad in (0, 4, 181):
        with pytest.raises(ValueError, match="5-180"):
            compute_expires_at(NOW, bad)


def test_meetup_status_closed_beats_expired_and_untimed_is_active() -> None:
    assert meetup_status(chat_row(), NOW) == "active"  # no timer (pre-004 / announcement)
    assert meetup_status(chat_row(expires_at=NOW + timedelta(seconds=1)), NOW) == "active"
    assert meetup_status(chat_row(expires_at=NOW), NOW) == "expired"  # boundary: expired
    assert meetup_status(chat_row(expires_at=NOW - timedelta(minutes=1), closed_at=NOW), NOW) == "closed"
    assert meetup_status(chat_row(closed_at="2026-12-01T11:00:00Z"), NOW) == "closed"
    assert meetup_status({"expires_at": "2026-12-01T11:59:59Z"}, NOW) == "expired"
    assert is_meetup_active({}, NOW)


def test_only_poster_or_organizer_can_close_and_announcements_never() -> None:
    assert can_close_meetup(chat_row(), USER_ID, False)
    assert not can_close_meetup(chat_row(), OTHER_ID, False)
    assert can_close_meetup(chat_row(), OTHER_ID, True)
    assert not can_close_meetup(announcement_row(), ORGANIZER_ID, True)


@pytest.mark.parametrize("minutes", [4, 181, 0, -5])
def test_create_meetup_request_duration_bounds(minutes: int) -> None:
    with pytest.raises(ValidationError):
        CreateMeetupRequest(
            message_type="looking_for",
            target_character="Luffy",
            target_location="Main Stage",
            target_activity="Hangout",
            duration_minutes=minutes,
        )


def test_message_out_derives_status_and_serializes_timers() -> None:
    out = EventChatMessageOut.model_validate(
        chat_row(expires_at=datetime(2000, 1, 1, tzinfo=timezone.utc))
    )
    assert out.status == "expired"
    assert out.expires_at == "2000-01-01T00:00:00Z" and out.closed_at is None
    legacy = chat_row()
    del legacy["expires_at"], legacy["closed_at"]  # database without migration 004
    assert EventChatMessageOut.model_validate(legacy).status == "active"


# ============================================================================
# POST /api/events/{event_id}/meetups
# ============================================================================


def create_handler(captured: list[tuple[str, tuple[Any, ...]]], fail_timer: bool = False) -> Any:
    def handler(sql: str, params: tuple[Any, ...]) -> Any:
        if sql.startswith("DELETE FROM public.event_chat_messages m"):
            return []  # Phase 14 purge of finished meetups: nothing to delete
        if (access := event_access(sql)) is not None:
            return access
        if sql.startswith("INSERT INTO public.event_chat_messages"):
            if fail_timer and "expires_at" in sql:
                return pg_errors.UndefinedColumn('column "expires_at" does not exist')
            captured.append((sql, params))
            columns = sql.split("(", 1)[1].split(")", 1)[0].split(", ")
            values = dict(zip([c for c in columns if c != "interested_user_ids"], params))
            return [{**chat_row(), **values, "interested_user_ids": []}]
        return no_db(sql, params)

    return handler


def test_looking_for_post_gets_expires_at_from_duration() -> None:
    captured: list[tuple[str, tuple[Any, ...]]] = []
    before = datetime.now(timezone.utc)
    res = create_meetup_message(
        EVENT_ID,
        CreateMeetupRequest(
            message_type="looking_for", target_character="Luffy", target_location="Main Stage",
            target_activity="Hangout", duration_minutes=15,
        ),
        user_row(),
        FakeConn(create_handler(captured)),  # type: ignore[arg-type]
    )
    (sql, _), = captured
    assert "expires_at" in sql
    expires = datetime.fromisoformat(res.message.expires_at.replace("Z", "+00:00"))  # type: ignore[union-attr]
    created = datetime.fromisoformat(res.message.created_at.replace("Z", "+00:00"))
    assert expires - created == timedelta(minutes=15)
    assert created >= before
    assert res.message.status == "active"


def test_looking_for_post_defaults_to_30_minutes() -> None:
    captured: list[tuple[str, tuple[Any, ...]]] = []
    res = create_meetup_message(
        EVENT_ID,
        CreateMeetupRequest(
            message_type="looking_for", target_character="Luffy", target_location="Main Stage",
            target_activity="Hangout",
        ),
        user_row(),
        FakeConn(create_handler(captured)),  # type: ignore[arg-type]
    )
    expires = datetime.fromisoformat(res.message.expires_at.replace("Z", "+00:00"))  # type: ignore[union-attr]
    created = datetime.fromisoformat(res.message.created_at.replace("Z", "+00:00"))
    assert expires - created == timedelta(minutes=30)


def test_announcements_never_get_a_timer() -> None:
    captured: list[tuple[str, tuple[Any, ...]]] = []
    res = create_meetup_message(
        EVENT_ID,
        CreateMeetupRequest(
            message_type="admin_announcement", announcement_text="Doors open", is_pinned=True,
            duration_minutes=5,
        ),
        organizer_row(),
        FakeConn(create_handler(captured)),  # type: ignore[arg-type]
    )
    (sql, _), = captured
    assert "expires_at" not in sql
    assert res.message.expires_at is None and res.message.status == "active"


def test_post_still_created_without_timer_before_migration_004() -> None:
    captured: list[tuple[str, tuple[Any, ...]]] = []
    res = create_meetup_message(
        EVENT_ID,
        CreateMeetupRequest(
            message_type="looking_for", target_character="Luffy", target_location="Main Stage",
            target_activity="Hangout", duration_minutes=15,
        ),
        user_row(),
        FakeConn(create_handler(captured, fail_timer=True)),  # type: ignore[arg-type]
    )
    (sql, _), = captured
    assert "expires_at" not in sql
    assert res.message.expires_at is None


# ============================================================================
# GET /api/events/{event_id}/meetups?status=
# ============================================================================


def feed_rows() -> list[dict[str, Any]]:
    return [
        {**announcement_row(id="a1"), "status": "active"},
        {**chat_row(id="m1"), "status": "active"},
        {**chat_row(id="m2", expires_at=NOW), "status": "expired"},
        {**chat_row(id="m3", closed_at=NOW), "status": "closed"},
    ]


@pytest.mark.parametrize(
    ("feed", "ids"),
    [("all", ["a1", "m1"]), ("active", ["a1", "m1"]), ("ended", [])],
)
def test_list_meetups_purges_finished_and_never_returns_them(feed: str, ids: list[str]) -> None:
    purges: list[tuple[Any, ...]] = []

    def handler(sql: str, params: tuple[Any, ...]) -> Any:
        if (access := event_access(sql)) is not None:
            return access
        if sql.startswith("DELETE FROM public.event_chat_messages m"):
            assert "message_type = 'looking_for'" in sql and "m.event_id = %s" in sql
            purges.append(params)
            return [{"id": "m2", "event_id": EVENT_ID}, {"id": "m3", "event_id": EVENT_ID}]
        if "FROM public.event_chat_messages m" in sql:
            assert "to_jsonb(m) ->> 'closed_at'" in sql
            # Even a row that expired between the purge and this read is dropped.
            return feed_rows()
        return no_db(sql, params)

    res = list_event_meetups(EVENT_ID, feed, user_row(id=OTHER_ID), FakeConn(handler))  # type: ignore[arg-type]
    assert purges == [(EVENT_ID,)]
    assert [m.id for m in res.messages] == ids
    assert (res.active_count, res.ended_count) == ((1, 0) if feed != "ended" else (0, 0))
    assert all(m.status == "active" for m in res.messages)


# ============================================================================
# POST /api/events/{event_id}/meetups/{meetup_id}/close  (Phase 14: DELETE)
# ============================================================================


def close_handler(row: dict[str, Any] | None, deletes: list[tuple[Any, ...]]) -> Any:
    def handler(sql: str, params: tuple[Any, ...]) -> Any:
        if sql.startswith("SELECT * FROM public.event_chat_messages"):
            assert params == (MEETUP_ID, EVENT_ID)
            return [row] if row else []
        if sql.startswith("DELETE FROM public.event_chat_messages WHERE id = %s"):
            deletes.append(params)
            return []
        return no_db(sql, params)

    return handler


def test_poster_closing_their_meetup_deletes_it() -> None:
    deletes: list[tuple[Any, ...]] = []
    res = close_meetup(EVENT_ID, MEETUP_ID, user_row(), FakeConn(close_handler(chat_row(), deletes)))  # type: ignore[arg-type]
    assert deletes == [(MEETUP_ID,)]
    assert res.deleted and res.message_id == MEETUP_ID and res.event_id == EVENT_ID


def test_organizer_can_close_anyones_meetup() -> None:
    deletes: list[tuple[Any, ...]] = []
    close_meetup(EVENT_ID, MEETUP_ID, organizer_row(), FakeConn(close_handler(chat_row(), deletes)))  # type: ignore[arg-type]
    assert deletes == [(MEETUP_ID,)]


def test_other_users_get_403_and_nothing_is_deleted() -> None:
    deletes: list[tuple[Any, ...]] = []
    with pytest.raises(HTTPException) as ctx:
        close_meetup(
            EVENT_ID, MEETUP_ID, user_row(id=OTHER_ID), FakeConn(close_handler(chat_row(), deletes))  # type: ignore[arg-type]
        )
    assert ctx.value.status_code == 403
    assert deletes == []


def test_announcements_cannot_be_closed_even_by_organizers() -> None:
    deletes: list[tuple[Any, ...]] = []
    with pytest.raises(HTTPException) as ctx:
        close_meetup(
            EVENT_ID, MEETUP_ID, organizer_row(), FakeConn(close_handler(announcement_row(), deletes))  # type: ignore[arg-type]
        )
    assert ctx.value.status_code == 403 and "announcement" in str(ctx.value.detail).lower()
    assert deletes == []


def test_close_unknown_or_already_deleted_meetup_is_404() -> None:
    with pytest.raises(HTTPException) as ctx:
        close_meetup(EVENT_ID, MEETUP_ID, user_row(), FakeConn(close_handler(None, [])))  # type: ignore[arg-type]
    assert ctx.value.status_code == 404


def test_close_works_before_migration_004() -> None:
    deletes: list[tuple[Any, ...]] = []
    legacy = chat_row()
    del legacy["expires_at"], legacy["closed_at"]
    close_meetup(EVENT_ID, MEETUP_ID, user_row(), FakeConn(close_handler(legacy, deletes)))  # type: ignore[arg-type]
    assert deletes == [(MEETUP_ID,)]


def test_close_broadcasts_meetup_deleted(monkeypatch: pytest.MonkeyPatch) -> None:
    from app.routers import meetups as meetups_router

    sent: list[Any] = []
    monkeypatch.setattr(
        meetups_router, "commit_and_publish", lambda conn, event_id, notices: sent.append((event_id, list(notices)))
    )
    close_meetup(EVENT_ID, MEETUP_ID, user_row(), FakeConn(close_handler(chat_row(), [])))  # type: ignore[arg-type]
    assert sent == [(EVENT_ID, [("meetup.deleted", {"message_id": MEETUP_ID})])]


# ============================================================================
# POST /api/meetups/{id}/interest on ended posts
# ============================================================================


@pytest.mark.parametrize(
    "row",
    [chat_row(closed_at=NOW), chat_row(expires_at=datetime(2000, 1, 1, tzinfo=timezone.utc))],
)
def test_interest_on_ended_meetup_deletes_it_and_is_409(row: dict[str, Any]) -> None:
    deletes: list[tuple[Any, ...]] = []

    def handler(sql: str, params: tuple[Any, ...]) -> Any:
        if sql.startswith("SELECT * FROM public.event_chat_messages"):
            return [row]
        if sql.startswith("DELETE FROM public.event_chat_messages WHERE id = %s"):
            deletes.append(params)
            return []
        if (access := event_access(sql)) is not None:
            return access
        return no_db(sql, params)

    with pytest.raises(HTTPException) as ctx:
        toggle_meetup_interest(MEETUP_ID, user_row(id=OTHER_ID), FakeConn(handler))  # type: ignore[arg-type]
    assert ctx.value.status_code == 409
    assert deletes == [(MEETUP_ID,)]
