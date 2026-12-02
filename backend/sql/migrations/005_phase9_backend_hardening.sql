-- ============================================================================
-- RallyPOS Migration 005 - Phase 9 backend hardening
--
--   idempotency_keys                   NEW TABLE
--       One row per (user_id, idempotency_key) sent as the `Idempotency-Key`
--       header on POST /api/pos/checkout. Written in the SAME transaction as
--       the order, so a replay returns the stored response instead of creating
--       a second order or awarding a second stamp. Rows older than 24 hours are
--       purged opportunistically by the API.
--   uq_stamps_booth_per_participant    VERIFIED / CREATED
--       At most one booth stamp per (participant, booth). Participants are
--       event-scoped (uq_participant_event_user), so this is the
--       (event_id, visitor, booth) guarantee. The migration refuses to run if
--       duplicates already exist instead of deleting anything.
--   idx_transactions_event_created     NEW INDEX (event_id, created_at DESC, id DESC)
--   idx_transactions_created           NEW INDEX (created_at DESC, id DESC)
--       Keyset pagination for the organizer Master Dual-IDR Ledger.
--   idx_chat_event_created_at          NEW INDEX (event_id, created_at DESC)
--       Newest-first meetup feed per event.
--   user_types display names           'Buyer' -> 'Visitor', 'Merchant' -> 'Tenant'
--       Only rows still holding the original catalog label are renamed; the
--       role codes ('buyer', 'merchant') are unchanged.
--   Placeholder event copy             kyuufest description '123' -> real copy
--       Only touches an event named "kyuufest" whose description is exactly
--       the placeholder '123'.
--
-- Safe for an existing Phase 6 database (migration 004 applied):
--   * Runs in ONE transaction; any failed check rolls everything back.
--   * Idempotent: re-running it is a no-op (IF NOT EXISTS / guarded UPDATEs).
--   * Additive only: no rows are deleted, no columns dropped.
--   * Plain CREATE INDEX briefly blocks writes on the indexed tables; on a
--     large production database build those indexes CONCURRENTLY beforehand.
--   * The API keeps serving checkouts before this runs: without the table the
--     Idempotency-Key header is ignored (with a server warning) and replays
--     fall back to the existing client_tx_id de-duplication.
-- ============================================================================

BEGIN;

SET LOCAL lock_timeout = '10s';

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = 'public'
          AND table_name = 'event_chat_messages'
          AND column_name = 'closed_at'
    ) THEN
        RAISE EXCEPTION 'Apply migration 004 first (public.event_chat_messages.closed_at does not exist).';
    END IF;
END
$$;

-- ----------------------------------------------------------------------------
-- 1. Checkout idempotency keys
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.idempotency_keys (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID NOT NULL REFERENCES public.users (id) ON DELETE CASCADE,
    idempotency_key TEXT NOT NULL
        CHECK (char_length(idempotency_key) BETWEEN 1 AND 255),
    -- SHA-256 hex of the canonical request body.
    request_hash TEXT NOT NULL
        CHECK (char_length(request_hash) = 64),
    -- NULL only while the claiming transaction is still running (never visible
    -- to other transactions, because the row is written in that transaction).
    status_code INTEGER
        CHECK (status_code IS NULL OR status_code BETWEEN 100 AND 599),
    response_body JSONB,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT uq_idempotency_keys_user_key UNIQUE (user_id, idempotency_key)
);

COMMENT ON TABLE public.idempotency_keys IS
    'Idempotency-Key replay cache for POST /api/pos/checkout (24h TTL, purged by the API).';

-- Serves the 24h purge.
CREATE INDEX IF NOT EXISTS idx_idempotency_keys_created
    ON public.idempotency_keys (created_at);

-- ----------------------------------------------------------------------------
-- 2. One booth stamp per visitor per booth
-- ----------------------------------------------------------------------------
DO $$
DECLARE
    v_dupes BIGINT;
BEGIN
    SELECT COUNT(*) INTO v_dupes
    FROM (
        SELECT participant_id, tenant_event_id
        FROM public.stamps
        WHERE stamp_type = 'booth' AND tenant_event_id IS NOT NULL
        GROUP BY participant_id, tenant_event_id
        HAVING COUNT(*) > 1
    ) d;
    IF v_dupes > 0 THEN
        RAISE EXCEPTION
            'Found % visitor/booth pairs with duplicate booth stamps. Resolve them manually, then re-run migration 005.',
            v_dupes;
    END IF;
END
$$;

CREATE UNIQUE INDEX IF NOT EXISTS uq_stamps_booth_per_participant
    ON public.stamps (participant_id, tenant_event_id)
    WHERE stamp_type = 'booth' AND tenant_event_id IS NOT NULL;

-- ----------------------------------------------------------------------------
-- 3. Composite (event_id, created_at DESC) indexes
-- ----------------------------------------------------------------------------
CREATE INDEX IF NOT EXISTS idx_transactions_event_created
    ON public.transactions (event_id, created_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS idx_transactions_created
    ON public.transactions (created_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS idx_chat_event_created_at
    ON public.event_chat_messages (event_id, created_at DESC);

-- ----------------------------------------------------------------------------
-- 4. Visitor / Tenant role labels
-- ----------------------------------------------------------------------------
UPDATE public.user_types
SET display_name = 'Visitor',
    description = 'Event visitor: collects stamps and buys from booths.'
WHERE code = 'buyer' AND display_name = 'Buyer';

UPDATE public.user_types
SET display_name = 'Tenant',
    description = 'Tenant: runs a brand and its booth POS terminal.'
WHERE code = 'merchant' AND display_name = 'Merchant';

-- ----------------------------------------------------------------------------
-- 5. Placeholder event copy
-- ----------------------------------------------------------------------------
UPDATE public.events
SET description = 'Indie art & cosplay festival: original illustration, doujin and handmade merch booths, cosplay meetups and a booth stamp rally.'
WHERE LOWER(btrim(name)) = 'kyuufest' AND btrim(description) = '123';

-- ----------------------------------------------------------------------------
-- 6. Verification
-- ----------------------------------------------------------------------------
DO $$
DECLARE
    v_missing TEXT[];
BEGIN
    SELECT ARRAY_AGG(expected.index_name)
    INTO v_missing
    FROM (
        VALUES
            ('uq_idempotency_keys_user_key'),
            ('idx_idempotency_keys_created'),
            ('uq_stamps_booth_per_participant'),
            ('idx_transactions_event_created'),
            ('idx_transactions_created'),
            ('idx_chat_event_created_at')
    ) AS expected (index_name)
    WHERE to_regclass('public.' || expected.index_name) IS NULL;
    IF v_missing IS NOT NULL THEN
        RAISE EXCEPTION 'Verification failed: missing indexes: %', v_missing;
    END IF;

    RAISE NOTICE 'Migration 005 verified: idempotency_keys ready (% rows), stamp guard and ledger indexes present.',
        (SELECT COUNT(*) FROM public.idempotency_keys);
END
$$;

COMMIT;
