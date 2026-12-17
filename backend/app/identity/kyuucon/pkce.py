"""PKCE (RFC 7636), S256 only: the plain method is never accepted."""

from __future__ import annotations

import base64
import hashlib
import hmac
import re
import secrets

_VERIFIER_RE = re.compile(r"^[A-Za-z0-9\-._~]{43,128}$")


def _b64url(raw: bytes) -> str:
    return base64.urlsafe_b64encode(raw).rstrip(b"=").decode("ascii")


def generate_code_verifier() -> str:
    """43-128 chars from the unreserved set (RFC 7636 4.1): 64 random bytes -> 86 chars."""
    return _b64url(secrets.token_bytes(64))


def code_challenge_s256(code_verifier: str) -> str:
    """code_challenge = BASE64URL(SHA256(ASCII(code_verifier)))."""
    return _b64url(hashlib.sha256(code_verifier.encode("ascii")).digest())


def pkce_matches(code_verifier: str, code_challenge: str) -> bool:
    if not code_verifier or not code_challenge or not _VERIFIER_RE.fullmatch(code_verifier):
        return False
    return hmac.compare_digest(code_challenge_s256(code_verifier), code_challenge)
