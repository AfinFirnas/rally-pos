-- ============================================================================
-- RallyPOS Migration 001 - Phase 1 modular data model
--
--   tenants (per-event booths)  ->  tenants (global brands) + tenant_events (booths)
--   tenant_items.tenant_id      ->  global tenants.id (reusable brand menu)
--   transactions/stamps         ->  tenant_event_id (booth) instead of tenant_id
--   transactions.item_summary   ->  transaction_items (immutable receipt lines)
--   users.merchant_brand_name / merchant_bio -> moved into tenants, then dropped
--
-- Safe for an existing pre-Phase-1 database:
--   * Runs in ONE transaction. Any failed check raises an exception and rolls
--     everything back, leaving the database exactly as it was.
--   * Every legacy booth row keeps its id as tenant_events.id, so existing
--     transactions.tenant_id / stamps.tenant_id values map 1:1 without rewrites.
--   * Refuses to run twice (aborts if public.tenant_events already exists).
--   * Verifies row counts and money totals before dropping legacy columns.
--
-- Take a backup first (pg_dump) - this migration drops legacy columns/tables.
-- Requires PostgreSQL 13+ (gen_random_uuid() is built in; pgcrypto also works).
-- ============================================================================

BEGIN;

-- Fail fast instead of waiting on locks held by a running API server.
SET LOCAL lock_timeout = '10s';

-- ----------------------------------------------------------------------------
-- 0. PRE-FLIGHT CHECKS
-- ----------------------------------------------------------------------------
DO $$
BEGIN
    IF to_regclass('public.tenant_events') IS NOT NULL THEN
        RAISE EXCEPTION 'Migration 001 has already been applied (public.tenant_events exists). Nothing to do.';
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'tenants' AND column_name = 'event_id'
    ) THEN
        RAISE EXCEPTION 'public.tenants does not look like the pre-Phase-1 per-event booth table (no event_id column).';
    END IF;
END
$$;

-- Booth numbers must be unique per event case-insensitively after migration.
DO $$
DECLARE
    dupes TEXT;
BEGIN
    SELECT string_agg(format('event %s: %s', event_id, numbers), '; ')
    INTO dupes
    FROM (
        SELECT event_id, string_agg(booth_number, ', ' ORDER BY booth_number) AS numbers
        FROM public.tenants
        GROUP BY event_id, LOWER(booth_number)
        HAVING COUNT(*) > 1
    ) d;

    IF dupes IS NOT NULL THEN
        RAISE EXCEPTION 'Booth numbers that differ only by letter case must be renamed before migrating: %', dupes;
    END IF;
END
$$;

-- Snapshot legacy totals for the post-migration verification step.
CREATE TEMP TABLE _m001_expected ON COMMIT DROP AS
SELECT
    (SELECT COUNT(*) FROM public.tenants)                                           AS booth_rows,
    (SELECT COALESCE(SUM(event_sales_idr), 0) FROM public.tenants)                  AS booth_sales_idr,
    (SELECT COUNT(*) FROM public.tenant_items)                                      AS item_rows,
    (SELECT COUNT(*) FROM public.transactions)                                      AS tx_rows,
    (SELECT COUNT(*) FROM public.stamps)                                            AS stamp_rows,
    (SELECT COUNT(*) FROM public.stamps WHERE stamp_type = 'booth')                 AS booth_stamp_rows;

-- ----------------------------------------------------------------------------
-- 1. PARK THE LEGACY BOOTH TABLE
-- Foreign keys from tenant_items / stamps / transactions follow the rename.
-- ----------------------------------------------------------------------------
ALTER TABLE public.tenants RENAME TO tenants_legacy;
DROP TRIGGER IF EXISTS trg_tenants_updated_at ON public.tenants_legacy;

-- Free index-backed constraint names (e.g. tenants_pkey) for the new table.
DO $$
DECLARE
    c RECORD;
