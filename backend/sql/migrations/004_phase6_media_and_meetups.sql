-- ============================================================================
-- RallyPOS Migration 004 - Phase 6 media & live meetups
--
--   users.avatar_url                   TEXT NULL
--       Optional 1:1 profile photo (256x256 compressed data URL or image path,
--       same storage pattern as the booth stamp artwork).
--   tenant_items.image_url             TEXT NULL
--       Optional 1:1 thumbnail shown on Quick-Tap POS catalog tiles.
--   event_chat_messages.expires_at     TIMESTAMPTZ NULL
--       Live meetup timer: created_at + the poster's chosen duration.
--   event_chat_messages.closed_at      TIMESTAMPTZ NULL
--       Set when the poster (or an organizer) closes the meetup early.
--
--   A meetup is ACTIVE while
--       closed_at IS NULL AND (expires_at IS NULL OR expires_at > NOW())
--   Existing rows and official announcements keep both timers NULL, so they
--   stay active exactly as before.
--
-- Safe for an existing Phase 5 database (migration 003 applied):
--   * Runs in ONE transaction; any failed check rolls everything back.
--   * Idempotent: re-running it is a no-op (IF NOT EXISTS / constraint guards).
--   * Additive only: no data is rewritten or dropped.
--   * The API keeps working before this runs (avatar / item image / timers
--     are read with NULL fallbacks; writes that need a new column answer 503
--     with a pointer to this file), so it can be applied with the server up.
-- ============================================================================

BEGIN;

SET LOCAL lock_timeout = '10s';

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = 'public'
          AND table_name = 'users'
          AND column_name = 'anonymous_leaderboard'
    ) THEN
        RAISE EXCEPTION 'Apply migration 003 first (public.users.anonymous_leaderboard does not exist).';
    END IF;
END
$$;

-- ----------------------------------------------------------------------------
-- 1. Profile avatar
-- ----------------------------------------------------------------------------
ALTER TABLE public.users
    ADD COLUMN IF NOT EXISTS avatar_url TEXT NULL;

COMMENT ON COLUMN public.users.avatar_url IS
    'Optional 1:1 profile photo (256x256 compressed data URL or image path). NULL = letter initial.';

-- ----------------------------------------------------------------------------
-- 2. Catalog item thumbnail
-- ----------------------------------------------------------------------------
ALTER TABLE public.tenant_items
    ADD COLUMN IF NOT EXISTS image_url TEXT NULL;

COMMENT ON COLUMN public.tenant_items.image_url IS
    'Optional 1:1 thumbnail for the Quick-Tap POS tile. NULL = text-only tile.';

-- ----------------------------------------------------------------------------
-- 3. Live meetup timers
-- ----------------------------------------------------------------------------
ALTER TABLE public.event_chat_messages
    ADD COLUMN IF NOT EXISTS expires_at TIMESTAMPTZ NULL,
    ADD COLUMN IF NOT EXISTS closed_at TIMESTAMPTZ NULL;

COMMENT ON COLUMN public.event_chat_messages.expires_at IS
    'Meetup end time (created_at + chosen duration). NULL = no timer (announcements, pre-Phase-6 posts).';
COMMENT ON COLUMN public.event_chat_messages.closed_at IS
    'Set when the poster or an organizer closes the meetup early. NULL = still open.';

-- Official announcements never carry a timer and cannot be closed.
DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conname = 'chk_chat_timers_only_for_meetups'
          AND conrelid = 'public.event_chat_messages'::regclass
    ) THEN
        ALTER TABLE public.event_chat_messages
            ADD CONSTRAINT chk_chat_timers_only_for_meetups
            CHECK (
                message_type = 'looking_for'
                OR (expires_at IS NULL AND closed_at IS NULL)
            );
    END IF;
END
$$;

-- Serves the active feed: open posts of one event, newest first.
CREATE INDEX IF NOT EXISTS idx_chat_event_open
    ON public.event_chat_messages (event_id, created_at DESC)
    WHERE closed_at IS NULL;

-- ----------------------------------------------------------------------------
-- 4. Verification
-- ----------------------------------------------------------------------------
DO $$
DECLARE
    v_missing TEXT[];
    v_bad_announcements BIGINT;
BEGIN
    SELECT ARRAY_AGG(expected.table_name || '.' || expected.column_name)
    INTO v_missing
    FROM (
        VALUES
            ('users', 'avatar_url'),
            ('tenant_items', 'image_url'),
            ('event_chat_messages', 'expires_at'),
            ('event_chat_messages', 'closed_at')
    ) AS expected (table_name, column_name)
    WHERE NOT EXISTS (
        SELECT 1 FROM information_schema.columns c
        WHERE c.table_schema = 'public'
          AND c.table_name = expected.table_name
          AND c.column_name = expected.column_name
          AND c.is_nullable = 'YES'
    );
    IF v_missing IS NOT NULL THEN
        RAISE EXCEPTION 'Verification failed: missing or NOT NULL columns: %', v_missing;
    END IF;

    SELECT COUNT(*) INTO v_bad_announcements
    FROM public.event_chat_messages
    WHERE message_type = 'admin_announcement'
      AND (expires_at IS NOT NULL OR closed_at IS NOT NULL);
    IF v_bad_announcements > 0 THEN
        RAISE EXCEPTION 'Verification failed: % announcements carry a meetup timer', v_bad_announcements;
    END IF;

    RAISE NOTICE 'Migration 004 verified: % avatars, % item images, % timed meetups.',
        (SELECT COUNT(*) FROM public.users WHERE avatar_url IS NOT NULL),
        (SELECT COUNT(*) FROM public.tenant_items WHERE image_url IS NOT NULL),
        (SELECT COUNT(*) FROM public.event_chat_messages WHERE expires_at IS NOT NULL);
END
$$;

COMMIT;
