"""Phase 10 Tier 1: pure-Python tests (no database needed).

QRIS EMVCo validation helper (CRC-16/CCITT-FALSE, TLV, static -> dynamic),
walk-up request/response contracts, claim-token secrecy and SSE event types.
"""

from __future__ import annotations

import sys
from pathlib import Path

import pytest

BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

from app.live_events import LIVE_EVENT_TYPES  # noqa: E402
from app.sales.qris import (  # noqa: E402
    QrisError,
    append_crc,
    build_dynamic_qris,
    clean_qris_payload,
    crc16_ccitt_false,
    parse_qris,
    parse_tlv,
)
from app.schemas import (  # noqa: E402
    PosCheckoutRequest,
    TransactionOut,
    UpdateBoothProfileRequest,
)
from app.sales.walkup import CLAIM_TTL, merge_flag_reasons, new_claim_token, public_handle  # noqa: E402

DEMO_STATIC = (
    "00020101021126620016ID.RALLYPOS.DEMO01189360000000000000010209RPDEMOA010303UMI"
    "51440014ID.CO.QRIS.WWW0215ID10250000000010303UMI5204594553033605802ID"
    "5918KITSUNE INK STUDIO6007JAKARTA61051011062070703A0163047A2D"
)
SEED_SQL = (BACKEND_DIR / "sql" / "seed.sql").read_text(encoding="utf-8")
MIGRATION_006 = (BACKEND_DIR / "sql" / "migrations" / "006_phase10_tier1_qris_claim.sql").read_text(
    encoding="utf-8"
)
FRONTEND_SEED = (BACKEND_DIR.parent / "frontend" / "src" / "db" / "seed.ts").read_text(encoding="utf-8")


# ------------------------------------------------------------------ CRC-16
def test_crc16_ccitt_false_check_vector() -> None:
    # Standard catalogue check value for CRC-16/CCITT-FALSE.
    assert crc16_ccitt_false("123456789") == "29B1"
    assert crc16_ccitt_false("") == "FFFF"


def test_demo_payload_is_valid_and_seeded_everywhere() -> None:
    parsed = parse_qris(DEMO_STATIC)
    assert parsed.merchant_name == "KITSUNE INK STUDIO"
    assert parsed.merchant_city == "JAKARTA"
    assert parsed.is_dynamic is False
    assert parsed.amount_idr is None
    # Same synthetic payload in Demo Mode, seed.sql and the 006 demo backfill.
    assert DEMO_STATIC in SEED_SQL
    assert DEMO_STATIC in MIGRATION_006
    assert DEMO_STATIC in FRONTEND_SEED


# ------------------------------------------------------- static -> dynamic
def test_build_dynamic_switches_poi_and_injects_amount() -> None:
    dynamic = build_dynamic_qris(DEMO_STATIC, 275_000)
    fields = dict(parse_tlv(dynamic))
    assert fields["01"] == "12"
    assert fields["54"] == "275000"
    assert dynamic.endswith("6304" + crc16_ccitt_false(dynamic[:-4]))
    # Tag 54 sits between 53 (currency) and 58 (country) in ascending order.
    tags = [tag for tag, _ in parse_tlv(dynamic)]
    assert tags == sorted(tags)
    assert tags[-1] == "63"
    reparsed = parse_qris(dynamic)
    assert reparsed.is_dynamic and reparsed.amount_idr == 275_000


def test_build_dynamic_replaces_existing_amount() -> None:
    first = build_dynamic_qris(DEMO_STATIC, 10_000)
    second = build_dynamic_qris(first, 99_500)
    tlv = parse_tlv(second)
    assert [v for t, v in tlv if t == "54"] == ["99500"]
    assert [t for t, _ in tlv].count("63") == 1


def test_build_dynamic_adds_missing_poi_tag() -> None:
    no_poi = append_crc("000201" + "5303360" + "5802ID" + "5904SHOP" + "6007JAKARTA")
    dynamic = build_dynamic_qris(no_poi, 5_000)
    assert parse_tlv(dynamic)[1] == ("01", "12")


