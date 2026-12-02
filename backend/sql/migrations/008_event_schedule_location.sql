-- ============================================================================
-- Migration 008: Event schedule & venue metadata
--
-- Apply AFTER 007 on an existing database (fresh installs get the same shape
-- from sql/schema.sql). Idempotent and additive.
--
--   psql -U postgres -d rallypos -v ON_ERROR_STOP=1 -f sql\migrations\008_event_schedule_location.sql
--
-- 1. events.start_date / end_date   DATE, nullable. end_date is only set for
--                                   multi-day conventions ("14–15 Nov 2026").
--    events.event_time              free text, e.g. "10:00 – 18:00 WIB"
--    events.venue_location          free text, e.g. "ICE BSD City, Hall 5–7"
--    (The legacy events.event_date TIMESTAMPTZ is left untouched.)
-- 2. Sample values for the seeded / demo events, written ONLY where the
--    column is still NULL, so organizer-entered values are never overwritten.
-- ============================================================================

BEGIN;

ALTER TABLE public.events
    ADD COLUMN IF NOT EXISTS start_date DATE,
    ADD COLUMN IF NOT EXISTS end_date DATE,
    ADD COLUMN IF NOT EXISTS event_time TEXT,
    ADD COLUMN IF NOT EXISTS venue_location TEXT;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conname = 'chk_events_date_range' AND conrelid = 'public.events'::regclass
    ) THEN
        ALTER TABLE public.events
            ADD CONSTRAINT chk_events_date_range
            CHECK (end_date IS NULL OR (start_date IS NOT NULL AND end_date >= start_date));
    END IF;
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conname = 'chk_events_event_time' AND conrelid = 'public.events'::regclass
    ) THEN
        ALTER TABLE public.events
            ADD CONSTRAINT chk_events_event_time
            CHECK (event_time IS NULL OR char_length(btrim(event_time)) BETWEEN 1 AND 60);
    END IF;
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conname = 'chk_events_venue_location' AND conrelid = 'public.events'::regclass
    ) THEN
        ALTER TABLE public.events
            ADD CONSTRAINT chk_events_venue_location
            CHECK (venue_location IS NULL OR char_length(btrim(venue_location)) BETWEEN 1 AND 160);
    END IF;
END
$$;

-- ----------------------------------------------------------------------------
-- 2. Sample metadata (same values as sql/seed.sql and the Demo Mode seed)
-- ----------------------------------------------------------------------------
-- Dates are written together so the range constraint always holds.
UPDATE public.events
SET start_date = DATE '2024-11-16', end_date = DATE '2024-11-17'
WHERE id = '10000000-0000-4000-8000-000000000001' AND start_date IS NULL AND end_date IS NULL;
UPDATE public.events SET event_time = '10:00 – 20:00 WIB'
WHERE id = '10000000-0000-4000-8000-000000000001' AND event_time IS NULL;
UPDATE public.events SET venue_location = 'JIExpo Kemayoran, Hall C, Jakarta'
WHERE id = '10000000-0000-4000-8000-000000000001' AND venue_location IS NULL;

UPDATE public.events
SET start_date = DATE '2026-12-05', end_date = DATE '2026-12-06'
WHERE id = '10000000-0000-4000-8000-000000000002' AND start_date IS NULL AND end_date IS NULL;
UPDATE public.events SET event_time = '10:00 – 18:00 WIB'
WHERE id = '10000000-0000-4000-8000-000000000002' AND event_time IS NULL;
UPDATE public.events SET venue_location = 'ICE BSD City, Hall 5–7, Tangerang'
WHERE id = '10000000-0000-4000-8000-000000000002' AND venue_location IS NULL;

-- kyuufest is created by organizers on local demo databases (not in seed.sql).
UPDATE public.events
SET start_date = DATE '2026-12-12', end_date = DATE '2026-12-13'
WHERE LOWER(btrim(name)) = 'kyuufest' AND start_date IS NULL AND end_date IS NULL;
UPDATE public.events SET event_time = '11:00 – 21:00 WIB'
WHERE LOWER(btrim(name)) = 'kyuufest' AND event_time IS NULL;
UPDATE public.events SET venue_location = 'Smesco Convention Hall, Jakarta'
WHERE LOWER(btrim(name)) = 'kyuufest' AND venue_location IS NULL;

COMMIT;
