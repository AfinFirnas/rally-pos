"""QRIS (Indonesian EMVCo Merchant-Presented Mode) validation.

Mirrors frontend/src/lib/qris.ts. A QRIS payload is a flat list of TLV fields
(2-digit tag, 2-digit length, value); Tag 63 is last, length 04, and holds a
CRC-16/CCITT-FALSE checksum over everything before it including "6304".

The API stores a brand's STATIC payload (tenants.qris_payload) and only needs
to validate it. The dynamic (Tag 01 = "12", Tag 54 = amount) code is built on
the POS device from that payload and the cart total.
"""

from __future__ import annotations

import re
from dataclasses import dataclass

QRIS_MAX_LENGTH = 512
QRIS_MAX_AMOUNT_IDR = 9_999_999_999_999

_PRINTABLE = re.compile(r"^[\x20-\x7e]+$")
_HEX4 = re.compile(r"^[0-9A-Fa-f]{4}$")


class QrisError(ValueError):
    """The payload is not a usable QRIS code; str(exc) is safe to show users."""


@dataclass(frozen=True)
class QrisPayload:
    fields: tuple[tuple[str, str], ...]
    merchant_name: str
    merchant_city: str | None
    is_dynamic: bool
    amount_idr: int | None


def crc16_ccitt_false(data: str) -> str:
    """CRC-16/CCITT-FALSE (poly 0x1021, init 0xFFFF) as 4 uppercase hex digits."""
    crc = 0xFFFF
    for byte in data.encode("utf-8"):
        crc ^= byte << 8
        for _ in range(8):
            crc = ((crc << 1) ^ 0x1021) & 0xFFFF if crc & 0x8000 else (crc << 1) & 0xFFFF
    return f"{crc:04X}"


def parse_tlv(payload: str) -> list[tuple[str, str]] | None:
    fields: list[tuple[str, str]] = []
    i = 0
    while i < len(payload):
        tag, length_text = payload[i : i + 2], payload[i + 2 : i + 4]
        if len(tag) != 2 or not tag.isdigit() or len(length_text) != 2 or not length_text.isdigit():
            return None
        length = int(length_text)
        value = payload[i + 4 : i + 4 + length]
        if len(value) != length:
            return None
        fields.append((tag, value))
        i += 4 + length
    return fields


def encode_tlv(fields: list[tuple[str, str]]) -> str:
    out = []
    for tag, value in fields:
        if len(value) > 99:
            raise QrisError(f"QRIS tag {tag} is longer than 99 characters.")
        out.append(f"{tag}{len(value):02d}{value}")
    return "".join(out)


def append_crc(payload_without_crc: str) -> str:
    head = f"{payload_without_crc}6304"
    return head + crc16_ccitt_false(head)


def normalize_qris(raw: str) -> str:
    return re.sub(r"[\r\n\t]", "", raw or "").strip()


def parse_qris(raw: str) -> QrisPayload:
    """Validate framing, required tags and the Tag 63 checksum (raises QrisError)."""
    payload = normalize_qris(raw)
    if not payload:
        raise QrisError("QRIS payload is empty.")
    if len(payload) > QRIS_MAX_LENGTH:
        raise QrisError(f"QRIS payload is longer than {QRIS_MAX_LENGTH} characters.")
    if not _PRINTABLE.match(payload):
        raise QrisError("QRIS payload contains unsupported characters.")
    fields = parse_tlv(payload)
    if not fields:
        raise QrisError("Not a QRIS code: the EMVCo TLV structure is malformed.")
    if fields[0] != ("00", "01"):
        raise QrisError("Not a QRIS code: it must start with payload format 000201.")
    last_tag, last_value = fields[-1]
    if last_tag != "63" or not _HEX4.match(last_value):
        raise QrisError("QRIS checksum (Tag 63) is missing or malformed.")
    if sum(1 for tag, _ in fields if tag == "63") != 1:
        raise QrisError("QRIS checksum (Tag 63) must appear exactly once.")
    if crc16_ccitt_false(payload[:-4]) != last_value.upper():
        raise QrisError("QRIS checksum (CRC-16) does not match: the code is damaged or edited.")

    by_tag = dict(fields)
    merchant_name = by_tag.get("59", "").strip()
    if not merchant_name:
        raise QrisError("QRIS code has no merchant name (Tag 59).")
    amount_text = by_tag.get("54")
    return QrisPayload(
        fields=tuple(fields),
        merchant_name=merchant_name,
        merchant_city=(by_tag.get("60") or "").strip() or None,
        is_dynamic=by_tag.get("01") == "12",
        amount_idr=int(amount_text) if amount_text and amount_text.isdigit() else None,
    )


def build_dynamic_qris(static_payload: str, amount_idr: int) -> str:
    """Static -> dynamic QRIS (Tag 01 = 12, Tag 54 = amount, fresh Tag 63)."""
    parsed = parse_qris(static_payload)
    if isinstance(amount_idr, bool) or not isinstance(amount_idr, int):
        raise QrisError("QRIS amount must be a whole Rupiah amount greater than zero.")
    if amount_idr <= 0 or amount_idr > QRIS_MAX_AMOUNT_IDR:
        raise QrisError("QRIS amount must be a whole Rupiah amount greater than zero.")

    fields = [(tag, value) for tag, value in parsed.fields if tag not in ("54", "63")]
    poi_index = next((i for i, (tag, _) in enumerate(fields) if tag == "01"), None)
    if poi_index is None:
        fields.insert(1, ("01", "12"))
    else:
        fields[poi_index] = ("01", "12")

    insert_at = next((i for i, (tag, _) in enumerate(fields) if int(tag) > 54), len(fields))
    fields.insert(insert_at, ("54", str(amount_idr)))
    return append_crc(encode_tlv(fields))


def clean_qris_payload(raw: str | None) -> str | None:
    """Request value -> stored value: blank clears it, anything else must validate."""
    payload = normalize_qris(raw or "")
    if not payload:
        return None
    parse_qris(payload)
    return payload
