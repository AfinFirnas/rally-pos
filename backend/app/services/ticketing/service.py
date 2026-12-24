"""TicketingVerificationService: config loading, lookups, policy, audit log.

verify_ticket_holder() is called from sync route handlers BEFORE they take
any row lock, so a slow upstream never holds a POS or claim transaction open.
Its own bookkeeping (lock window, audit log, holder snapshot) is written on a
separate short connection and committed at once, so a rejected scan is still
logged even though the request itself then fails.

No caching: every call performs a fresh upstream lookup, except that
overlapping identical lookups share one in-flight call (Singleflight).
"""

from __future__ import annotations

import math
from collections.abc import Callable
from contextlib import AbstractContextManager
from datetime import datetime, timedelta, timezone
from typing import Any

import httpx
from psycopg import Connection, Cursor, errors as pg_errors
from psycopg.types.json import Jsonb

from .adapters import build_adapter
from .crypto import SecretDecryptError, decrypt_secret, read_env_secret
from .http import run_with_client
from .models import (
    KYUUCON_DEFAULT_ENDPOINT,
    UNAVAILABLE_STATUSES,
    TicketingConfig,
    TicketingConfigError,
    TicketVerificationResult,
    VerificationOutcome,
)
from .redaction import get_logger, mask_ticket_code, normalize_ticket_code, ticket_code_fingerprint
from .singleflight import Singleflight
from .ssrf import Resolver

logger = get_logger()

ConnectionFactory = Callable[[], AbstractContextManager[Connection[dict[str, Any]]]]

MIGRATION_009_MISSING = (
    "Ticket verification is not available yet: "
    "apply sql/migrations/009_phase12_ticketing_verification.sql."
)
FAIL_OPEN_WARNING = "Ticket service unavailable: allowed because this pass was verified before."
LOG_PAGE_SIZE = 20


class TicketingMigrationMissing(RuntimeError):
    pass


def _default_connection() -> AbstractContextManager[Connection[dict[str, Any]]]:
    from ...database import pool

    return pool.connection(timeout=5.0)


_connection_factory: ConnectionFactory = _default_connection


def set_connection_factory(factory: ConnectionFactory | None) -> None:
    """Tests: where the service writes its audit rows (default: the app pool)."""
    global _connection_factory
    _connection_factory = factory or _default_connection


# ----------------------------------------------------------------------------
# Config rows
# ----------------------------------------------------------------------------
def fetch_config_row(cur: Cursor[dict[str, Any]], event_id: str) -> dict[str, Any] | None:
    try:
        cur.execute("SELECT * FROM public.event_ticketing_configs WHERE event_id = %s", (event_id,))
    except pg_errors.UndefinedTable as exc:
        raise TicketingMigrationMissing(MIGRATION_009_MISSING) from exc
    return cur.fetchone()


def default_config_row(event_id: str) -> dict[str, Any]:
    return {
        "event_id": event_id,
        "enabled": False,
        "provider_type": "kyuucon_2026",
        "endpoint_url": KYUUCON_DEFAULT_ENDPOINT,
        "api_key_encrypted": None,
        "api_key_hint": None,
        "secret_env_key": None,
        "signing_secret_encrypted": None,
        "hmac_enabled": False,
        "accepted_event_ids": [],
        "requested_fields": None,
        "custom_adapter_config": None,
        "timeout_ms": 2500,
        "failure_policy": "strict",
        "locked_until": None,
        "updated_at": None,
    }


def lookup_target(provider_type: str, endpoint_url: str, custom: dict[str, Any] | None) -> str | None:
    """The address that receives the API key with this config (None: nothing is sent)."""
    if provider_type == "mock":
        return None
    if provider_type == "custom_rest" and custom and custom.get("url_template"):
        return str(custom["url_template"])
    return endpoint_url


def row_to_config(row: dict[str, Any]) -> TicketingConfig:
    """Decrypt secrets into an in-memory config (raises SecretDecryptError)."""
    api_key = decrypt_secret(row.get("api_key_encrypted")) or read_env_secret(
        row.get("secret_env_key"),
        lookup_target(row["provider_type"], row["endpoint_url"], row.get("custom_adapter_config")),
    )
    return TicketingConfig(
        event_id=str(row["event_id"]),
        enabled=bool(row["enabled"]),
        provider_type=row["provider_type"],
        endpoint_url=row["endpoint_url"],
        api_key=api_key,
        signing_secret=decrypt_secret(row.get("signing_secret_encrypted")),
        hmac_enabled=bool(row["hmac_enabled"]),
        accepted_event_ids=tuple(str(x) for x in (row.get("accepted_event_ids") or [])),
        requested_fields=tuple(str(x) for x in (row.get("requested_fields") or [])),
        custom_adapter_config=row.get("custom_adapter_config"),
        timeout_ms=int(row["timeout_ms"]),
        failure_policy=row["failure_policy"],
        locked_until=row.get("locked_until"),
    )


