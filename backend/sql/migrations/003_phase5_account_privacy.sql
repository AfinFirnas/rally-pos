-- ============================================================================
-- RallyPOS Migration 003 - Phase 5 account & privacy settings
--
--   users.anonymous_leaderboard BOOLEAN NOT NULL DEFAULT FALSE
--       TRUE  -> public leaderboards / TV displays show "Anonymous"
--       FALSE -> the user's handle (users.username) is shown (default)
--
-- Safe for an existing Phase 2 database (migration 002 applied):
--   * Runs in ONE transaction; any failed check rolls everything back.
--   * Idempotent: re-running it is a no-op (ADD COLUMN IF NOT EXISTS).
--   * Additive only: no data is rewritten or dropped. Every existing user gets
--     FALSE, so nobody's leaderboard visibility changes until they opt in.
--   * The API keeps working before this runs (the column is read with a
--     FALSE fallback), so it can be applied with the server running.
-- ============================================================================

BEGIN;

SET LOCAL lock_timeout = '10s';

DO $$
BEGIN
    IF to_regclass('public.user_role_assignments') IS NULL THEN
        RAISE EXCEPTION 'Apply migration 002 first (public.user_role_assignments does not exist).';
    END IF;
END
$$;

ALTER TABLE public.users
    ADD COLUMN IF NOT EXISTS anonymous_leaderboard BOOLEAN NOT NULL DEFAULT FALSE;

COMMENT ON COLUMN public.users.anonymous_leaderboard IS
    'When TRUE, public leaderboards and TV displays show "Anonymous" instead of username.';

DO $$
DECLARE
    v_nulls BIGINT;
BEGIN
    SELECT COUNT(*) INTO v_nulls FROM public.users WHERE anonymous_leaderboard IS NULL;
    IF v_nulls > 0 THEN
        RAISE EXCEPTION 'Verification failed: % users have a NULL anonymous_leaderboard', v_nulls;
    END IF;
    RAISE NOTICE 'Migration 003 verified: users.anonymous_leaderboard present (% users opted in).',
        (SELECT COUNT(*) FROM public.users WHERE anonymous_leaderboard);
END
$$;

COMMIT;
