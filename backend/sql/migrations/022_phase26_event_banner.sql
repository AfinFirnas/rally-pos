-- ============================================================================
-- RallyPOS Migration 022 - Phase 26: event banners
--
--   public.events.banner_storage_key  TEXT         (new, NULL = no banner)
--   public.events.banner_size_bytes   BIGINT       (new)
--   public.events.banner_updated_at   TIMESTAMPTZ  (new)
--       The poster an organizer uploaded for an event: which file in the photo
--       storage it is, its size (it counts toward MAX_STORAGE_BYTES) and when
--       it was uploaded. All three are set, or none.
--
-- Safe for an existing database (migration 021 applied):
--   * Runs in ONE transaction; idempotent. Running it again changes nothing
--     and keeps every banner.
--   * No event changes: all of them start without a banner and show the drawn
--     artwork, as before.
--   * Works in either order with the API update. Until this has run, everything
--     works as before and uploading a banner answers 503.
--
-- Run:
--   psql -U postgres -d rallypos -v ON_ERROR_STOP=1 -f sql/migrations/022_phase26_event_banner.sql
-- ============================================================================

BEGIN;

SET LOCAL lock_timeout = '10s';

DO $$
BEGIN
    IF to_regclass('public.cashier_mode_locks') IS NULL THEN
        RAISE EXCEPTION 'Apply 021_phase25_cashier_mode.sql first';
    END IF;
END
$$;

-- ----------------------------------------------------------------------------
-- 1. events
-- ----------------------------------------------------------------------------
ALTER TABLE public.events
    ADD COLUMN IF NOT EXISTS banner_storage_key TEXT,
    ADD COLUMN IF NOT EXISTS banner_size_bytes BIGINT,
    ADD COLUMN IF NOT EXISTS banner_updated_at TIMESTAMPTZ;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conrelid = 'public.events'::regclass AND conname = 'chk_events_banner'
    ) THEN
        ALTER TABLE public.events ADD CONSTRAINT chk_events_banner CHECK (
            num_nonnulls(banner_storage_key, banner_size_bytes, banner_updated_at) IN (0, 3)
            AND (banner_size_bytes IS NULL OR banner_size_bytes > 0)
        );
    END IF;
END
$$;

-- ----------------------------------------------------------------------------
-- 2. Verify
-- ----------------------------------------------------------------------------
DO $$
DECLARE
    found_columns INTEGER;
BEGIN
    SELECT COUNT(*) INTO found_columns
    FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'events'
      AND column_name IN ('banner_storage_key', 'banner_size_bytes', 'banner_updated_at');
    IF found_columns <> 3 THEN
        RAISE EXCEPTION 'Verification failed: events has % of 3 banner columns', found_columns;
    END IF;
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conrelid = 'public.events'::regclass AND conname = 'chk_events_banner'
    ) THEN
        RAISE EXCEPTION 'Verification failed: events must not store half a banner';
    END IF;

    RAISE NOTICE 'Migration 022 verified: events can have a banner.';
END
$$;

COMMIT;
