"""Write-only secret storage for ticketing credentials.

API keys and HMAC signing secrets are encrypted with Fernet (AES-128-CBC +
HMAC-SHA256, authenticated) before they touch the database, and are only
decrypted in memory right before an upstream call.

TICKETING_MASTER_KEY holds one or more comma-separated keys (newest first, for
rotation). Each is either a Fernet key (`Fernet.generate_key()`) or any
passphrase of 32+ characters, which is stretched with HKDF-SHA256.

Instead of storing a key, an organizer may name an environment variable
(`secret_env_key`). Two rules keep that from handing server secrets to a host
the organizer picked:
  * only KYUUCON_* / TICKETING_* names, minus the ones that belong to the
    server itself (sign-in with KYUUCON, the master key);
  * the value is only sent to KYUUCON's own API or to hosts that the server
    operator listed in TICKETING_ENV_KEY_HOSTS.
"""

from __future__ import annotations

import base64
import os
import re
from urllib.parse import urlsplit

from cryptography.fernet import Fernet, InvalidToken, MultiFernet
from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.kdf.hkdf import HKDF

from .models import KYUUCON_DEFAULT_ENDPOINT

MASTER_KEY_ENV = "TICKETING_MASTER_KEY"
ENV_KEY_HOSTS_ENV = "TICKETING_ENV_KEY_HOSTS"
_RESERVED_ENV_PREFIXES = ("KYUUCON_SSO_", MASTER_KEY_ENV)
SECRET_ENV_KEY_RE = re.compile(r"^(KYUUCON|TICKETING)_[A-Z0-9_]{1,58}$")
_HKDF_SALT = b"rallypos-ticketing-secrets-v1"
_MIN_PASSPHRASE = 32


class SecretStoreUnavailable(RuntimeError):
    """No usable TICKETING_MASTER_KEY is configured."""


class SecretDecryptError(RuntimeError):
    """A stored secret could not be decrypted (wrong or rotated-out key)."""


def master_keys() -> list[str]:
    """The configured keys, newest first; empty when there is none."""
    return [part for part in (p.strip() for p in os.getenv(MASTER_KEY_ENV, "").split(",")) if part]


def derive_fernet(raw: str, salt: bytes) -> Fernet:
    """Stretch a master key into a cipher. Each salt gives an unrelated one."""
    if len(raw) < _MIN_PASSPHRASE:
        raise SecretStoreUnavailable(
            f"{MASTER_KEY_ENV} must be a Fernet key or a passphrase of at least {_MIN_PASSPHRASE} characters."
        )
    derived = HKDF(algorithm=hashes.SHA256(), length=32, salt=salt, info=b"fernet").derive(
        raw.encode("utf-8")
    )
    return Fernet(base64.urlsafe_b64encode(derived))


def _to_fernet(raw: str) -> Fernet:
    try:
        return Fernet(raw.encode("ascii"))
    except (ValueError, UnicodeEncodeError):
        return derive_fernet(raw, _HKDF_SALT)


def _cipher() -> MultiFernet:
    keys = master_keys()
    if not keys:
        raise SecretStoreUnavailable(
            f"Saving ticketing API keys requires {MASTER_KEY_ENV} on the server "
            "(see backend/.env.example)."
        )
    return MultiFernet([_to_fernet(k) for k in keys])


def is_secret_store_configured() -> bool:
    try:
        _cipher()
        return True
    except SecretStoreUnavailable:
        return False


def encrypt_secret(plaintext: str) -> str:
    return _cipher().encrypt(plaintext.encode("utf-8")).decode("ascii")


def decrypt_secret(token: str | None) -> str | None:
    if not token:
        return None
    try:
        return _cipher().decrypt(token.encode("ascii")).decode("utf-8")
    except InvalidToken as exc:
        raise SecretDecryptError(
            "A saved ticketing secret could not be decrypted. Re-enter the API key / signing secret."
        ) from exc


def validate_secret_env_key(name: str | None) -> str | None:
    if name is None or not name.strip():
        return None
    clean = name.strip()
    if not SECRET_ENV_KEY_RE.fullmatch(clean):
        raise ValueError("Secret env var must be named KYUUCON_* or TICKETING_* (e.g. KYUUCON_API_KEY).")
    if clean.startswith(_RESERVED_ENV_PREFIXES):
        raise ValueError(f"{clean} belongs to the server and can't be used as a ticketing API key.")
    return clean


def env_secret_allowed_for(target_url: str | None) -> bool:
    """May a server-side key be sent to this address?"""
    allowed = {urlsplit(KYUUCON_DEFAULT_ENDPOINT).hostname}
    allowed.update(h.strip().lower() for h in os.getenv(ENV_KEY_HOSTS_ENV, "").split(",") if h.strip())
    try:
        parts = urlsplit((target_url or "").strip())
        return parts.scheme.lower() == "https" and parts.hostname in allowed
    except ValueError:
        return False


def read_env_secret(name: str | None, target_url: str | None) -> str | None:
    """The key in environment variable `name`, if it may be sent to target_url."""
    if not name or not env_secret_allowed_for(target_url):
        return None
    try:
        clean = validate_secret_env_key(name)
    except ValueError:
        return None
    value = os.getenv(clean or "", "").strip()
    return value or None
