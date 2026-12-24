"""Per-event ticketing API config: validate, store, mask (migration 009).

A submitted config is checked against the saved row (SSRF guards, key
checks), its secrets are encrypted at rest, and only masked hints ever leave
the server.
"""

from __future__ import annotations

from datetime import datetime
from typing import Any
from urllib.parse import urlsplit

from fastapi import HTTPException, status
from psycopg import Connection, errors as pg_errors

from ..config import is_development
from ..schemas import TicketingConfigIn, TicketingConfigOut, TicketingTestResponse
from ..services.ticketing import MIGRATION_009_MISSING, TicketingConfigError, VerificationOutcome, verification_service
from ..services.ticketing.adapters import MOCK_NOT_ALLOWED_MESSAGE, parse_custom_adapter_config
from ..services.ticketing.crypto import (
    SecretDecryptError,
    SecretStoreUnavailable,
    decrypt_secret,
    encrypt_secret,
    env_secret_allowed_for,
    is_secret_store_configured,
    read_env_secret,
    validate_secret_env_key,
)
from ..services.ticketing.http import run_with_client
from ..services.ticketing.models import KYUUCON_DEFAULT_ENDPOINT, TicketingConfig
from ..services.ticketing.redaction import secret_hint
from ..services.ticketing.service import (
    TicketingMigrationMissing,
    default_config_row,
    fetch_config_row,
    jsonb,
    lookup_target,
)
from ..services.ticketing.ssrf import ensure_public_url

PROVIDER_LABELS = {
    "kyuucon_2026": "KYUUCON 2026",
    "custom_rest": "Custom REST API",
    "mock": "Mock / Demo",
}
INVALID_CONFIG_VALUE = "Ticketing config has an invalid value."
REENTER_SECRETS_MESSAGE = (
    "The ticketing address changed. Enter the API key and signing secret again: "
    "the saved ones are never sent to a new address."
)
ENV_KEY_HOST_MESSAGE = (
    "This server key may only be used with KYUUCON's own API. "
    "Enter an API key for this address, or ask the server operator to allow it."
)


def iso(value: Any) -> str | None:
    return value.isoformat() if isinstance(value, datetime) else (str(value) if value else None)


def migration_missing() -> HTTPException:
    return HTTPException(status_code=status.HTTP_503_SERVICE_UNAVAILABLE, detail=MIGRATION_009_MISSING)


def unprocessable(message: str) -> HTTPException:
    return HTTPException(status_code=422, detail=message)


def _row_target(row: dict[str, Any]) -> str | None:
    return lookup_target(row["provider_type"], row["endpoint_url"], row.get("custom_adapter_config"))


def _origin(url: str | None) -> tuple[str, str | None, int | None] | None:
    if not url:
        return None
    parts = urlsplit(url.strip())
    scheme = parts.scheme.lower()
    return scheme, parts.hostname, parts.port or {"https": 443, "http": 80}.get(scheme)


def _placeholder_url(template: str) -> str:
    return template.replace("{ticket_code}", "X").replace("{event_id}", "X")


# ----------------------------------------------------------------------------
# Reading
# ----------------------------------------------------------------------------
def load_row(conn: Connection[dict[str, Any]], event_id: str) -> dict[str, Any]:
    """The saved config row, or the defaults when the event has none yet."""
    try:
        with conn.transaction():
            with conn.cursor() as cur:
                row = fetch_config_row(cur, event_id)
    except TicketingMigrationMissing as exc:
        raise migration_missing() from exc
    return row or default_config_row(event_id)


def load_row_if_migrated(conn: Connection[dict[str, Any]], event_id: str) -> dict[str, Any] | None:
    """The saved config row; None when there is none or migration 009 is missing."""
    try:
        with conn.transaction():
            with conn.cursor() as cur:
                return fetch_config_row(cur, event_id)
    except TicketingMigrationMissing:
        return None


