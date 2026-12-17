"""KYUUCON sign-in errors and their user-facing messages (never hold secrets)."""

from __future__ import annotations

MIGRATION_013_MISSING = (
    "KYUUCON sign-in is not available yet: apply sql/migrations/013_phase15_kyuucon_sso.sql."
)
SSO_DISABLED_MESSAGE = "KYUUCON sign-in is not enabled on this server."
STATE_INVALID_MESSAGE = "This KYUUCON sign-in link has expired or was already used. Please try again."
SSO_FAILED_MESSAGE = "KYUUCON sign-in failed. Please try again."
SSO_CANCELLED_MESSAGE = "KYUUCON sign-in was cancelled."
ONBOARDING_INVALID_MESSAGE = "Your KYUUCON sign-in expired. Please continue with KYUUCON again."
TICKET_INVALID_MESSAGE = "This sign-in link has expired or was already used. Please sign in again."
ALREADY_REGISTERED_MESSAGE = (
    "This KYUUCON account already has a RallyPOS account. Continue with KYUUCON to sign in."
)


class SsoError(Exception):
    """A user-facing KYUUCON sign-in failure (safe to show; never has secrets)."""

    def __init__(self, message: str, *, status_code: int = 400) -> None:
        super().__init__(message)
        self.status_code = status_code


class SsoMigrationMissing(SsoError):
    def __init__(self) -> None:
        super().__init__(MIGRATION_013_MISSING, status_code=503)
