-- ============================================================================
-- RallyPOS Migration 017 - Phase 19: ticketless events and fanmeet boards
--
--   public.events.check_in_mode               TEXT NOT NULL DEFAULT 'open'
--       'open'             any signed-in visitor joins with their first
--                          purchase or claimed receipt, no ticket needed
--       'ticket_required'  only visitors who checked in with a ticket
--       Existing events become 'open', except events that verify tickets with
--       a ticketing provider: those stay 'ticket_required'. Organizers can
--       change it at any time.
--
--   public.users.user_qr_code                 TEXT NOT NULL UNIQUE
--       The visitor's permanent User QR (RP- and 12 random hex digits). It is
--       shown to its owner only and works at every booth of every event.
--
--   public.tenants
--       supporter_board_visibility   now also allows 'top20'
--       fanmeet_goal_target_idr      BIGINT NULL   optional milestone goal ...
--       fanmeet_goal_label           TEXT NULL     ... and what it unlocks
--       supporter_tiers              JSONB NULL    [{"name", "min_spend_idr"}];
--                                                  NULL = the app's defaults
--
--   public.booth_supporter_standings   Rupiah per supporter and board
--   public.event_user_standings        points per visitor and event
--       Rollups of the completed sales. The API rewrites the rows of the one
--       visitor a sale, claim, revoke or void touches, in that same
--       transaction, so leaderboards never add up the whole ledger again.
--       Section 6 fills them from the existing sales.
--
-- Safe for an existing database (migration 016 applied):
--   * Runs in ONE transaction; idempotent. Running it again rebuilds the
--     rollups from the sales and leaves every setting as it is.
--   * No sale, stamp, pass or total is changed.
--   * Adding users.user_qr_code rewrites the users table (short lock).
--   * Requests wait while it runs (seconds), so no sale is missed.
--   * Update the API first, then run this file. Until it has run the new API
--     keeps selling: leaderboards and fanmeet boards answer 503 with a pointer
--     to it, and events stay ticket-only. A sale made by an OLDER API after it
--     ran is missing from the rollups: run this file again to add it.
-- ============================================================================

BEGIN;

SET LOCAL lock_timeout = '10s';

-- No sale may land between reading the ledger (section 6) and COMMIT. Same
-- order as the API's requests (sign-in, event, brand, sale): no deadlocks.
LOCK TABLE public.users, public.events, public.tenants IN ACCESS EXCLUSIVE MODE;
LOCK TABLE public.transactions, public.stamps IN SHARE ROW EXCLUSIVE MODE;

-- ----------------------------------------------------------------------------
-- 1. Event check-in mode
-- ----------------------------------------------------------------------------
DO $$
BEGIN
    -- Only when the column is new: a second run must not undo an organizer's choice.
    IF NOT EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'events' AND column_name = 'check_in_mode'
    ) THEN
        ALTER TABLE public.events
            ADD COLUMN check_in_mode TEXT NOT NULL DEFAULT 'open'
                CONSTRAINT chk_events_check_in_mode CHECK (check_in_mode IN ('open', 'ticket_required'));
        UPDATE public.events e
        SET check_in_mode = 'ticket_required'
        FROM public.event_ticketing_configs c
        WHERE c.event_id = e.id AND c.enabled;
    END IF;
END
$$;

-- ----------------------------------------------------------------------------
-- 2. Permanent User QR (the default is evaluated once per existing user)
-- ----------------------------------------------------------------------------
ALTER TABLE public.users
    ADD COLUMN IF NOT EXISTS user_qr_code TEXT NOT NULL
        DEFAULT ('RP-' || upper(substr(replace(gen_random_uuid()::TEXT, '-', ''), 1, 12)))
        CONSTRAINT chk_users_user_qr_code CHECK (user_qr_code ~ '^RP-[0-9A-F]{12}$');

CREATE UNIQUE INDEX IF NOT EXISTS idx_users_user_qr_code
    ON public.users (user_qr_code);

-- ----------------------------------------------------------------------------
-- 3. Fanmeet settings (brand level, like the board visibility)
-- ----------------------------------------------------------------------------
ALTER TABLE public.tenants
    DROP CONSTRAINT IF EXISTS chk_tenants_supporter_board_visibility;
ALTER TABLE public.tenants
    ADD CONSTRAINT chk_tenants_supporter_board_visibility
    CHECK (supporter_board_visibility IN ('private', 'top3', 'top10', 'top20'));

ALTER TABLE public.tenants
    ADD COLUMN IF NOT EXISTS fanmeet_goal_target_idr BIGINT,
    ADD COLUMN IF NOT EXISTS fanmeet_goal_label TEXT,
    ADD COLUMN IF NOT EXISTS supporter_tiers JSONB;

ALTER TABLE public.tenants
    DROP CONSTRAINT IF EXISTS chk_tenants_fanmeet_goal,
    DROP CONSTRAINT IF EXISTS chk_tenants_supporter_tiers;