@pytest.mark.parametrize("amount", [0, -5, 1.5, True, 10**14])
def test_build_dynamic_rejects_bad_amounts(amount) -> None:
    with pytest.raises(QrisError):
        build_dynamic_qris(DEMO_STATIC, amount)


# -------------------------------------------------------------- rejection
@pytest.mark.parametrize(
    ("payload", "needle"),
    [
        ("", "empty"),
        ("hello world", "malformed"),
        ("010211" + "6304ABCD", "000201"),
        (DEMO_STATIC[:-4] + "0000", "CRC-16"),
        (DEMO_STATIC.replace("KITSUNE", "KITSUNX"), "CRC-16"),
        (DEMO_STATIC[:-8], "Tag 63"),
        (append_crc("000201010211" + "5303360"), "Tag 59"),
    ],
)
def test_parse_rejects_malformed_or_tampered_payloads(payload: str, needle: str) -> None:
    with pytest.raises(QrisError) as exc:
        parse_qris(payload)
    assert needle in str(exc.value)


def test_clean_payload_trims_and_clears() -> None:
    assert clean_qris_payload(f"  {DEMO_STATIC}\n") == DEMO_STATIC
    assert clean_qris_payload("   ") is None
    assert clean_qris_payload(None) is None
    with pytest.raises(QrisError):
        clean_qris_payload("not-a-qris")
    # Lower-case CRC hex is still a valid checksum.
    assert parse_qris(DEMO_STATIC[:-4] + DEMO_STATIC[-4:].lower()).merchant_name == "KITSUNE INK STUDIO"


# --------------------------------------------------------------- contracts
def test_checkout_request_allows_walk_up() -> None:
    base = {
        "client_tx_id": "walkup-1",
        "event_id": "e",
        "tenant_event_id": "b",
        "actual_amount_idr": 1000,
    }
    assert PosCheckoutRequest.model_validate(base).buyer_qr_code is None
    assert PosCheckoutRequest.model_validate({**base, "buyer_qr_code": None}).buyer_qr_code is None
    assert PosCheckoutRequest.model_validate({**base, "visitor_code": "EV-ABC123"}).buyer_qr_code == "EV-ABC123"


def test_transaction_out_never_exposes_claim_token() -> None:
    tx = TransactionOut.model_validate(
        {
            "id": "t",
            "event_id": "e",
            "participant_id": None,
            "tenant_event_id": "b",
            "actual_amount_idr": 1,
            "leaderboard_amount_idr": 1,
            "multiplier_applied": 1,
            "hit_hidden_bounty": False,
            "hidden_bounty_bonus_idr": 0,
            "status": "completed",
            "is_flagged": False,
            "claim_token": "secret-token",
            "created_at": "2025-01-01T00:00:00Z",
        }
    )
    dumped = tx.model_dump()
    assert "claim_token" not in dumped
    assert dumped["participant_id"] is None


def test_booth_profile_request_tracks_qris_payload() -> None:
    req = UpdateBoothProfileRequest.model_validate({"qris_payload": DEMO_STATIC})
    assert "qris_payload" in req.model_fields_set
    assert "qris_payload" not in UpdateBoothProfileRequest.model_validate({}).model_fields_set


def test_claim_tokens_are_high_entropy_and_url_safe() -> None:
    tokens = {new_claim_token() for _ in range(200)}
    assert len(tokens) == 200
    for token in tokens:
        assert len(token) == 32
        assert all(c.isalnum() or c in "-_" for c in token)
    assert CLAIM_TTL.total_seconds() == 15 * 60


def test_sse_types_and_public_handle() -> None:
    assert {"order.claimed", "order.claim_revoked"} <= LIVE_EVENT_TYPES
    assert public_handle({"username": "rin", "anonymous_leaderboard": False}) == "rin"
    assert public_handle({"username": "rin", "anonymous_leaderboard": True}) == "Anonymous"
    assert merge_flag_reasons("A; B", "B; C") == "A; B; C"
    assert merge_flag_reasons(None, None) is None
