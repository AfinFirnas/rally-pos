-- ============================================================================
-- RallyPOS Migration 010 - Session revocation (security hardening)
--
--   revoked_tokens                     NEW TABLE
--       One row per signed-out session token (its JWT `jti`), kept until the
--       token's own expiry. POST /api/auth/logout writes it; every
--       authenticated request checks it. Replaces the per-process in-memory
--       deny-list, which forgot every logout on restart and was not shared
--       between workers. Expired rows are purged by the API on logout.
--   users.tokens_valid_after           NEW COLUMN (TIMESTAMPTZ, nullable)
--       Tokens issued before this instant are rejected. Set by
--       POST /api/auth/change-password, so a password change signs out every
--       other session of that account.
--
-- Safe for an existing Phase 12 database (migration 009 applied):
--   * Runs in ONE transaction; idempotent (IF NOT EXISTS); additive only.
--   * The API keeps serving before this runs: logouts then fall back to the
--     old in-memory deny-list and a password change does not end other
--     sessions (the server logs a warning).
-- ============================================================================

BEGIN;

SET LOCAL lock_timeout = '10s';

CREATE TABLE IF NOT EXISTS public.revoked_tokens (
    jti TEXT PRIMARY KEY
        CHECK (char_length(jti) BETWEEN 1 AND 128),
    user_id UUID REFERENCES public.users (id) ON DELETE CASCADE,
    expires_at TIMESTAMPTZ NOT NULL,
    revoked_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_revoked_tokens_expires_at
    ON public.revoked_tokens (expires_at);

ALTER TABLE public.users
    ADD COLUMN IF NOT EXISTS tokens_valid_after TIMESTAMPTZ;

DO $$
BEGIN
    IF to_regclass('public.idx_revoked_tokens_expires_at') IS NULL THEN
        RAISE EXCEPTION 'Verification failed: idx_revoked_tokens_expires_at missing';
    END IF;
    IF NOT EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'users' AND column_name = 'tokens_valid_after'
    ) THEN
        RAISE EXCEPTION 'Verification failed: users.tokens_valid_after missing';
    END IF;
    RAISE NOTICE 'Migration 010 verified: revoked_tokens ready (% rows), users.tokens_valid_after present.',
        (SELECT COUNT(*) FROM public.revoked_tokens);
END
$$;

COMMIT;