BEGIN
    FOR c IN
        SELECT conname FROM pg_constraint
        WHERE conrelid = 'public.tenants_legacy'::regclass
          AND contype IN ('p', 'u')
          AND conname LIKE 'tenants%'
    LOOP
        EXECUTE format(
            'ALTER TABLE public.tenants_legacy RENAME CONSTRAINT %I TO %I',
            c.conname, 'legacy_' || c.conname
        );
    END LOOP;
END
$$;

-- ----------------------------------------------------------------------------
-- 2. GLOBAL BRANDS (public.tenants)
-- ----------------------------------------------------------------------------
CREATE TABLE public.tenants (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    owner_user_id UUID NOT NULL REFERENCES public.users (id) ON DELETE CASCADE,
    brand_name TEXT NOT NULL
        CHECK (char_length(btrim(brand_name)) > 0),
    description TEXT NOT NULL DEFAULT '',
    default_stamp_image_url TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- One brand per (owner, case-insensitive name). Legacy booths of the same owner
-- with the same name collapse into a single brand; the most recently updated
-- booth supplies the brand's description and default stamp artwork.
CREATE TEMP TABLE _m001_brand_map ON COMMIT DROP AS
WITH keyed AS (
    SELECT
        l.*,
        LOWER(btrim(l.booth_name)) AS brand_key,
        MIN(l.created_at) OVER (PARTITION BY l.user_id, LOWER(btrim(l.booth_name))) AS brand_created_at,
        MAX(l.updated_at) OVER (PARTITION BY l.user_id, LOWER(btrim(l.booth_name))) AS brand_updated_at,
        ROW_NUMBER() OVER (
            PARTITION BY l.user_id, LOWER(btrim(l.booth_name))
            ORDER BY l.updated_at DESC, l.created_at DESC, l.id
        ) AS rn
    FROM public.tenants_legacy l
),
brands AS (
    SELECT
        gen_random_uuid() AS tenant_id,
        user_id AS owner_user_id,
        brand_key,
        btrim(booth_name) AS brand_name,
        description,
        NULLIF(btrim(stamp_image_url), '') AS default_stamp_image_url,
        brand_created_at,
        brand_updated_at
    FROM keyed
    WHERE rn = 1
)
SELECT
    k.id AS legacy_booth_id,
    b.tenant_id,
    b.owner_user_id,
    b.brand_name,
    b.description,
    b.default_stamp_image_url,
    b.brand_created_at,
    b.brand_updated_at
FROM keyed k
JOIN brands b
  ON b.owner_user_id = k.user_id
 AND b.brand_key = k.brand_key;

INSERT INTO public.tenants (
    id, owner_user_id, brand_name, description, default_stamp_image_url, created_at, updated_at
)
SELECT DISTINCT
    tenant_id, owner_user_id, brand_name, description, default_stamp_image_url,
    brand_created_at, brand_updated_at
FROM _m001_brand_map;

-- Merchants who only ever had a profile brand (users.merchant_brand_name) but
-- no booth row get a brand of their own so the value is not lost.
INSERT INTO public.tenants (owner_user_id, brand_name, description, created_at, updated_at)
SELECT u.id, btrim(u.merchant_brand_name), COALESCE(btrim(u.merchant_bio), ''), u.created_at, u.updated_at
FROM public.users u
WHERE NULLIF(btrim(u.merchant_brand_name), '') IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM public.tenants t WHERE t.owner_user_id = u.id);

-- Keep the profile bio when the matching brand has no description yet.
UPDATE public.tenants t
SET description = btrim(u.merchant_bio)
FROM public.users u
WHERE t.owner_user_id = u.id
  AND t.description = ''
  AND NULLIF(btrim(u.merchant_bio), '') IS NOT NULL
  AND (
      NULLIF(btrim(u.merchant_brand_name), '') IS NULL
      OR LOWER(btrim(u.merchant_brand_name)) = LOWER(btrim(t.brand_name))
  );

CREATE UNIQUE INDEX uq_tenants_owner_brand_ci
    ON public.tenants (owner_user_id, LOWER(btrim(brand_name)));

