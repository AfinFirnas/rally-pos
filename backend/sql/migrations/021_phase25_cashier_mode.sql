-- ============================================================================
-- RallyPOS Migration 021 - Phase 25: PIN-locked Cashier Mode
--
--   public.cashier_mode_locks (new)
--       One row per device that a seller locked to Cashier Mode. The device's
--       session names its row and only works while the row exists; the correct
--       PIN or the account password deletes it. Only a keyed hash of the PIN
--       is stored, never the PIN.
--
-- Safe for an existing database (migration 020 applied):
--   * Runs in ONE transaction; idempotent. Running it again changes nothing
--     and leaves locked devices locked.
--   * No account, password, booth, sale or total is changed.
--   * Works in either order with the API update. Until this has run, everything
--     works as before and "Lock Cashier Mode" answers 503.
--
-- Run:
--   psql -U postgres -d rallypos -v ON_ERROR_STOP=1 -f sql/migrations/021_phase25_cashier_mode.sql
-- ============================================================================

BEGIN;

SET LOCAL lock_timeout = '10s';

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conrelid = to_regclass('public.email_otp_codes')
          AND conname = 'chk_email_otp_codes_purpose'
          AND pg_get_constraintdef(oid) LIKE '%''reset_password''%'
    ) THEN
        RAISE EXCEPTION 'Apply 020_phase23_password_reset_otp.sql first';
    END IF;
END
$$;

-- ----------------------------------------------------------------------------
-- 1. cashier_mode_locks
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.cashier_mode_locks (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID NOT NULL REFERENCES public.users (id) ON DELETE CASCADE,
    event_id UUID NOT NULL,
    brand_id UUID NOT NULL,
    -- HMAC-SHA256 with a server key, over this row's id and the PIN.
    pin_hash TEXT NOT NULL,
    failed_attempts INTEGER NOT NULL DEFAULT 0
        CONSTRAINT chk_cashier_mode_locks_attempts CHECK (failed_attempts >= 0),
    -- No PIN is checked before this time (set by the 5th wrong PIN in a row).
    locked_until TIMESTAMPTZ,
    -- When the device's session ends by itself.
    expires_at TIMESTAMPTZ NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    -- A lock belongs to a booth: without the booth the device is signed out.
    CONSTRAINT fk_cashier_mode_locks_booth FOREIGN KEY (event_id, brand_id)
        REFERENCES public.tenant_events (event_id, tenant_id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_cashier_mode_locks_user
    ON public.cashier_mode_locks (user_id);
CREATE INDEX IF NOT EXISTS idx_cashier_mode_locks_booth
    ON public.cashier_mode_locks (event_id, brand_id);
CREATE INDEX IF NOT EXISTS idx_cashier_mode_locks_expires_at
    ON public.cashier_mode_locks (expires_at);

-- ----------------------------------------------------------------------------
-- 2. Verify
-- ----------------------------------------------------------------------------
DO $$
DECLARE
    found_columns INTEGER;
BEGIN
    SELECT COUNT(*) INTO found_columns
    FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'cashier_mode_locks'
      AND column_name IN (
          'id', 'user_id', 'event_id', 'brand_id', 'pin_hash', 'failed_attempts',
          'locked_until', 'expires_at', 'created_at'
      );
    IF found_columns <> 9 THEN
        RAISE EXCEPTION 'Verification failed: cashier_mode_locks has % of 9 columns', found_columns;
    END IF;
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conrelid = 'public.cashier_mode_locks'::regclass AND conname = 'fk_cashier_mode_locks_booth'
    ) THEN
        RAISE EXCEPTION 'Verification failed: cashier_mode_locks must belong to a booth';
    END IF;

    RAISE NOTICE 'Migration 021 verified: booths can be locked to Cashier Mode.';
END
$$;

COMMIT;
