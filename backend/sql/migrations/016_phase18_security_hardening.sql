-- ============================================================================
-- RallyPOS Migration 016 - Phase 18: security hardening
--
--   public.rate_limits             NEW TABLE
--       One counter per limited action and caller (failed sign-ins, Void PIN
--       attempts, ticket code guesses, ...). Shared by every API worker and
--       kept over a restart, unlike the old in-memory counters. `bucket` is a
--       keyed hash: no email, IP address or user id is stored.
--   public.deleted_photo_files     NEW TABLE
--       Photo files deleted while their upload link could still work
--       (STORAGE_BACKEND=r2). They keep counting toward the quota until
--       `purge_after`, when the API removes them once more and forgets them.
--
-- Safe for an existing database (migration 015 applied):
--   * Runs in ONE transaction; idempotent (re-running it is a no-op); additive
--     only: no existing table, column or row is touched.
--   * The API keeps serving before it runs: limits are then counted by each
--     process on its own (the server logs a warning).
-- ============================================================================

BEGIN;

SET LOCAL lock_timeout = '10s';

CREATE TABLE IF NOT EXISTS public.rate_limits (
    bucket TEXT PRIMARY KEY
        CONSTRAINT chk_rate_limits_bucket CHECK (char_length(bucket) BETWEEN 1 AND 120),
    hits INTEGER NOT NULL
        CONSTRAINT chk_rate_limits_hits CHECK (hits >= 0),
    expires_at TIMESTAMPTZ NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_rate_limits_expires_at
    ON public.rate_limits (expires_at);

CREATE TABLE IF NOT EXISTS public.deleted_photo_files (
    object_key TEXT PRIMARY KEY,
    tenant_id UUID REFERENCES public.tenants (id) ON DELETE SET NULL,
    size_bytes BIGINT NOT NULL
        CONSTRAINT chk_deleted_photo_files_size CHECK (size_bytes > 0),
    purge_after TIMESTAMPTZ NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_deleted_photo_files_purge_after
    ON public.deleted_photo_files (purge_after);

DO $$
BEGIN
    IF to_regclass('public.idx_rate_limits_expires_at') IS NULL
       OR to_regclass('public.idx_deleted_photo_files_purge_after') IS NULL THEN
        RAISE EXCEPTION 'Verification failed: migration 016 tables or indexes are missing';
    END IF;
    RAISE NOTICE 'Migration 016 verified: rate_limits and deleted_photo_files are ready.';
END
$$;

COMMIT;
