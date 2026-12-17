-- ============================================================================
-- RallyPOS Migration 012 - Phase 14: strictly unique display names
--
-- The display name lives in public.users.username. The table already has a
-- case-SENSITIVE UNIQUE constraint, so "RizkyPratama" and "rizkypratama" (or
-- "RizkyPratama ") could still coexist. This migration adds
--
--   idx_users_display_name_lower  UNIQUE (LOWER(TRIM(username)))
--
-- which the API relies on: POST /api/auth/register and PATCH /api/auth/me check
-- the same rule and answer 409 "Display name is already taken.", and
-- GET /api/auth/display-name-available reports it for the live sign-up check.
--
-- Safe for an existing database (migration 011 applied):
--   * Runs in ONE transaction; idempotent (IF NOT EXISTS). Re-running is a no-op.
--   * Existing collisions are resolved first, never by deleting a user: the
--     OLDEST account keeps the name, every later one gets a short, unique
--     suffix from its own id (e.g. "rizkypratama_3f9c1a"). A NOTICE reports
--     how many rows were renamed.
-- ============================================================================

BEGIN;

SET LOCAL lock_timeout = '10s';

DO $$
DECLARE
    renamed INTEGER := 0;
BEGIN
    IF EXISTS (
        SELECT 1 FROM pg_indexes
        WHERE schemaname = 'public' AND indexname = 'idx_users_display_name_lower'
    ) THEN
        RETURN;
    END IF;

    WITH ranked AS (
        SELECT id,
               ROW_NUMBER() OVER (
                   PARTITION BY LOWER(TRIM(username))
                   ORDER BY created_at, id
               ) AS rn
        FROM public.users
    )
    UPDATE public.users u
    SET username = LEFT(TRIM(u.username), 25) || '_' || LEFT(REPLACE(u.id::TEXT, '-', ''), 6),
        updated_at = NOW()
    FROM ranked r
    WHERE r.id = u.id AND r.rn > 1;
    GET DIAGNOSTICS renamed = ROW_COUNT;

    IF renamed > 0 THEN
        RAISE NOTICE 'Migration 012: renamed % account(s) whose display name collided case-insensitively.', renamed;
    END IF;
END
$$;

CREATE UNIQUE INDEX IF NOT EXISTS idx_users_display_name_lower
    ON public.users (LOWER(TRIM(username)));

COMMIT;
