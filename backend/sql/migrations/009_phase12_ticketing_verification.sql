-- ============================================================================
-- Migration 009: Phase 12 — 3rd-party ticket holder verification
--
-- Apply AFTER 008 on an existing database (fresh installs get the same shape
-- from sql/schema.sql). Idempotent and additive: no existing row is changed.
--
--   psql -U postgres -d rallypos -v ON_ERROR_STOP=1 -f sql\migrations\009_phase12_ticketing_verification.sql
--
-- 1. event_ticketing_configs   one row per event (1:1, cascades with the event):
--                              which external ticketing API verifies visitor
--                              passes (KYUUCON 2026, a custom REST API or the
--                              built-in mock) and how. Secrets are stored only
--                              encrypted (TICKETING_MASTER_KEY) and are never
--                              returned by the API.
-- 2. event_participants        external ticket the pass was checked in with
--                              and a display snapshot of the verified holder.
--                              The snapshot is NOT a validity cache: every scan
--                              and claim performs a fresh upstream lookup.
-- 3. ticket_verification_logs  audit + quota observability. Never stores a raw
--                              ticket code, API key or signature.
-- ============================================================================

BEGIN;

-- ----------------------------------------------------------------------------
-- 1. event_ticketing_configs
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.event_ticketing_configs (
    event_id UUID PRIMARY KEY REFERENCES public.events (id) ON DELETE CASCADE,
    enabled BOOLEAN NOT NULL DEFAULT FALSE,
    provider_type TEXT NOT NULL DEFAULT 'kyuucon_2026'
        CHECK (provider_type IN ('kyuucon_2026', 'custom_rest', 'mock')),
    endpoint_url TEXT NOT NULL
        DEFAULT 'https://kyuucon-api.jagadsaga.group/v1/external/tickets/lookup'
        CHECK (char_length(endpoint_url) BETWEEN 1 AND 2048),
    api_key_encrypted TEXT,
    -- Last 4 characters of the API key, for the masked "••••abcd" badge.
    api_key_hint TEXT
        CHECK (api_key_hint IS NULL OR char_length(api_key_hint) <= 8),
    secret_env_key TEXT
        CHECK (secret_env_key IS NULL OR secret_env_key ~ '^[A-Z][A-Z0-9_]{0,63}$'),
    signing_secret_encrypted TEXT,
    hmac_enabled BOOLEAN NOT NULL DEFAULT FALSE,
    accepted_event_ids JSONB NOT NULL DEFAULT '[]'::jsonb
        CHECK (jsonb_typeof(accepted_event_ids) = 'array'),
    requested_fields JSONB
        CHECK (requested_fields IS NULL OR jsonb_typeof(requested_fields) = 'array'),
    custom_adapter_config JSONB
        CHECK (custom_adapter_config IS NULL OR jsonb_typeof(custom_adapter_config) = 'object'),
    timeout_ms INT NOT NULL DEFAULT 2500
        CHECK (timeout_ms BETWEEN 500 AND 10000),
    failure_policy TEXT NOT NULL DEFAULT 'strict'
        CHECK (failure_policy IN ('strict', 'fail_open_if_checked_in')),
    locked_until TIMESTAMPTZ,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

DROP TRIGGER IF EXISTS trg_event_ticketing_configs_updated_at ON public.event_ticketing_configs;
CREATE TRIGGER trg_event_ticketing_configs_updated_at
    BEFORE UPDATE ON public.event_ticketing_configs
    FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

-- ----------------------------------------------------------------------------
-- 2. event_participants: external ticket + holder snapshot
-- ----------------------------------------------------------------------------
ALTER TABLE public.event_participants
    ADD COLUMN IF NOT EXISTS external_ticket_code TEXT,
    ADD COLUMN IF NOT EXISTS holder_pairwise_id TEXT,
    ADD COLUMN IF NOT EXISTS holder_name TEXT,
    ADD COLUMN IF NOT EXISTS ticket_tier TEXT,
    ADD COLUMN IF NOT EXISTS last_verified_at TIMESTAMPTZ;

-- One external ticket admits one pass per event (no ticket sharing).
CREATE UNIQUE INDEX IF NOT EXISTS uq_event_participants_external_ticket
    ON public.event_participants (event_id, UPPER(external_ticket_code))
    WHERE external_ticket_code IS NOT NULL;

-- ----------------------------------------------------------------------------
-- 3. ticket_verification_logs
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.ticket_verification_logs (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    event_id UUID NOT NULL REFERENCES public.events (id) ON DELETE CASCADE,
    participant_id UUID REFERENCES public.event_participants (id) ON DELETE SET NULL,
    trigger_source TEXT NOT NULL
        CHECK (trigger_source IN ('pos_pass_scan', 'claim_receipt_qr', 'admin_test', 'event_check_in')),
    ticket_code_masked TEXT NOT NULL
        CHECK (char_length(ticket_code_masked) BETWEEN 1 AND 16),
    result_status TEXT NOT NULL
        CHECK (result_status IN (
            'VALID', 'UNPAID', 'INACTIVE', 'NOT_FOUND',
            'PASS_MISMATCH', 'TEMP_LOCKED', 'UPSTREAM_ERROR'
        )),
    -- TRUE when the scan / claim was let through (VALID, or fail-open).
    allowed BOOLEAN NOT NULL DEFAULT FALSE,
    http_status INT,
    upstream_request_id TEXT,
    rate_limit_remaining INT,
    daily_quota_remaining INT,
    latency_ms INT NOT NULL CHECK (latency_ms >= 0),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_ticket_verification_logs_event_created
    ON public.ticket_verification_logs (event_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_ticket_verification_logs_participant
    ON public.ticket_verification_logs (participant_id, created_at DESC)
    WHERE participant_id IS NOT NULL;

COMMIT;