-- ----------------------------------------------------------------------------
-- 3. EVENT BOOTHS (public.tenant_events) - legacy booth ids are reused
-- ----------------------------------------------------------------------------
CREATE TABLE public.tenant_events (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id UUID NOT NULL REFERENCES public.tenants (id) ON DELETE CASCADE,
    event_id UUID NOT NULL REFERENCES public.events (id) ON DELETE CASCADE,
    booth_number TEXT NOT NULL
        CHECK (char_length(btrim(booth_number)) > 0),
    stamp_image_url TEXT,
    event_sales_idr BIGINT NOT NULL DEFAULT 0
        CHECK (event_sales_idr >= 0),
    unique_stamps_count INTEGER NOT NULL DEFAULT 0
        CHECK (unique_stamps_count >= 0),
    is_cold_bounty BOOLEAN NOT NULL DEFAULT FALSE,
    cold_bounty_expires_at TIMESTAMPTZ,
    cold_bounty_multiplier NUMERIC(4, 2)
        CHECK (cold_bounty_multiplier IS NULL OR cold_bounty_multiplier >= 1.00),
    is_hidden_bounty BOOLEAN NOT NULL DEFAULT FALSE,
    hidden_bounty_bonus_idr BIGINT NOT NULL DEFAULT 0
        CHECK (hidden_bounty_bonus_idr >= 0),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT uq_tenant_events_event_tenant UNIQUE (event_id, tenant_id)
);

INSERT INTO public.tenant_events (
    id, tenant_id, event_id, booth_number, stamp_image_url,
    event_sales_idr, unique_stamps_count,
    is_cold_bounty, cold_bounty_expires_at, cold_bounty_multiplier,
    is_hidden_bounty, hidden_bounty_bonus_idr,
    created_at, updated_at
)
SELECT
    l.id,
    m.tenant_id,
    l.event_id,
    btrim(l.booth_number),
    -- Only keep a per-event override when it differs from the brand default.
    CASE
        WHEN NULLIF(btrim(l.stamp_image_url), '') IS DISTINCT FROM m.default_stamp_image_url
            THEN NULLIF(btrim(l.stamp_image_url), '')
    END,
    l.event_sales_idr,
    l.unique_stamps_count,
    l.is_cold_bounty,
    l.cold_bounty_expires_at,
    l.cold_bounty_multiplier,
    l.is_hidden_bounty,
    l.hidden_bounty_bonus_idr,
    l.created_at,
    l.updated_at
FROM public.tenants_legacy l
JOIN _m001_brand_map m ON m.legacy_booth_id = l.id;

CREATE UNIQUE INDEX uq_tenant_events_event_booth_ci
    ON public.tenant_events (event_id, LOWER(booth_number));
CREATE INDEX idx_tenant_events_event ON public.tenant_events (event_id);
CREATE INDEX idx_tenant_events_tenant ON public.tenant_events (tenant_id);

-- ----------------------------------------------------------------------------
-- 4. DETACH EVERY FOREIGN KEY THAT STILL POINTS AT THE LEGACY TABLE
-- ----------------------------------------------------------------------------
DO $$
DECLARE
    fk RECORD;
BEGIN
    FOR fk IN
        SELECT conrelid::regclass AS tbl, conname
        FROM pg_constraint
        WHERE contype = 'f' AND confrelid = 'public.tenants_legacy'::regclass
    LOOP
        EXECUTE format('ALTER TABLE %s DROP CONSTRAINT %I', fk.tbl, fk.conname);
    END LOOP;
END
$$;

-- ----------------------------------------------------------------------------
-- 5. MENUS BECOME GLOBAL PER BRAND (tenant_items.tenant_id -> tenants.id)
-- ----------------------------------------------------------------------------
UPDATE public.tenant_items ti
SET tenant_id = m.tenant_id
FROM _m001_brand_map m
WHERE ti.tenant_id = m.legacy_booth_id;