def config_out(row: dict[str, Any]) -> TicketingConfigOut:
    env_key = row.get("secret_env_key")
    if row.get("api_key_encrypted"):
        source = "stored"
    elif env_key and read_env_secret(env_key, _row_target(row)):
        source = "env"
    else:
        source = "none"
    hint = row.get("api_key_hint")
    return TicketingConfigOut(
        event_id=str(row["event_id"]),
        enabled=bool(row["enabled"]),
        provider_type=row["provider_type"],
        endpoint_url=row["endpoint_url"],
        has_api_key=source != "none",
        api_key_hint=f"••••{hint}" if hint and source == "stored" else None,
        api_key_source=source,
        secret_env_key=env_key,
        has_signing_secret=bool(row.get("signing_secret_encrypted")),
        hmac_enabled=bool(row["hmac_enabled"]),
        accepted_event_ids=[str(x) for x in (row.get("accepted_event_ids") or [])],
        requested_fields=[str(x) for x in row["requested_fields"]] if row.get("requested_fields") else None,
        custom_adapter_config=row.get("custom_adapter_config"),
        timeout_ms=int(row["timeout_ms"]),
        failure_policy=row["failure_policy"],
        locked_until=iso(row.get("locked_until")),
        updated_at=iso(row.get("updated_at")),
        secret_store_configured=is_secret_store_configured(),
    )


# ----------------------------------------------------------------------------
# Validating a submitted config
# ----------------------------------------------------------------------------
def _resolve_endpoint(payload: TicketingConfigIn, row: dict[str, Any]) -> str:
    provider = payload.provider_type
    endpoint = payload.endpoint_url.strip()
    if provider == "kyuucon_2026" and not endpoint:
        endpoint = KYUUCON_DEFAULT_ENDPOINT
    if provider == "mock" and not endpoint:
        endpoint = row.get("endpoint_url") or KYUUCON_DEFAULT_ENDPOINT
    return endpoint


def _resolve_custom_adapter(payload: TicketingConfigIn, endpoint: str) -> tuple[dict[str, Any] | None, str]:
    """Validated custom adapter spec, and the endpoint it implies when none was given."""
    provider = payload.provider_type
    custom = payload.custom_adapter_config
    if provider == "custom_rest" or custom:
        try:
            spec = parse_custom_adapter_config(custom)
        except ValueError as exc:
            message = str(exc).splitlines()
            raise unprocessable("Custom adapter config is invalid: " + " ".join(message[:3])[:400]) from exc
        custom = spec.model_dump(exclude_none=True)
        if provider == "custom_rest" and not endpoint:
            endpoint = _placeholder_url(spec.url_template or "")
    if provider == "custom_rest" and not endpoint:
        raise unprocessable("Custom REST needs an endpoint URL.")
    return custom, endpoint


def _check_public_targets(provider: str, endpoint: str, custom: dict[str, Any] | None) -> None:
    """SSRF guard: every upstream URL must resolve to a public address."""
    if provider == "mock":
        return
    targets = [endpoint]
    if provider == "custom_rest" and custom and custom.get("url_template"):
        targets.append(_placeholder_url(custom["url_template"]))
    for target in targets:
        try:
            run_with_client(
                lambda _client, t=target: ensure_public_url(
                    t, require_https=provider == "kyuucon_2026", resolver=verification_service.resolver
                ),
                timeout_s=10,
            )
        except TicketingConfigError as exc:
            raise unprocessable(str(exc)) from exc


def _saved_secrets(row: dict[str, Any]) -> tuple[str | None, str | None]:
    try:
        return decrypt_secret(row.get("api_key_encrypted")), decrypt_secret(row.get("signing_secret_encrypted"))
    except (SecretDecryptError, SecretStoreUnavailable):
        return None, None


def _encrypted_secret_columns(payload: TicketingConfigIn) -> dict[str, Any]:
    columns: dict[str, Any] = {}
    try:
        if payload.clear_api_key:
            columns["api_key_encrypted"] = None
            columns["api_key_hint"] = None
        elif payload.api_key:
            columns["api_key_encrypted"] = encrypt_secret(payload.api_key)
            columns["api_key_hint"] = secret_hint(payload.api_key)
        if payload.clear_signing_secret:
            columns["signing_secret_encrypted"] = None
        elif payload.signing_secret:
            columns["signing_secret_encrypted"] = encrypt_secret(payload.signing_secret)
    except SecretStoreUnavailable as exc:
        raise HTTPException(status_code=status.HTTP_503_SERVICE_UNAVAILABLE, detail=str(exc)) from exc
    return columns