def load_enabled_config(
    event_id: str, conn: Connection[dict[str, Any]] | None = None
) -> TicketingConfig | None:
    """The event's config if verification is enabled, else None.

    With `conn` (the request's connection) the read runs in a savepoint, so a
    database without migration 009 simply reports "not enabled" without
    aborting the request's transaction. Without it, a short pool connection
    is used.
    """
    try:
        if conn is not None:
            with conn.transaction():
                with conn.cursor() as cur:
                    row = fetch_config_row(cur, event_id)
        else:
            with _connection_factory() as own:
                with own.cursor() as cur:
                    row = fetch_config_row(cur, event_id)
    except TicketingMigrationMissing:
        return None
    if not row or not row["enabled"]:
        return None
    return row_to_config(row)


# ----------------------------------------------------------------------------
# Service
# ----------------------------------------------------------------------------
def decide(
    result: TicketVerificationResult, config: TicketingConfig, participant: dict[str, Any] | None
) -> tuple[bool, str | None]:
    if result.valid:
        return True, None
    if (
        result.status in UNAVAILABLE_STATUSES
        and config.failure_policy == "fail_open_if_checked_in"
        and participant is not None
        and participant.get("last_verified_at") is not None
    ):
        return True, FAIL_OPEN_WARNING
    return False, None