ALTER TABLE public.tenant_items
    ADD CONSTRAINT tenant_items_tenant_id_fkey
    FOREIGN KEY (tenant_id) REFERENCES public.tenants (id) ON DELETE CASCADE;

-- ----------------------------------------------------------------------------
-- 6. STAMPS: tenant_id -> tenant_event_id (same uuid values)
-- ----------------------------------------------------------------------------
ALTER TABLE public.stamps DROP CONSTRAINT IF EXISTS chk_stamp_type_tenant;
DROP INDEX IF EXISTS public.uq_stamps_booth_per_participant;
ALTER TABLE public.stamps RENAME COLUMN tenant_id TO tenant_event_id;

ALTER TABLE public.stamps
    ADD CONSTRAINT stamps_tenant_event_id_fkey
    FOREIGN KEY (tenant_event_id) REFERENCES public.tenant_events (id) ON DELETE CASCADE,
    ADD CONSTRAINT chk_stamp_type_tenant_event
    CHECK (
        (stamp_type = 'checkin' AND tenant_event_id IS NULL)
        OR (stamp_type = 'booth' AND tenant_event_id IS NOT NULL)
    );

CREATE UNIQUE INDEX uq_stamps_booth_per_participant
    ON public.stamps (participant_id, tenant_event_id)
    WHERE stamp_type = 'booth' AND tenant_event_id IS NOT NULL;

-- ----------------------------------------------------------------------------
-- 7. TRANSACTIONS: tenant_id -> tenant_event_id (same uuid values)
-- ----------------------------------------------------------------------------
DROP INDEX IF EXISTS public.idx_transactions_cooldown;
DROP INDEX IF EXISTS public.idx_transactions_tenant_analytics;
ALTER TABLE public.transactions RENAME COLUMN tenant_id TO tenant_event_id;
ALTER TABLE public.transactions ALTER COLUMN tenant_event_id SET NOT NULL;

ALTER TABLE public.transactions
    ADD CONSTRAINT transactions_tenant_event_id_fkey
    FOREIGN KEY (tenant_event_id) REFERENCES public.tenant_events (id) ON DELETE CASCADE;

CREATE INDEX idx_transactions_cooldown
    ON public.transactions (event_id, participant_id, tenant_event_id, created_at DESC)
    WHERE status = 'completed';
CREATE INDEX idx_transactions_tenant_event_status
    ON public.transactions (tenant_event_id, status, created_at DESC);

-- ----------------------------------------------------------------------------
-- 8. TRANSACTION ITEMS (backfilled from transactions.item_summary JSON)
-- ----------------------------------------------------------------------------
CREATE TABLE public.transaction_items (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    transaction_id UUID NOT NULL REFERENCES public.transactions (id) ON DELETE CASCADE,
    tenant_item_id UUID REFERENCES public.tenant_items (id) ON DELETE SET NULL,
    item_name_snapshot TEXT NOT NULL,
    unit_price_idr BIGINT NOT NULL
        CHECK (unit_price_idr >= 0),
    quantity INTEGER NOT NULL
        CHECK (quantity > 0),
    subtotal_idr BIGINT NOT NULL
        CHECK (subtotal_idr >= 0),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT chk_transaction_items_subtotal
        CHECK (subtotal_idr = unit_price_idr * quantity)
);

CREATE INDEX idx_transaction_items_transaction
    ON public.transaction_items (transaction_id);

-- Parse every JSON line defensively: malformed numbers fall back instead of
-- aborting, and unknown/foreign item ids are dropped (snapshot is kept).
CREATE TEMP TABLE _m001_lines ON COMMIT DROP AS
SELECT
    t.id AS transaction_id,
    t.created_at,
    te.tenant_id AS brand_id,
    e.ord,
    NULLIF(btrim(COALESCE(e.elem ->> 'item_name', '')), '') AS item_name,
    CASE WHEN (e.elem ->> 'unit_price_idr') ~ '^\s*[0-9]+(\.[0-9]+)?\s*$'
         THEN ROUND((e.elem ->> 'unit_price_idr')::NUMERIC)::BIGINT END AS unit_price_idr,
    CASE WHEN (e.elem ->> 'quantity') ~ '^\s*[0-9]+(\.[0-9]+)?\s*$'
         THEN ROUND((e.elem ->> 'quantity')::NUMERIC)::INTEGER END AS quantity,
    CASE WHEN (e.elem ->> 'item_id') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
         THEN (e.elem ->> 'item_id')::UUID END AS legacy_item_id
