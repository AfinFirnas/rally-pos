-- ============================================================================
-- RallyPOS Migration 014 - Phase 17a: balanced event scoring and booth
-- supporter boards
--
--   public.events
--       stamp_bonus_points            INTEGER NOT NULL DEFAULT 100
--           Points for the first qualifying purchase at each booth.
--       spend_point_step              INTEGER NOT NULL DEFAULT 2000
--           Rupiah per +1 spend point.
--       max_pointable_spend_per_booth INTEGER NULL DEFAULT 100000
--           Rupiah per visitor and booth that can earn spend points.
--           NULL = no cap.
--
--   public.tenants.supporter_board_visibility  TEXT NOT NULL DEFAULT 'private'
--       Who sees a brand's Top Supporters at its booths:
--       'private' (seller only), 'top3' or 'top10' (checked-in visitors).
--
--   public.booth_supporter_perks
--       Thank-you perks (signed cheki, shoutout, ...) a seller handed to a
--       supporter. event_id set = the "This Event" board, NULL = "All-Time".
--
-- Leaderboard points are computed from the sales when they are read, never
-- stored, so nothing needs a backfill: every event gets the defaults above and
-- existing sales, stamps and Dual-IDR totals are untouched.
--
-- Safe for an existing database (migration 013 applied):
--   * Runs in ONE transaction; idempotent (re-running it is a no-op).
--   * Constant defaults: no table rewrite.
--   * The API keeps serving before it runs: scoring uses the defaults, boards
--     stay private, and saving any of these settings answers 503 with a
--     pointer to this file.
-- ============================================================================

BEGIN;

SET LOCAL lock_timeout = '10s';

-- ----------------------------------------------------------------------------
-- 1. Event scoring rules
-- ----------------------------------------------------------------------------
ALTER TABLE public.events
    ADD COLUMN IF NOT EXISTS stamp_bonus_points INTEGER NOT NULL DEFAULT 100,
    ADD COLUMN IF NOT EXISTS spend_point_step INTEGER NOT NULL DEFAULT 2000,
    ADD COLUMN IF NOT EXISTS max_pointable_spend_per_booth INTEGER DEFAULT 100000;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conname = 'chk_events_scoring_rules'
          AND conrelid = 'public.events'::regclass
    ) THEN
        ALTER TABLE public.events
            ADD CONSTRAINT chk_events_scoring_rules CHECK (
                stamp_bonus_points >= 0
                AND spend_point_step > 0
                AND (max_pointable_spend_per_booth IS NULL OR max_pointable_spend_per_booth >= 0)
            );
    END IF;
END
$$;

-- ----------------------------------------------------------------------------
-- 2. Supporter board visibility (brand level: applies at every event)
-- ----------------------------------------------------------------------------
ALTER TABLE public.tenants
    ADD COLUMN IF NOT EXISTS supporter_board_visibility TEXT NOT NULL DEFAULT 'private';

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conname = 'chk_tenants_supporter_board_visibility'
          AND conrelid = 'public.tenants'::regclass
    ) THEN
        ALTER TABLE public.tenants
            ADD CONSTRAINT chk_tenants_supporter_board_visibility
            CHECK (supporter_board_visibility IN ('private', 'top3', 'top10'));
    END IF;
END
$$;

-- ----------------------------------------------------------------------------
-- 3. Supporter perks
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.booth_supporter_perks (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id UUID NOT NULL REFERENCES public.tenants (id) ON DELETE CASCADE,
    -- NULL = the brand's All-Time board. A brand has one booth per event, so
    -- (tenant_id, event_id) names the booth.
    event_id UUID REFERENCES public.events (id) ON DELETE CASCADE,
    buyer_user_id UUID NOT NULL REFERENCES public.users (id) ON DELETE CASCADE,
    perk_claimed BOOLEAN NOT NULL DEFAULT FALSE,
    perk_note TEXT
        CONSTRAINT chk_booth_supporter_perks_note
        CHECK (perk_note IS NULL OR char_length(btrim(perk_note)) BETWEEN 1 AND 140),
    claimed_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT chk_booth_supporter_perks_claimed_at
        CHECK (perk_claimed = (claimed_at IS NOT NULL)),
    -- One row per board and supporter; NULL event_id counts as one board.
    CONSTRAINT uq_booth_supporter_perks_scope_buyer
        UNIQUE NULLS NOT DISTINCT (tenant_id, event_id, buyer_user_id)
);

CREATE INDEX IF NOT EXISTS idx_booth_supporter_perks_event
    ON public.booth_supporter_perks (event_id);
CREATE INDEX IF NOT EXISTS idx_booth_supporter_perks_buyer
    ON public.booth_supporter_perks (buyer_user_id);

DROP TRIGGER IF EXISTS trg_booth_supporter_perks_updated_at ON public.booth_supporter_perks;
CREATE TRIGGER trg_booth_supporter_perks_updated_at
    BEFORE UPDATE ON public.booth_supporter_perks
    FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

-- ----------------------------------------------------------------------------
-- 4. Verify
-- ----------------------------------------------------------------------------
DO $$
DECLARE
    found_columns INTEGER;
BEGIN
    SELECT COUNT(*) INTO found_columns
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND (
          (table_name = 'events' AND column_name IN
              ('stamp_bonus_points', 'spend_point_step', 'max_pointable_spend_per_booth'))
          OR (table_name = 'tenants' AND column_name = 'supporter_board_visibility')
      );
    IF found_columns <> 4 THEN
        RAISE EXCEPTION 'Verification failed: % of 4 new columns present', found_columns;
    END IF;
    IF to_regclass('public.booth_supporter_perks') IS NULL THEN
        RAISE EXCEPTION 'Verification failed: booth_supporter_perks missing';
    END IF;
    RAISE NOTICE 'Migration 014 verified: scoring rules on % events, supporter boards on % brands.',
        (SELECT COUNT(*) FROM public.events),
        (SELECT COUNT(*) FROM public.tenants);
END
$$;

COMMIT;
