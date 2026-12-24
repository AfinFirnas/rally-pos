"""Random codes minted by the event domain: visitor pass IDs and Event Ticket Codes."""

from __future__ import annotations

import secrets
from typing import Iterable

QR_CODE_ALPHABET = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ"
QR_CODE_LENGTH = 6
TICKET_ALPHABET = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ"
# 40 random bits: one valid code admits a visitor, or a booth.
TICKET_RANDOM_LENGTH = 8


def generate_cryptographic_qr_code(
    existing_codes: set[str] | Iterable[str] | None = None,
    max_attempts: int = 32,
) -> str:
    existing = {c.upper() for c in (existing_codes or ())}
    for _ in range(max_attempts):
        suffix = "".join(secrets.choice(QR_CODE_ALPHABET) for _ in range(QR_CODE_LENGTH))
        candidate = f"EV-{suffix}"
        if candidate not in existing:
            return candidate
    raise RuntimeError(f"Failed to mint unique EV-XXXXXX pass ID after {max_attempts} attempts.")


def generate_ticket_code(role_type: str, existing_codes: set[str]) -> str:
    suffix = "SLR" if role_type == "merchant" else "BYR"
    for _ in range(40):
        mid = "".join(secrets.choice(TICKET_ALPHABET) for _ in range(TICKET_RANDOM_LENGTH))
        candidate = f"TKT-{mid}-{suffix}"
        if candidate not in existing_codes:
            existing_codes.add(candidate)
            return candidate
    raise RuntimeError("Failed to generate unique Event Ticket Code.")
