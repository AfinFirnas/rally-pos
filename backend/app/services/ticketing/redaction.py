"""Redaction helpers: raw ticket codes and credentials never reach a log.

mask_ticket_code() is the only form a ticket code takes outside the request
that carries it (DB logs, app logs, API responses). RedactingFilter is
defence in depth on the `rallypos.ticketing` logger: even a mistaken log
call cannot print a Bearer token or an HMAC signature.
"""

from __future__ import annotations

import hashlib
import logging
import re

_BEARER_RE = re.compile(r"(?i)\bbearer\s+[A-Za-z0-9._~+/=-]+")
_SIGNATURE_RE = re.compile(r"(?i)\bv1=[0-9a-f]{16,}")
_AUTH_HEADER_RE = re.compile(
    r"(?i)(authorization|x-kyuu-signature|x-api-key)(['\"]?\s*[:=]\s*['\"]?)(?:bearer\s+)?[^'\",\s}]+"
)


def normalize_ticket_code(raw: str | None) -> str:
    return (raw or "").strip().upper()


def mask_ticket_code(raw: str | None) -> str:
    """`KYC26-VALID-0001` -> `***-0001`. Short codes keep at most 2 chars."""
    code = normalize_ticket_code(raw)
    alnum = re.sub(r"[^A-Z0-9]", "", code)
    if len(alnum) >= 8:
        tail = alnum[-4:]
    elif len(alnum) >= 4:
        tail = alnum[-2:]
    else:
        tail = ""
    return f"***-{tail}" if tail else "***"


def ticket_code_fingerprint(raw: str | None) -> str:
    """Stable, non-reversible key for in-flight de-duplication."""
    return hashlib.sha256(normalize_ticket_code(raw).encode("utf-8")).hexdigest()


def secret_hint(secret: str | None) -> str | None:
    if not secret:
        return None
    return secret[-4:] if len(secret) >= 12 else None


def scrub(text: str, *secrets: str | None) -> str:
    out = _AUTH_HEADER_RE.sub(lambda m: f"{m.group(1)}{m.group(2)}[REDACTED]", text)
    out = _BEARER_RE.sub("Bearer [REDACTED]", out)
    out = _SIGNATURE_RE.sub("v1=[REDACTED]", out)
    for secret in secrets:
        if secret and len(secret) >= 4:
            out = out.replace(secret, "[REDACTED]")
    return out


class RedactingFilter(logging.Filter):
    """Scrubs credentials from every record of the ticketing logger."""

    def filter(self, record: logging.LogRecord) -> bool:
        try:
            message = record.getMessage()
        except Exception:  # pragma: no cover - malformed record
            return True
        cleaned = scrub(message)
        if cleaned != message:
            record.msg = cleaned
            record.args = None
        return True


def get_logger() -> logging.Logger:
    logger = logging.getLogger("rallypos.ticketing")
    if not any(isinstance(f, RedactingFilter) for f in logger.filters):
        logger.addFilter(RedactingFilter())
    return logger