ALTER TABLE public.tenants
    ADD CONSTRAINT chk_tenants_fanmeet_goal CHECK (
        (fanmeet_goal_target_idr IS NULL AND fanmeet_goal_label IS NULL)
        OR (
            fanmeet_goal_target_idr IS NOT NULL
            AND fanmeet_goal_target_idr BETWEEN 1 AND 99999999999
            AND fanmeet_goal_label IS NOT NULL
            AND char_length(btrim(fanmeet_goal_label)) BETWEEN 1 AND 60
        )
    ),
    ADD CONSTRAINT chk_tenants_supporter_tiers CHECK (
        supporter_tiers IS NULL
        OR CASE WHEN jsonb_typeof(supporter_tiers) = 'array'
                THEN jsonb_array_length(supporter_tiers) BETWEEN 1 AND 5
                ELSE FALSE END
    );

-- ----------------------------------------------------------------------------
-- 4. Booth supporter standings
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.booth_supporter_standings (
    -- 'event' = this brand's booth at one event, 'all_time' = all its booths.
    scope_type TEXT NOT NULL
        CONSTRAINT chk_booth_supporter_standings_scope CHECK (scope_type IN ('event', 'all_time')),
    brand_id UUID NOT NULL REFERENCES public.tenants (id) ON DELETE CASCADE,
    -- The event, or the all-zero id for 'all_time' (a key column cannot be NULL).
    event_id_key UUID NOT NULL,
    user_id UUID NOT NULL REFERENCES public.users (id) ON DELETE CASCADE,
    total_spend_idr BIGINT NOT NULL
        CONSTRAINT chk_booth_supporter_standings_spend CHECK (total_spend_idr >= 0),
    transaction_count INTEGER NOT NULL
        CONSTRAINT chk_booth_supporter_standings_transactions CHECK (transaction_count >= 0),
    items_count INTEGER NOT NULL
        CONSTRAINT chk_booth_supporter_standings_items CHECK (items_count >= 0),
    first_tx_at TIMESTAMPTZ NOT NULL,
    last_tx_at TIMESTAMPTZ NOT NULL,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (scope_type, brand_id, event_id_key, user_id),
    CONSTRAINT chk_booth_supporter_standings_event_key CHECK (
        (scope_type = 'all_time') = (event_id_key = '00000000-0000-0000-0000-000000000000'::UUID)
    )
);

-- Top N, rank and "who is just ahead" all read this index in board order.
CREATE INDEX IF NOT EXISTS idx_booth_standings_rank
    ON public.booth_supporter_standings (
        scope_type, brand_id, event_id_key,
        total_spend_idr DESC, first_tx_at ASC, user_id ASC
    )
    INCLUDE (transaction_count, items_count, last_tx_at)
    WHERE total_spend_idr > 0;
CREATE INDEX IF NOT EXISTS idx_booth_supporter_standings_user
    ON public.booth_supporter_standings (user_id);

-- ----------------------------------------------------------------------------
-- 5. Event standings
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.event_user_standings (
    event_id UUID NOT NULL REFERENCES public.events (id) ON DELETE CASCADE,
    user_id UUID NOT NULL REFERENCES public.users (id) ON DELETE CASCADE,
    -- Points by the event's scoring rules (backend/app/sales/scoring.py).
    total_points BIGINT NOT NULL
        CONSTRAINT chk_event_user_standings_points CHECK (total_points >= 0),
    -- Check-in stamp included, as on the visitor's stamp passport.
    unique_stamps INTEGER NOT NULL
        CONSTRAINT chk_event_user_standings_stamps CHECK (unique_stamps >= 0),
    total_spend_idr BIGINT NOT NULL
        CONSTRAINT chk_event_user_standings_spend CHECK (total_spend_idr >= 0),
    first_tx_at TIMESTAMPTZ NOT NULL,
    last_tx_at TIMESTAMPTZ NOT NULL,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (event_id, user_id)
);

CREATE INDEX IF NOT EXISTS idx_event_standings_rank
    ON public.event_user_standings (
        event_id, total_points DESC, unique_stamps DESC, first_tx_at ASC, user_id ASC
    )
    INCLUDE (total_spend_idr, last_tx_at)
    WHERE total_points > 0;
CREATE INDEX IF NOT EXISTS idx_event_user_standings_user
    ON public.event_user_standings (user_id);

-- ----------------------------------------------------------------------------
-- 6. Fill both from the completed sales
-- ----------------------------------------------------------------------------
DELETE FROM public.booth_supporter_standings;
DELETE FROM public.event_user_standings;

WITH sales AS (
    SELECT
        te.tenant_id,
        tx.event_id,
        ep.user_id,
        tx.actual_amount_idr,
        tx.created_at,
        COALESCE((
            SELECT SUM(ti.quantity) FROM public.transaction_items ti WHERE ti.transaction_id = tx.id
        ), 0) AS quantity
    FROM public.transactions tx
    JOIN public.event_participants ep ON ep.id = tx.participant_id
    JOIN public.tenant_events te ON te.id = tx.tenant_event_id
    WHERE tx.status = 'completed'
)
INSERT INTO public.booth_supporter_standings (
    scope_type, brand_id, event_id_key, user_id,
    total_spend_idr, transaction_count, items_count, first_tx_at, last_tx_at
)
SELECT
    CASE WHEN GROUPING(event_id) = 1 THEN 'all_time' ELSE 'event' END,
    tenant_id,
    COALESCE(event_id, '00000000-0000-0000-0000-000000000000'::UUID),
    user_id,
    SUM(actual_amount_idr)::BIGINT,
    COUNT(*)::INTEGER,
    SUM(quantity)::INTEGER,
    MIN(created_at),
    MAX(created_at)