FROM public.transactions t
JOIN public.tenant_events te ON te.id = t.tenant_event_id
CROSS JOIN LATERAL jsonb_array_elements(
    CASE WHEN jsonb_typeof(t.item_summary) = 'array' THEN t.item_summary ELSE '[]'::JSONB END
) WITH ORDINALITY AS e(elem, ord)
WHERE jsonb_typeof(e.elem) = 'object';

INSERT INTO public.transaction_items (
    transaction_id, tenant_item_id, item_name_snapshot,
    unit_price_idr, quantity, subtotal_idr, created_at
)
SELECT
    l.transaction_id,
    COALESCE(
        -- 1) the exact menu item recorded at checkout, if it belongs to the brand
        (SELECT ti.id FROM public.tenant_items ti
          WHERE ti.id = l.legacy_item_id AND ti.tenant_id = l.brand_id),
        -- 2) otherwise an unambiguous name match within the brand menu
        (SELECT (array_agg(ti.id))[1] FROM public.tenant_items ti
          WHERE ti.tenant_id = l.brand_id
            AND l.item_name IS NOT NULL
            AND LOWER(btrim(ti.item_name)) = LOWER(l.item_name)
         HAVING COUNT(*) = 1)
    ),
    COALESCE(l.item_name, 'Item'),
    GREATEST(COALESCE(l.unit_price_idr, 0), 0),
    GREATEST(COALESCE(l.quantity, 1), 1),
    GREATEST(COALESCE(l.unit_price_idr, 0), 0) * GREATEST(COALESCE(l.quantity, 1), 1),
    -- keep JSON order stable for receipts (created_at, id)
    l.created_at + (l.ord - 1) * INTERVAL '1 microsecond'
FROM _m001_lines l
ORDER BY l.transaction_id, l.ord;

-- Sales recorded without any line items (custom keypad amounts) get a single
-- ad-hoc line so every receipt is itemized.
INSERT INTO public.transaction_items (
    transaction_id, tenant_item_id, item_name_snapshot,
    unit_price_idr, quantity, subtotal_idr, created_at
)
SELECT t.id, NULL, 'Custom Amount', t.actual_amount_idr, 1, t.actual_amount_idr, t.created_at
FROM public.transactions t
WHERE NOT EXISTS (SELECT 1 FROM public.transaction_items x WHERE x.transaction_id = t.id);

-- ----------------------------------------------------------------------------
-- 9. VERIFY, THEN DROP LEGACY COLUMNS / TABLES
-- ----------------------------------------------------------------------------
DO $$
DECLARE
    exp RECORD;
    v_brand_owner_mismatch BIGINT;
    v_orphan_items BIGINT;
    v_tx_without_items BIGINT;
