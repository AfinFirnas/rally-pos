-- ============================================================================
-- RallyPOS Migration 020 - Phase 23: password reset with one-time codes
--
--   public.email_otp_codes
--       chk_email_otp_codes_purpose now also allows 'reset_password', next to
--       'verify_email'. Nothing else changes.
--
-- Safe for an existing database (migration 019 applied):
--   * Runs in ONE transaction; idempotent. Running it again changes nothing.
--   * No account, password, code, sale or total is changed.
--   * Works in either order with the API update. Until this has run, everything
--     works as before and "Forgot password?" answers 503.
--
-- Run:
--   psql -U postgres -d rallypos -v ON_ERROR_STOP=1 -f sql/migrations/020_phase23_password_reset_otp.sql
-- ============================================================================

BEGIN;

SET LOCAL lock_timeout = '10s';

DO $$
BEGIN
    IF to_regclass('public.email_otp_codes') IS NULL THEN
        RAISE EXCEPTION 'Apply 019_phase21_email_otp_verification.sql first';
    END IF;
END
$$;

-- ----------------------------------------------------------------------------
-- 1. email_otp_codes.purpose
-- ----------------------------------------------------------------------------
DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conrelid = 'public.email_otp_codes'::regclass
          AND conname = 'chk_email_otp_codes_purpose'
          AND pg_get_constraintdef(oid) LIKE '%''reset_password''%'
    ) THEN
        ALTER TABLE public.email_otp_codes DROP CONSTRAINT IF EXISTS chk_email_otp_codes_purpose;
        ALTER TABLE public.email_otp_codes
            ADD CONSTRAINT chk_email_otp_codes_purpose CHECK (purpose IN ('verify_email', 'reset_password'));
    END IF;
END
$$;

-- ----------------------------------------------------------------------------
-- 2. Verify
-- ----------------------------------------------------------------------------
DO $$
DECLARE
    definition TEXT;
BEGIN
    SELECT pg_get_constraintdef(oid) INTO definition
    FROM pg_constraint
    WHERE conrelid = 'public.email_otp_codes'::regclass AND conname = 'chk_email_otp_codes_purpose';

    IF definition IS NULL OR definition NOT LIKE '%''verify_email''%' OR definition NOT LIKE '%''reset_password''%' THEN
        RAISE EXCEPTION 'Verification failed: email_otp_codes.purpose must allow verify_email and reset_password';
    END IF;

    RAISE NOTICE 'Migration 020 verified: codes can be sent for verify_email and reset_password.';
END
$$;

COMMIT;
