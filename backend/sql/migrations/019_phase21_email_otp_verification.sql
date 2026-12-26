-- ============================================================================
-- RallyPOS Migration 019 - Phase 21: email verification with one-time codes
--
--   public.users
--       email_verified_at   when the owner entered a code sent to the address.
--                           NULL = not verified: the account cannot sign in.
--       Every account that exists when this first runs counts as verified, so
--       nobody is locked out. Accounts created later start with NULL.
--
--   public.email_otp_codes
--       One row per code sent. Only a keyed hash of the code is stored
--       (HMAC-SHA256 with a server secret), never the code itself.
--
-- Safe for an existing database (migration 018 applied):
--   * Runs in ONE transaction; idempotent. Running it again changes nothing:
--     an account that is waiting for its code stays unverified.
--   * No sale, stamp, pass or total is changed. The new column gets its first
--     value without rewriting the table or touching users.updated_at.
--   * Works in either order with the API update. Until this has run, everybody
--     signs in as before and new sign-ups answer 503.
--
-- Run:
--   psql -U postgres -d rallypos -v ON_ERROR_STOP=1 -f sql/migrations/019_phase21_email_otp_verification.sql
-- ============================================================================

BEGIN;

SET LOCAL lock_timeout = '10s';

DO $$
BEGIN
    IF to_regclass('public.event_user_standings') IS NULL OR EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'event_user_standings' AND column_name = 'total_points'
    ) THEN
        RAISE EXCEPTION 'Apply 018_phase20_all_rupiah_leaderboards.sql first';
    END IF;
END
$$;

-- ----------------------------------------------------------------------------
-- 1. users.email_verified_at
-- ----------------------------------------------------------------------------
DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'users' AND column_name = 'email_verified_at'
    ) THEN
        -- The default fills the rows that exist now, then goes away again.
        ALTER TABLE public.users ADD COLUMN email_verified_at TIMESTAMPTZ NULL DEFAULT NOW();
        ALTER TABLE public.users ALTER COLUMN email_verified_at DROP DEFAULT;
    END IF;
END
$$;

-- ----------------------------------------------------------------------------
-- 2. email_otp_codes
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.email_otp_codes (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID NOT NULL REFERENCES public.users (id) ON DELETE CASCADE,
    email TEXT NOT NULL
        CONSTRAINT chk_email_otp_codes_email CHECK (email = LOWER(BTRIM(email))),
    purpose TEXT NOT NULL
        CONSTRAINT chk_email_otp_codes_purpose CHECK (purpose IN ('verify_email')),
    code_hash TEXT NOT NULL,
    attempts INT NOT NULL DEFAULT 0
        CONSTRAINT chk_email_otp_codes_attempts CHECK (attempts >= 0),
    max_attempts INT NOT NULL DEFAULT 5
        CONSTRAINT chk_email_otp_codes_max_attempts CHECK (max_attempts > 0),
    expires_at TIMESTAMPTZ NOT NULL,
    consumed_at TIMESTAMPTZ NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_email_otp_codes_email_purpose_created
    ON public.email_otp_codes (email, purpose, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_email_otp_codes_user_consumed
    ON public.email_otp_codes (user_id, consumed_at);

-- ----------------------------------------------------------------------------
-- 3. Verify
-- ----------------------------------------------------------------------------
DO $$
BEGIN
    IF EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'users' AND column_name = 'email_verified_at'
          AND (is_nullable <> 'YES' OR column_default IS NOT NULL)
    ) THEN
        RAISE EXCEPTION 'Verification failed: users.email_verified_at must be nullable without a default';
    END IF;
    IF to_regclass('public.idx_email_otp_codes_email_purpose_created') IS NULL
        OR to_regclass('public.idx_email_otp_codes_user_consumed') IS NULL THEN
        RAISE EXCEPTION 'Verification failed: email_otp_codes is incomplete';
    END IF;

    RAISE NOTICE 'Migration 019 verified: % verified accounts, % waiting for a code.',
        (SELECT COUNT(*) FROM public.users WHERE email_verified_at IS NOT NULL),
        (SELECT COUNT(*) FROM public.users WHERE email_verified_at IS NULL);
END
$$;

COMMIT;