BEGIN
    SELECT * INTO exp FROM _m001_expected;

    IF (SELECT COUNT(*) FROM public.tenant_events) <> exp.booth_rows THEN
        RAISE EXCEPTION 'Verification failed: % legacy booths but % tenant_events',
            exp.booth_rows, (SELECT COUNT(*) FROM public.tenant_events);
    END IF;

    IF (SELECT COALESCE(SUM(event_sales_idr), 0) FROM public.tenant_events) <> exp.booth_sales_idr THEN
        RAISE EXCEPTION 'Verification failed: booth sales totals changed during migration';
    END IF;

    SELECT COUNT(*) INTO v_brand_owner_mismatch
    FROM public.tenant_events te
    JOIN public.tenants_legacy l ON l.id = te.id
    JOIN public.tenants t ON t.id = te.tenant_id
    WHERE t.owner_user_id <> l.user_id OR te.event_id <> l.event_id;
    IF v_brand_owner_mismatch > 0 THEN
        RAISE EXCEPTION 'Verification failed: % booths changed owner or event', v_brand_owner_mismatch;
    END IF;

    IF (SELECT COUNT(*) FROM public.tenant_items) <> exp.item_rows THEN
        RAISE EXCEPTION 'Verification failed: tenant_items row count changed';
    END IF;

    SELECT COUNT(*) INTO v_orphan_items
    FROM public.tenant_items ti
    LEFT JOIN public.tenants t ON t.id = ti.tenant_id
    WHERE t.id IS NULL;
    IF v_orphan_items > 0 THEN
        RAISE EXCEPTION 'Verification failed: % tenant_items are not linked to a brand', v_orphan_items;
    END IF;

    IF (SELECT COUNT(*) FROM public.transactions) <> exp.tx_rows
       OR (SELECT COUNT(*) FROM public.stamps) <> exp.stamp_rows
       OR (SELECT COUNT(*) FROM public.stamps WHERE stamp_type = 'booth') <> exp.booth_stamp_rows THEN
        RAISE EXCEPTION 'Verification failed: transactions or stamps row counts changed';
    END IF;

    SELECT COUNT(*) INTO v_tx_without_items
    FROM public.transactions t
    WHERE NOT EXISTS (SELECT 1 FROM public.transaction_items x WHERE x.transaction_id = t.id);
    IF v_tx_without_items > 0 THEN
        RAISE EXCEPTION 'Verification failed: % transactions have no line items', v_tx_without_items;
    END IF;

    RAISE NOTICE 'Migration 001 verified: % brands, % booths, % menu items, % transactions, % line items',
        (SELECT COUNT(*) FROM public.tenants),
        (SELECT COUNT(*) FROM public.tenant_events),
        (SELECT COUNT(*) FROM public.tenant_items),
        (SELECT COUNT(*) FROM public.transactions),
        (SELECT COUNT(*) FROM public.transaction_items);
END
$$;

ALTER TABLE public.transactions DROP COLUMN item_summary;
ALTER TABLE public.users DROP COLUMN IF EXISTS merchant_brand_name;
ALTER TABLE public.users DROP COLUMN IF EXISTS merchant_bio;
DROP TABLE public.tenants_legacy;

-- ----------------------------------------------------------------------------
-- 10. TRIGGERS
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.set_updated_at()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
    NEW.updated_at = NOW();
    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_tenants_updated_at ON public.tenants;
CREATE TRIGGER trg_tenants_updated_at
    BEFORE UPDATE ON public.tenants
    FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

DROP TRIGGER IF EXISTS trg_tenant_events_updated_at ON public.tenant_events;
CREATE TRIGGER trg_tenant_events_updated_at
    BEFORE UPDATE ON public.tenant_events
    FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

CREATE OR REPLACE FUNCTION public.prevent_transaction_item_update()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
    IF NEW.id = OLD.id
       AND NEW.transaction_id = OLD.transaction_id
       AND NEW.item_name_snapshot = OLD.item_name_snapshot
       AND NEW.unit_price_idr = OLD.unit_price_idr
       AND NEW.quantity = OLD.quantity
       AND NEW.subtotal_idr = OLD.subtotal_idr
       AND NEW.created_at = OLD.created_at
       AND NEW.tenant_item_id IS NULL
    THEN
        RETURN NEW;
    END IF;
    RAISE EXCEPTION 'transaction_items rows are immutable receipt snapshots (id=%)', OLD.id
        USING ERRCODE = 'check_violation';
END;
$$;

DROP TRIGGER IF EXISTS trg_transaction_items_immutable ON public.transaction_items;
CREATE TRIGGER trg_transaction_items_immutable
    BEFORE UPDATE ON public.transaction_items
    FOR EACH ROW EXECUTE FUNCTION public.prevent_transaction_item_update();

COMMIT;
