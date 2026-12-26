"""How a Void PIN is kept in events.admin_void_pin: encrypted, so a copy of the
database or a backup does not give the PINs away.

The key is derived from TICKETING_MASTER_KEY and differs from the one ticketing
secrets use. Reversible on purpose: organizers can look a PIN up again.

A value without the prefix is a PIN from before encryption. It keeps working
until scripts/encrypt_void_pins.py or a new PIN replaces it.
"""

from __future__ import annotations

from cryptography.fernet import InvalidToken, MultiFernet

from ..config import is_development
from ..services.ticketing.crypto import MASTER_KEY_ENV, SecretStoreUnavailable, derive_fernet, master_keys

ENCRYPTED_PREFIX = "enc:v1:"
_SALT = b"rallypos-void-pin-v1"
# Public, so no protection: it only lets a development server run without a key.
_DEVELOPMENT_KEY = "rallypos-development-only-void-pin-key"


class VoidPinUnreadable(RuntimeError):
    """The stored PIN was encrypted with a key this server does not have."""


def _cipher() -> MultiFernet:
    """Encrypts with the newest key and reads with all of them."""
    keys = master_keys()
    if is_development():
        keys.append(_DEVELOPMENT_KEY)
    if not keys:
        raise SecretStoreUnavailable(
            f"Saving a Void PIN requires {MASTER_KEY_ENV} on the server (see backend/.env.example)."
        )
    return MultiFernet([derive_fernet(key, _SALT) for key in keys])


def is_encrypted(stored: str) -> bool:
    return stored.startswith(ENCRYPTED_PREFIX)


def encrypt_void_pin(pin: str) -> str:
    """Raises SecretStoreUnavailable without a key; a PIN is never saved as plain text instead."""
    return ENCRYPTED_PREFIX + _cipher().encrypt(pin.encode("utf-8")).decode("ascii")


def decrypt_void_pin(stored: str) -> str:
    if not is_encrypted(stored):
        return stored
    try:
        return _cipher().decrypt(stored.removeprefix(ENCRYPTED_PREFIX)).decode("utf-8")
    except (InvalidToken, SecretStoreUnavailable) as exc:
        raise VoidPinUnreadable("This Void PIN was encrypted with another key.") from exc


def void_pin_for_organizer(stored: str) -> str:
    """The PIN to show. An unreadable one can't void anything, so it counts as
    not set: the organizer is then asked for a new one."""
    try:
        return decrypt_void_pin(stored)
    except VoidPinUnreadable:
        return ""
