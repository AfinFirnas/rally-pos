"""3rd-party ticket holder verification (Phase 12, migration 009).

Visitor passes on an event with verification enabled are checked against an
external ticketing API on every POS pass scan, Claim Receipt QR claim and
external-ticket check-in:

    KyuuconAdapter        KYUUCON 2026 External Ticket Lookup API (built in)
    CustomRestAdapter     any REST API, described by organizer config
    MockTicketingAdapter  KYUUCON look-alike for Demo Mode and tests
"""

from .errors import (
    TICKET_NOT_LINKED_MESSAGE,
    TICKET_SERVICE_UNAVAILABLE_MESSAGE,
    outcome_message,
    raise_for_outcome,
)
from .models import (
    KYUUCON_DEFAULT_ENDPOINT,
    TicketingConfig,
    TicketingConfigError,
    TicketVerificationResult,
    VerificationOutcome,
)
from .redaction import mask_ticket_code
from .service import (
    MIGRATION_009_MISSING,
    TicketingMigrationMissing,
    TicketingVerificationService,
    load_enabled_config,
    verification_service,
)

__all__ = [
    "KYUUCON_DEFAULT_ENDPOINT",
    "MIGRATION_009_MISSING",
    "TICKET_NOT_LINKED_MESSAGE",
    "TICKET_SERVICE_UNAVAILABLE_MESSAGE",
    "TicketVerificationResult",
    "TicketingConfig",
    "TicketingConfigError",
    "TicketingMigrationMissing",
    "TicketingVerificationService",
    "VerificationOutcome",
    "load_enabled_config",
    "mask_ticket_code",
    "outcome_message",
    "raise_for_outcome",
    "verification_service",
]