def resolve_input(
    payload: TicketingConfigIn, row: dict[str, Any], *, for_save: bool
) -> tuple[dict[str, Any], TicketingConfig]:
    """Validate a submitted config against the saved row.

    Returns (columns to store, runtime config with plaintext secrets).
    """
    provider = payload.provider_type
    if provider == "mock" and not is_development():
        raise unprocessable(MOCK_NOT_ALLOWED_MESSAGE)
    endpoint = _resolve_endpoint(payload, row)
    try:
        env_key = validate_secret_env_key(payload.secret_env_key)
    except ValueError as exc:
        raise unprocessable(str(exc)) from exc
    custom, endpoint = _resolve_custom_adapter(payload, endpoint)
    _check_public_targets(provider, endpoint, custom)

    # Secrets: plaintext only in memory; encrypted at rest.
    saved_api_key, saved_signing = _saved_secrets(row)
    target = lookup_target(provider, endpoint, custom)
    if target is not None and _origin(target) != _origin(_row_target(row)):
        reuses_key = row.get("api_key_encrypted") and not payload.api_key and not payload.clear_api_key
        reuses_signing = row.get("signing_secret_encrypted") and not payload.signing_secret and not payload.clear_signing_secret
        if reuses_key or reuses_signing:
            raise unprocessable(REENTER_SECRETS_MESSAGE)
    api_key = None if payload.clear_api_key else (payload.api_key or saved_api_key)
    signing = None if payload.clear_signing_secret else (payload.signing_secret or saved_signing)
    runtime_api_key = api_key or read_env_secret(env_key, target)
    if not api_key and env_key and target is not None and not env_secret_allowed_for(target):
        raise unprocessable(ENV_KEY_HOST_MESSAGE)

    if payload.enabled and provider != "mock" and not runtime_api_key:
        raise unprocessable("Add an API key (or a KYUUCON_* env var name) before enabling live verification.")
    if payload.hmac_enabled and not signing:
        raise unprocessable("HMAC signing is on but no signing secret is saved.")

    columns: dict[str, Any] = {
        "enabled": payload.enabled,
        "provider_type": provider,
        "endpoint_url": endpoint,
        "secret_env_key": env_key,
        "hmac_enabled": payload.hmac_enabled,
        "accepted_event_ids": jsonb(payload.accepted_event_ids),
        "requested_fields": jsonb(payload.requested_fields),
        "custom_adapter_config": jsonb(custom),
        "timeout_ms": payload.timeout_ms,
        "failure_policy": payload.failure_policy,
    }
    if for_save:
        columns.update(_encrypted_secret_columns(payload))
        credentials_changed = (
            payload.api_key is not None
            or payload.clear_api_key
            or endpoint != row.get("endpoint_url")
            or provider != row.get("provider_type")
        )
        if credentials_changed:
            columns["locked_until"] = None

    keep_lock = endpoint == row.get("endpoint_url") and payload.api_key is None
    runtime = TicketingConfig(
        event_id=str(row["event_id"]),
        enabled=payload.enabled,
        provider_type=provider,
        endpoint_url=endpoint,
        api_key=runtime_api_key,
        signing_secret=signing,
        hmac_enabled=payload.hmac_enabled,
        accepted_event_ids=tuple(payload.accepted_event_ids),
        requested_fields=tuple(payload.requested_fields or ()),
        custom_adapter_config=custom,
        timeout_ms=payload.timeout_ms,
        failure_policy=payload.failure_policy,
        locked_until=row.get("locked_until") if keep_lock else None,
    )
    return columns, runtime


