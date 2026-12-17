"""Event-domain rules about tickets and organizer booths."""

from __future__ import annotations

from typing import Any

from psycopg import Cursor

from ..identity.roles import BUYER, MERCHANT, STAFF

# Ticket codes may grant these roles on check-in. Organizer access is never
# claimable with a ticket; it must be granted explicitly.
TICKET_CLAIMABLE_ROLES: frozenset[str] = frozenset({BUYER, MERCHANT, STAFF})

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
