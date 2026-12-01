"""Phase 2 role model: user_types + user_role_assignments.

Every authorization decision reads roles from public.user_role_assignments.
Rows with event_id NULL are global roles; rows with an event_id grant that role
for one event only (e.g. event staff). A global role always covers every event.
"""

from __future__ import annotations

from collections.abc import Iterable, Mapping
from typing import Any

from psycopg import Cursor

BUYER = "buyer"
MERCHANT = "merchant"
ORGANIZER = "organizer"
STAFF = "staff"

SYSTEM_USER_TYPES: tuple[str, ...] = (BUYER, MERCHANT, ORGANIZER, STAFF)

# Ticket codes may grant these roles on check-in. Organizer access is never
# claimable with a ticket; it must be granted explicitly.
TICKET_CLAIMABLE_ROLES: frozenset[str] = frozenset({BUYER, MERCHANT, STAFF})

_ROLE_RANK = {code: rank for rank, code in enumerate(SYSTEM_USER_TYPES)}

# Public quick-test codes (seed.sql). Only these unclaimed codes are visible to
# non-organizers; organizer-issued codes must never be listed publicly.
DEMO_TICKET_PREFIX = "TKT-DEMO-"


def is_demo_ticket_code(code: str) -> bool:
    return code.strip().upper().startswith(DEMO_TICKET_PREFIX)


# Booths whose brand owner organizes the event (globally, or for that event)
# are the organizer's own test/HQ booths: never bounty targets.
ORGANIZER_OWNED_BOOTH_PREDICATE = """
    EXISTS (
        SELECT 1
        FROM public.tenants t_org
        JOIN public.user_role_assignments ura_org
          ON ura_org.user_id = t_org.owner_user_id
         AND ura_org.user_type_code = 'organizer'
         AND (ura_org.event_id IS NULL OR ura_org.event_id = te.event_id)
        WHERE t_org.id = te.tenant_id
    )
"""


def organizer_owned_booth_ids(cur: Cursor[dict[str, Any]], event_id: Any) -> set[str]:
    cur.execute(
        f"SELECT te.id FROM public.tenant_events te WHERE te.event_id = %s AND {ORGANIZER_OWNED_BOOTH_PREDICATE}",
        (str(event_id),),
    )
    return {str(r["id"]) for r in cur.fetchall()}


def sort_roles(codes: Iterable[str]) -> list[str]:
    """De-duplicate role codes in a stable order (system roles first, then A-Z)."""
    return sorted(set(codes), key=lambda c: (_ROLE_RANK.get(c, len(_ROLE_RANK)), c))


def fetch_role_assignments(
    cur: Cursor[dict[str, Any]], user_ids: Iterable[Any]
) -> dict[str, list[dict[str, Any]]]:
    ids = sorted({str(u) for u in user_ids})
    by_user: dict[str, list[dict[str, Any]]] = {uid: [] for uid in ids}
    if not ids:
        return by_user
    cur.execute(
        """
        SELECT user_id, user_type_code, event_id
        FROM public.user_role_assignments
        WHERE user_id = ANY(%s::UUID[])
        ORDER BY created_at ASC, id ASC
        """,
        (ids,),
    )
    for row in cur.fetchall():
        by_user[str(row["user_id"])].append(row)
    return by_user


def _with_roles(user: Mapping[str, Any], assignments: list[dict[str, Any]]) -> dict[str, Any]:
    out = dict(user)
    out["roles"] = sort_roles(a["user_type_code"] for a in assignments if a["event_id"] is None)
    out["event_roles"] = sorted(
        (
            {"event_id": str(a["event_id"]), "role": a["user_type_code"]}
            for a in assignments
            if a["event_id"] is not None
        ),
        key=lambda r: (r["event_id"], _ROLE_RANK.get(r["role"], len(_ROLE_RANK)), r["role"]),
    )
    return out


def attach_roles(
    cur: Cursor[dict[str, Any]], users: list[dict[str, Any]]
) -> list[dict[str, Any]]:
    """Return copies of user rows with `roles` (global) and `event_roles` (scoped)."""
    assignments = fetch_role_assignments(cur, (u["id"] for u in users))
    return [_with_roles(u, assignments.get(str(u["id"]), [])) for u in users]


def attach_roles_one(cur: Cursor[dict[str, Any]], user: dict[str, Any] | None) -> dict[str, Any] | None:
    if user is None:
        return None
    return attach_roles(cur, [user])[0]


def grant_role(
    cur: Cursor[dict[str, Any]],
    *,
    user_id: Any,
    role: str,
    event_id: Any | None = None,
    granted_by_user_id: Any | None = None,
) -> bool:
    """Grant a role (idempotent). Returns True when a new assignment was created."""
    if event_id is None:
        cur.execute(
            """
            INSERT INTO public.user_role_assignments (user_id, user_type_code, event_id, granted_by_user_id)
            VALUES (%s, %s, NULL, %s)
            ON CONFLICT (user_id, user_type_code) WHERE event_id IS NULL DO NOTHING
            RETURNING id
            """,
            (str(user_id), role, str(granted_by_user_id) if granted_by_user_id else None),
        )
    else:
        cur.execute(
            """
            INSERT INTO public.user_role_assignments (user_id, user_type_code, event_id, granted_by_user_id)
            VALUES (%s, %s, %s, %s)
            ON CONFLICT (user_id, user_type_code, event_id) WHERE event_id IS NOT NULL DO NOTHING
            RETURNING id
            """,
            (
                str(user_id),
                role,
                str(event_id),
                str(granted_by_user_id) if granted_by_user_id else None,
            ),
        )
    return cur.fetchone() is not None


def _require_loaded(user: Mapping[str, Any]) -> None:
    if "roles" not in user:
        # Fail closed and loudly: a user row without attached roles must never
        # be treated as "no privileges" silently (or worse, as privileged).
        raise RuntimeError("User row has no roles attached; call attach_roles() first.")


def has_role(user: Mapping[str, Any] | None, role: str, event_id: Any | None = None) -> bool:
    """True if the user holds `role` globally, or for `event_id` when given."""
    if user is None:
        return False
    _require_loaded(user)
    if role in user["roles"]:
        return True
    if event_id is None:
        return False
    target = str(event_id)
    return any(
        r["event_id"] == target and r["role"] == role for r in user.get("event_roles") or []
    )


def is_organizer(user: Mapping[str, Any] | None) -> bool:
    return has_role(user, ORGANIZER)


def is_merchant(user: Mapping[str, Any] | None) -> bool:
    return has_role(user, MERCHANT)