# ----------------------------------------------------------------------------
# Writing
# ----------------------------------------------------------------------------
def upsert_config_row(cur: Any, event_id: str, columns: dict[str, Any]) -> dict[str, Any]:
    """Insert or update the config; database errors become 503 / 422 responses."""
    names = list(columns)
    insert_cols = ", ".join(["event_id", *names])
    placeholders = ", ".join(["%s"] * (len(names) + 1))
    updates = ", ".join(f"{name} = EXCLUDED.{name}" for name in names)
    try:
        cur.execute(
            f"""
            INSERT INTO public.event_ticketing_configs ({insert_cols})
            VALUES ({placeholders})
            ON CONFLICT (event_id) DO UPDATE SET {updates}, updated_at = NOW()
            RETURNING *
            """,
            (event_id, *columns.values()),
        )
    except pg_errors.UndefinedTable as exc:
        raise migration_missing() from exc
    except pg_errors.CheckViolation as exc:
        raise unprocessable(INVALID_CONFIG_VALUE) from exc
    return cur.fetchone()


def prepare_new_event_config(payload: TicketingConfigIn, event_id: str) -> dict[str, Any]:
    """Phase 15 (Create New Event): validate a ticketing config for an event
    that is about to be created. Same rules as PUT .../ticketing-config (SSRF
    guards, encryption, key checks); raises 422/503 before anything is written."""
    columns, _runtime = resolve_input(payload, default_config_row(event_id), for_save=True)
    return columns


def insert_new_event_config(cur: Any, event_id: str, columns: dict[str, Any]) -> dict[str, Any]:
    """Write the prepared config inside the caller's event-creation transaction."""
    return upsert_config_row(cur, event_id, columns)


# ----------------------------------------------------------------------------
# Provider badges on event cards (public info)
# ----------------------------------------------------------------------------
def ticketing_badges(conn: Connection[dict[str, Any]]) -> dict[str, tuple[str, bool]]:
    """{event_id: (provider_type, enabled)} for every event with a saved config.
    Empty before migration 009 (no badge rather than an error)."""
    try:
        with conn.transaction():
            with conn.cursor() as cur:
                cur.execute("SELECT event_id, provider_type, enabled FROM public.event_ticketing_configs")
                rows = cur.fetchall()
    except pg_errors.UndefinedTable:
        return {}
    return {str(r["event_id"]): (str(r["provider_type"]), bool(r["enabled"])) for r in rows}


def attach_ticketing_badge(event: dict[str, Any], badges: dict[str, tuple[str, bool]]) -> dict[str, Any]:
    badge = badges.get(str(event["id"]))
    if badge is None:
        return event
    return with_ticketing_badge(event, *badge)


def with_ticketing_badge(event: dict[str, Any], provider_type: str, enabled: bool) -> dict[str, Any]:
    return {**event, "ticketing_provider_type": provider_type, "ticketing_enabled": enabled}


# ----------------------------------------------------------------------------
# "Test Connection" results
# ----------------------------------------------------------------------------
def test_response(outcome: VerificationOutcome, config: TicketingConfig, *, tested_saved: bool) -> TicketingTestResponse:
    r = outcome.result
    return TicketingTestResponse(
        valid=r.valid,
        allowed=outcome.allowed,
        status=r.status,
        ticket_status=r.ticket_status,
        holder_assigned=r.holder_assigned,
        holder_name=r.holder_name,
        holder_pairwise_id=r.holder_pairwise_id,
        ticket_tier=r.ticket_tier,
        external_event_id=r.external_event_id,
        external_event_title=r.external_event_title,
        check_in_scanned=r.check_in_scanned,
        http_status=r.http_status,
        latency_ms=r.latency_ms,
        upstream_request_id=r.upstream_request_id,
        rate_limit_remaining=r.rate_limit_remaining,
        daily_quota_remaining=r.daily_quota_remaining,
        warning_message=r.warning_message,
        ticket_code_masked=outcome.ticket_code_masked,
        locked_until=iso(outcome.locked_until),
        provider_type=config.provider_type,
        tested_saved_config=tested_saved,
    )