class TicketingVerificationService:
    def __init__(self, *, resolver: Resolver | None = None) -> None:
        self.resolver = resolver
        self.singleflight = Singleflight()

    async def lookup(
        self, client: httpx.AsyncClient, config: TicketingConfig, ticket_code: str
    ) -> TicketVerificationResult:
        """One upstream lookup (coalesced with an identical one in flight)."""
        key = (config.event_id, config.provider_type, config.endpoint_url, ticket_code_fingerprint(ticket_code))
        try:
            adapter = build_adapter(config, resolver=self.resolver)
            result, _shared = await self.singleflight.do(key, lambda: adapter.lookup(client, ticket_code))
            return result
        except (TicketingConfigError, ValueError) as exc:
            return TicketVerificationResult(valid=False, status="UPSTREAM_ERROR", warning_message=str(exc))
        except Exception as exc:  # never let an adapter bug leak a traceback with secrets
            logger.error(
                "Ticket lookup failed for event %s (%s): %s",
                config.event_id,
                mask_ticket_code(ticket_code),
                type(exc).__name__,
            )
            return TicketVerificationResult(
                valid=False, status="UPSTREAM_ERROR", warning_message="Ticket lookup failed unexpectedly."
            )

    def verify_ticket_holder(
        self,
        *,
        event_id: str,
        ticket_code: str,
        trigger_source: str,
        participant: dict[str, Any] | None = None,
        config: TicketingConfig | None = None,
        persist_lock: bool = True,
        record: bool = True,
    ) -> VerificationOutcome:
        """`record=False` (pre-save test of an event that does not exist yet):
        no log row, no lock, no participant update."""
        if config is None:
            config = load_enabled_config(event_id)
            if config is None:
                raise TicketingConfigError("Ticket verification is not enabled for this event.")
        code = normalize_ticket_code(ticket_code)
        masked = mask_ticket_code(code)
        now = datetime.now(timezone.utc)

        if config.locked_until is not None and config.locked_until > now:
            wait = max(1, math.ceil((config.locked_until - now).total_seconds()))
            result = TicketVerificationResult(
                valid=False,
                status="TEMP_LOCKED",
                retry_after_seconds=wait,
                warning_message=f"Ticket lookups are paused for {wait}s (provider lock); nothing was sent.",
            )
        else:
            budget = config.timeout_ms * 2 / 1000 + 5
            result = run_with_client(lambda client: self.lookup(client, config, code), timeout_s=budget)

        locked_until = None
        if result.status == "TEMP_LOCKED" and result.http_status == 429 and result.retry_after_seconds:
            locked_until = now + timedelta(seconds=result.retry_after_seconds)

        allowed, policy_warning = decide(result, config, participant)
        if policy_warning:
            result = result.with_updates(warning_message=policy_warning)

        participant_id = str(participant["id"]) if participant else None
        log_id = None if not record else self._record(
            config=config,
            result=result,
            allowed=allowed,
            masked=masked,
            trigger_source=trigger_source,
            participant_id=participant_id,
            locked_until=locked_until if persist_lock else None,
            now=now,
        )
        if result.status != "VALID":
            logger.info(
                "Ticket verification %s for event %s via %s (%s, http=%s, request=%s)",
                result.status,
                config.event_id,
                trigger_source,
                masked,
                result.http_status,
                result.upstream_request_id,
            )
        return VerificationOutcome(
            result=result,
            allowed=allowed,
            ticket_code_masked=masked,
            log_id=log_id,
            locked_until=locked_until or (config.locked_until if result.status == "TEMP_LOCKED" else None),
        )

    def _record(
        self,
        *,
        config: TicketingConfig,
        result: TicketVerificationResult,
        allowed: bool,
        masked: str,
        trigger_source: str,
        participant_id: str | None,
        locked_until: datetime | None,
        now: datetime,
    ) -> str | None:
        try:
            with _connection_factory() as conn:
                with conn.cursor() as cur:
                    if locked_until is not None:
                        cur.execute(
                            """
                            UPDATE public.event_ticketing_configs
                            SET locked_until = GREATEST(COALESCE(locked_until, %s), %s)
                            WHERE event_id = %s
                            """,
                            (locked_until, locked_until, config.event_id),
                        )
                    cur.execute(
                        """
                        INSERT INTO public.ticket_verification_logs (
                            event_id, participant_id, trigger_source, ticket_code_masked,
                            result_status, allowed, http_status, upstream_request_id,
                            rate_limit_remaining, daily_quota_remaining, latency_ms
                        )
                        VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s)
                        RETURNING id
                        """,
                        (
                            config.event_id,
                            participant_id,
                            trigger_source,
                            masked,
                            result.status,
                            allowed,
                            result.http_status,
                            result.upstream_request_id,
                            result.rate_limit_remaining,
                            result.daily_quota_remaining,
                            max(0, int(result.latency_ms)),
                        ),
                    )
                    log_id = str(cur.fetchone()["id"])
                    if participant_id and result.status == "VALID":
                        cur.execute(
                            """
                            UPDATE public.event_participants
                            SET holder_name = %s,
                                holder_pairwise_id = %s,
                                ticket_tier = %s,
                                last_verified_at = %s
                            WHERE id = %s
                            """,
                            (
                                result.holder_name,
                                result.holder_pairwise_id,
                                result.ticket_tier,
                                now,
                                participant_id,
                            ),
                        )
                conn.commit()
                return log_id
        except Exception as exc:
            logger.error("Could not record ticket verification for event %s: %s", config.event_id, type(exc).__name__)
            return None


def recent_logs(cur: Cursor[dict[str, Any]], event_id: str, limit: int = LOG_PAGE_SIZE) -> list[dict[str, Any]]:
    cur.execute(
        """
        SELECT * FROM public.ticket_verification_logs
        WHERE event_id = %s
        ORDER BY created_at DESC
        LIMIT %s
        """,
        (event_id, limit),
    )
    return cur.fetchall()


def recent_allowed_scan(
    cur: Cursor[dict[str, Any]], *, participant_id: str, within: timedelta
) -> bool:
    """Was this pass let through by a POS pass scan in the last `within`?"""
    cur.execute(
        """
        SELECT 1 FROM public.ticket_verification_logs
        WHERE participant_id = %s
          AND trigger_source = 'pos_pass_scan'
          AND allowed
          AND created_at > NOW() - %s
        ORDER BY created_at DESC
        LIMIT 1
        """,
        (participant_id, within),
    )
    return cur.fetchone() is not None


def jsonb(value: Any) -> Jsonb | None:
    return None if value is None else Jsonb(value)


# Process-wide service (one Singleflight per worker).
verification_service = TicketingVerificationService()

__all__ = [
    "FAIL_OPEN_WARNING",
    "MIGRATION_009_MISSING",
    "SecretDecryptError",
    "TicketingMigrationMissing",
    "TicketingVerificationService",
    "default_config_row",
    "fetch_config_row",
    "jsonb",
    "load_enabled_config",
    "recent_allowed_scan",
    "recent_logs",
    "row_to_config",
    "set_connection_factory",
    "verification_service",
]
