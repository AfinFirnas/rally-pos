"""SQL on public.users for the identity domain.

Every function takes a psycopg cursor (or connection) owned by the caller, so
the caller decides the transaction. Rows come back as dicts; functions named
`*_with_roles` / returning "user" attach `roles` and `event_roles`.
"""

from __future__ import annotations

import uuid
from collections.abc import Mapping
from datetime import datetime, timezone
from typing import Any

from psycopg import Connection, Cursor, errors as pg_errors

from .roles import BUYER, attach_roles_one, grant_role

Row = dict[str, Any]

# Columns update_user() may set. Never built from user input: this list is the
# only source of column names in the dynamic SET clause.
_UPDATABLE_COLUMNS = frozenset({"username", "anonymous_leaderboard", "avatar_url", "active_view_mode"})


# ----------------------------------------------------------------------------
# Lookups
# ----------------------------------------------------------------------------


def find_by_id(conn: Connection[Row], user_id: str) -> Row | None:
    """The user with roles, or None (also when `user_id` is not a UUID).

    For request authentication: runs outside any transaction block, so the
    rollback on a non-UUID id discards nothing but the failed lookup.
    """
    try:
        with conn.cursor() as cur:
            return fetch_by_id(cur, user_id)
    except pg_errors.DataError:
        conn.rollback()
        return None


def fetch_by_id(cur: Cursor[Row], user_id: str) -> Row | None:
    """The user with roles, or None. Raises DataError for a non-UUID id."""
    cur.execute("SELECT * FROM public.users WHERE id = %s", (user_id,))
    return attach_roles_one(cur, cur.fetchone())


def find_by_email(cur: Cursor[Row], email: str) -> Row | None:
    """The user with roles whose email matches case-insensitively."""
    cur.execute("SELECT * FROM public.users WHERE LOWER(email) = %s LIMIT 1", (email.lower(),))
    return attach_roles_one(cur, cur.fetchone())


def email_taken(cur: Cursor[Row], email: str) -> bool:
    cur.execute("SELECT id FROM public.users WHERE LOWER(email) = %s LIMIT 1", (email.lower(),))
    return cur.fetchone() is not None


def display_name_taken(cur: Cursor[Row], name: str, exclude_user_id: Any = None) -> bool:
    """Case-insensitive, whitespace-insensitive (idx_users_display_name_lower)."""
    if exclude_user_id is None:
        cur.execute(
            "SELECT 1 FROM public.users WHERE LOWER(TRIM(username)) = LOWER(TRIM(%s)) LIMIT 1",
            (name,),
        )
    else:
        cur.execute(
            """
            SELECT 1 FROM public.users
            WHERE LOWER(TRIM(username)) = LOWER(TRIM(%s)) AND id <> %s
            LIMIT 1
            """,
            (name, exclude_user_id),
        )
    return cur.fetchone() is not None


def find_by_kyuucon_sub(cur: Cursor[Row], sub: str) -> Row | None:
    """The account bound to a KYUUCON `sub` (no roles attached)."""
    cur.execute("SELECT * FROM public.users WHERE kyuucon_sub = %s LIMIT 1", (sub,))
    return cur.fetchone()


# ----------------------------------------------------------------------------
# Writes
# ----------------------------------------------------------------------------


def insert_visitor(
    cur: Cursor[Row],
    *,
    email: str,
    username: str,
    password_hash: str,
    kyuucon_sub: str | None = None,
) -> Row:
    """Create a Visitor account (view mode 'buyer', buyer role) and return it with roles.

    `kyuucon_sub` is only written when given, so databases without migration
    013 can still register password accounts.
    """
    columns = ["id", "email", "username", "password_hash"]
    values: list[Any] = [str(uuid.uuid4()), email, username, password_hash]
    if kyuucon_sub is not None:
        columns.append("kyuucon_sub")
        values.append(kyuucon_sub)
    now = datetime.now(timezone.utc)
    placeholders = ", ".join(["%s"] * len(columns))
    cur.execute(
        f"""
        INSERT INTO public.users (
            {", ".join(columns)}, active_view_mode,
            lifetime_actual_spent_idr, lifetime_sales_idr,
            events_count, earned_badges, created_at, updated_at
        )
        VALUES ({placeholders}, 'buyer', 0, 0, 0, '{{}}'::TEXT[], %s, %s)
        RETURNING *
        """,
        (*values, now, now),
    )
    created = cur.fetchone()
    grant_role(cur, user_id=created["id"], role=BUYER)
    return attach_roles_one(cur, created)


def update_user(cur: Cursor[Row], user_id: Any, changes: Mapping[str, Any]) -> Row | None:
    """Set the given profile columns (see _UPDATABLE_COLUMNS) and return the user with roles."""
    unknown = set(changes) - _UPDATABLE_COLUMNS
    if unknown:
        raise ValueError(f"Not an updatable user column: {sorted(unknown)}")
    assignments = ", ".join(f"{column} = %s" for column in changes)
    cur.execute(
        f"""
        UPDATE public.users
        SET {assignments}, updated_at = NOW()
        WHERE id = %s
        RETURNING *
        """,
        (*changes.values(), user_id),
    )
    return attach_roles_one(cur, cur.fetchone())


def set_password_hash(cur: Cursor[Row], user_id: Any, password_hash: str) -> None:
    cur.execute(
        """
        UPDATE public.users
        SET password_hash = %s, updated_at = NOW()
        WHERE id = %s
        """,
        (password_hash, user_id),
    )


def set_tokens_valid_after(cur: Cursor[Row], user_id: Any, cutoff: datetime) -> None:
    cur.execute(
        "UPDATE public.users SET tokens_valid_after = %s WHERE id = %s",
        (cutoff, str(user_id)),
    )


def link_kyuucon_sub_to_email(cur: Cursor[Row], sub: str, email: str, *, password_hash: str) -> Row | None:
    """Bind `sub` to the oldest account with this email that has no KYUUCON
    link yet, and replace its password with `password_hash` (a sentinel)."""
    cur.execute(
        """
        UPDATE public.users
        SET kyuucon_sub = %s, password_hash = %s, updated_at = NOW()
        WHERE id = (
            SELECT id FROM public.users
            WHERE LOWER(email) = %s AND kyuucon_sub IS NULL
            ORDER BY created_at, id
            LIMIT 1
            FOR UPDATE
        )
        RETURNING *
        """,
        (sub, password_hash, email),
    )
    return cur.fetchone()
