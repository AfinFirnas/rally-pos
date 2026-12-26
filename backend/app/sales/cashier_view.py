"""What a booth helper sees of the booth's business (Phase 25, Cashier Mode).

A cashier has to check single payments, so orders keep their amounts. Everything
that adds them up is taken out here, on the server: the booth's sales, buyer and
stamp counts, and what each visitor spent in total.
"""

from __future__ import annotations

from typing import Any, TypeVar

from ..identity.cashier import cashier_scope
from ..schemas import (
    EventParticipantOut,
    PosCheckoutResponse,
    PosReverseResponse,
    RevokeClaimResponse,
    SupportersResponse,
    TenantEventOut,
)

Row = dict[str, Any]
Sale = TypeVar("Sale", PosCheckoutResponse, PosReverseResponse, RevokeClaimResponse)

_BOOTH_TOTALS = {"event_sales_idr": 0, "unique_stamps_count": 0, "total_buyers": 0}
_PASS_TOTALS = {
    "actual_spent_idr": 0,
    "leaderboard_idr": 0,
    "total_spend_idr": None,
    "rank_position": None,
    "gap_to_next_rank_idr": None,
}
_SUPPORTER_TOTALS = {"total_spend_idr": None, "transaction_count": None, "items_count": None}


def booth_for_viewer(booth: TenantEventOut, viewer: Row) -> TenantEventOut:
    return booth if cashier_scope(viewer) is None else booth.model_copy(update=_BOOTH_TOTALS)


def pass_for_viewer(participant: EventParticipantOut, viewer: Row) -> EventParticipantOut:
    return participant if cashier_scope(viewer) is None else participant.model_copy(update=_PASS_TOTALS)


def sale_for_viewer(response: Sale, viewer: Row) -> Sale:
    """A checkout, void or claim answer."""
    if cashier_scope(viewer) is None:
        return response
    participant = response.participant
    return response.model_copy(
        update={
            "tenant_event": booth_for_viewer(response.tenant_event, viewer),
            "participant": pass_for_viewer(participant, viewer) if participant else None,
        }
    )


def sale_body_for_viewer(body: Row, viewer: Row) -> Row:
    """The same for a stored checkout answer, which may be from before the lock."""
    if cashier_scope(viewer) is None:
        return body
    participant = body.get("participant")
    return {
        **body,
        "tenant_event": {**body["tenant_event"], **_BOOTH_TOTALS},
        "participant": {**participant, **_PASS_TOTALS} if participant else None,
    }


def supporters_for_viewer(board: SupportersResponse, viewer: Row) -> SupportersResponse:
    """Rank, name, tier and perk stay; amounts, the goal and tier thresholds go."""
    if cashier_scope(viewer) is None:
        return board
    return board.model_copy(
        update={
            "settings": None,
            "supporters": [s.model_copy(update=_SUPPORTER_TOTALS) for s in board.supporters],
        }
    )
