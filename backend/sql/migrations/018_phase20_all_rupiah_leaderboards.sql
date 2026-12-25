-- ============================================================================
-- RallyPOS Migration 018 - Phase 20: event leaderboards in pure Rupiah
--
--   public.event_user_standings
--       total_points               dropped: visitors are ranked by the Rupiah
--                                  they spent, no longer by points
--       idx_event_standings_rank   now in the new board order:
--           total_spend_idr DESC, unique_stamps DESC, first_tx_at, user_id
--       Section 2 fills the table again from the completed sales.
--
--   public.events.stamp_bonus_points, spend_point_step,
--   public.events.max_pointable_spend_per_booth,
--   public.event_participants.streak_expires_at
--       Deprecated. The app no longer reads or writes them. The columns and
--       their values stay, so no existing row changes.
--
-- Safe for an existing database (migration 017 applied):
--   * Runs in ONE transaction; idempotent. Running it again rebuilds the
--     event standings from the sales.
--   * No sale, stamp, pass or total is changed. Booth stamps still need the
--     event's min_stamp_spend_idr; they only break ties on the leaderboard.
--   * Update the API first. Until this has run, selling works as before and
--     the event leaderboard answers 503; fanmeet pages are not affected.
--   * Migration 017 cannot run again after this one: it stops at the dropped
--     column and changes nothing.
--
-- Run:
--   psql -U postgres -d rallypos -v ON_ERROR_STOP=1 -f sql/migrations/018_phase20_all_rupiah_leaderboards.sql
-- ============================================================================

BEGIN;

SET LOCAL lock_timeout = '10s';

DO $$
BEGIN
    IF to_regclass('public.event_user_standings') IS NULL THEN
        RAISE EXCEPTION 'Apply 017_phase19_ticketless_and_fanmeet.sql first';
    END IF;
END
$$;

-- No sale may land between reading the ledger (section 2) and COMMIT. Same
-- order as the API's requests (event, sale, standings): no deadlocks.
LOCK TABLE public.events IN SHARE UPDATE EXCLUSIVE MODE;
LOCK TABLE public.transactions, public.stamps IN SHARE ROW EXCLUSIVE MODE;
LOCK TABLE public.event_user_standings IN ACCESS EXCLUSIVE MODE;

-- ----------------------------------------------------------------------------
-- 1. Rank by Rupiah
-- ----------------------------------------------------------------------------
DROP INDEX IF EXISTS public.idx_event_standings_rank;
ALTER TABLE public.event_user_standings DROP COLUMN IF EXISTS total_points;

-- ----------------------------------------------------------------------------
-- 2. Fill the standings from the completed sales
-- ----------------------------------------------------------------------------
DELETE FROM public.event_user_standings;

INSERT INTO public.event_user_standings (
    event_id, user_id, total_spend_idr, unique_stamps, first_tx_at, last_tx_at
)
SELECT
    ep.event_id,
    ep.user_id,
    SUM(tx.actual_amount_idr)::BIGINT,
    (SELECT COUNT(*) FROM public.stamps st WHERE st.participant_id = ep.id)::INTEGER,
    MIN(tx.created_at),
    MAX(tx.created_at)
FROM public.transactions tx
JOIN public.event_participants ep ON ep.id = tx.participant_id
WHERE tx.status = 'completed'
GROUP BY ep.id;

-- The board is read in index order: no sort, however many visitors there are.
CREATE INDEX idx_event_standings_rank
    ON public.event_user_standings (
        event_id, total_spend_idr DESC, unique_stamps DESC, first_tx_at ASC, user_id ASC
    )
    INCLUDE (last_tx_at)
    WHERE total_spend_idr > 0;

-- ----------------------------------------------------------------------------
-- 3. Mark the points settings as deprecated
-- ----------------------------------------------------------------------------
COMMENT ON COLUMN public.events.stamp_bonus_points IS
    'Deprecated since migration 018: leaderboards rank by Rupiah. Not read or written.';
COMMENT ON COLUMN public.events.spend_point_step IS
    'Deprecated since migration 018: leaderboards rank by Rupiah. Not read or written.';
COMMENT ON COLUMN public.events.max_pointable_spend_per_booth IS
    'Deprecated since migration 018: leaderboards rank by Rupiah. Not read or written.';
COMMENT ON COLUMN public.event_participants.streak_expires_at IS
    'Deprecated since migration 018: the 60-minute streak is gone. Not read or written.';

-- ----------------------------------------------------------------------------
-- 4. Verify
-- ----------------------------------------------------------------------------
DO $$
DECLARE
    ledger_total NUMERIC;
    standings_total NUMERIC;
BEGIN
    IF EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'event_user_standings' AND column_name = 'total_points'
    ) THEN
        RAISE EXCEPTION 'Verification failed: event_user_standings still has total_points';
    END IF;

    SELECT COALESCE(SUM(actual_amount_idr), 0) INTO ledger_total
    FROM public.transactions WHERE status = 'completed' AND participant_id IS NOT NULL;
    SELECT COALESCE(SUM(total_spend_idr), 0) INTO standings_total FROM public.event_user_standings;
    IF standings_total <> ledger_total THEN
        RAISE EXCEPTION 'Verification failed: ledger %, event standings %', ledger_total, standings_total;
    END IF;

    RAISE NOTICE 'Migration 018 verified: % event standings, Rp % in total.',
        (SELECT COUNT(*) FROM public.event_user_standings), standings_total;
END
$$;

COMMIT;