FROM sales
GROUP BY GROUPING SETS ((tenant_id, user_id, event_id), (tenant_id, user_id));

-- The same points as backend/app/sales/scoring.py, once, for the sales that
-- already exist. From now on the API computes them.
WITH visits AS (
    SELECT
        tx.event_id,
        tx.participant_id,
        tx.actual_amount_idr AS amount,
        tx.multiplier_applied,
        tx.hidden_bounty_bonus_idr,
        tx.created_at,
        e.stamp_bonus_points,
        e.spend_point_step,
        e.max_pointable_spend_per_booth AS cap,
        tx.actual_amount_idr >= e.min_stamp_spend_idr AS qualifies,
        SUM(tx.actual_amount_idr) OVER visit::BIGINT AS spent_after,
        COUNT(*) FILTER (WHERE tx.actual_amount_idr >= e.min_stamp_spend_idr) OVER visit AS qualifying_so_far
    FROM public.transactions tx
    JOIN public.events e ON e.id = tx.event_id
    WHERE tx.status = 'completed' AND tx.participant_id IS NOT NULL
    WINDOW visit AS (
        PARTITION BY tx.participant_id, tx.tenant_event_id
        ORDER BY tx.created_at, tx.id
        ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW
    )
),
scored AS (
    SELECT
        event_id,
        participant_id,
        amount,
        created_at,
        -- LEAST ignores NULL, so no cap means no limit.
        (
            (
                LEAST(spent_after, cap) / spend_point_step
                - LEAST(spent_after - amount, cap) / spend_point_step
                + CASE WHEN qualifies AND qualifying_so_far = 1 THEN stamp_bonus_points ELSE 0 END
            ) * (multiplier_applied * 100)::BIGINT + 50
        ) / 100
        + hidden_bounty_bonus_idr / spend_point_step AS points
    FROM visits
)
INSERT INTO public.event_user_standings (
    event_id, user_id, total_points, unique_stamps, total_spend_idr, first_tx_at, last_tx_at
)
SELECT
    ep.event_id,
    ep.user_id,
    SUM(s.points)::BIGINT,
    (SELECT COUNT(*) FROM public.stamps st WHERE st.participant_id = ep.id)::INTEGER,
    SUM(s.amount)::BIGINT,
    MIN(s.created_at),
    MAX(s.created_at)
FROM scored s
JOIN public.event_participants ep ON ep.id = s.participant_id
GROUP BY ep.id;

-- ----------------------------------------------------------------------------
-- 7. Verify
-- ----------------------------------------------------------------------------
DO $$
DECLARE
    found_columns INTEGER;
    ledger_total NUMERIC;
    event_board_total NUMERIC;
    all_time_total NUMERIC;
    event_total NUMERIC;
BEGIN
    SELECT COUNT(*) INTO found_columns
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND (
          (table_name = 'events' AND column_name = 'check_in_mode')
          OR (table_name = 'users' AND column_name = 'user_qr_code')
          OR (table_name = 'tenants' AND column_name IN
              ('fanmeet_goal_target_idr', 'fanmeet_goal_label', 'supporter_tiers'))
      );
    IF found_columns <> 5 THEN
        RAISE EXCEPTION 'Verification failed: % of 5 new columns present', found_columns;
    END IF;

    SELECT COALESCE(SUM(actual_amount_idr), 0) INTO ledger_total
    FROM public.transactions WHERE status = 'completed' AND participant_id IS NOT NULL;
    SELECT COALESCE(SUM(total_spend_idr) FILTER (WHERE scope_type = 'event'), 0),
           COALESCE(SUM(total_spend_idr) FILTER (WHERE scope_type = 'all_time'), 0)
    INTO event_board_total, all_time_total
    FROM public.booth_supporter_standings;
    SELECT COALESCE(SUM(total_spend_idr), 0) INTO event_total FROM public.event_user_standings;
    IF event_board_total <> ledger_total OR all_time_total <> ledger_total OR event_total <> ledger_total THEN
        RAISE EXCEPTION 'Verification failed: ledger %, event boards %, all-time boards %, events %',
            ledger_total, event_board_total, all_time_total, event_total;
    END IF;

    RAISE NOTICE 'Migration 017 verified: % open and % ticket-only events, % supporter standings, % event standings.',
        (SELECT COUNT(*) FROM public.events WHERE check_in_mode = 'open'),
        (SELECT COUNT(*) FROM public.events WHERE check_in_mode = 'ticket_required'),
        (SELECT COUNT(*) FROM public.booth_supporter_standings),
        (SELECT COUNT(*) FROM public.event_user_standings);
END
$$;

COMMIT;
