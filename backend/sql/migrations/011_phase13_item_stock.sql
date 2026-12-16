-- ============================================================================
-- RallyPOS Migration 011 - Phase 13: per-SKU stock tracking & "Sold Out"
--
-- (Numbered 011 because 010 is already 010_session_revocation.sql.)
--
--   tenant_items.stock_qty             NEW COLUMN (INT, nullable)
--       NULL  = unlimited / untracked (default: every existing item keeps
--               selling exactly as before)
--       > 0   = tracked stock remaining
--       0     = Sold Out (POS blocks the tile; checkout returns 409)
--   chk_tenant_items_stock_qty_nonneg  CHECK (stock_qty IS NULL OR stock_qty >= 0)
--
-- POST /api/pos/checkout decrements tracked stock atomically in the order's own
-- transaction (UPDATE ... WHERE stock_qty >= qty); POST /api/pos/reverse puts it
-- back. Stock is seller-private: visitor-facing endpoints never return menus.
--
-- Safe for an existing database (migration 010 applied):
--   * Runs in ONE transaction; idempotent (IF NOT EXISTS + constraint guard);
--     additive only. Re-running it is a no-op.
--   * The API keeps serving before this runs: item create/update with a stock
--     value answers 503 with a pointer to this file; checkout skips stock.
-- ============================================================================

BEGIN;

SET LOCAL lock_timeout = '10s';

ALTER TABLE public.tenant_items
    ADD COLUMN IF NOT EXISTS stock_qty INTEGER;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conname = 'chk_tenant_items_stock_qty_nonneg'
          AND conrelid = 'public.tenant_items'::regclass
    ) THEN
        ALTER TABLE public.tenant_items
            ADD CONSTRAINT chk_tenant_items_stock_qty_nonneg
            CHECK (stock_qty IS NULL OR stock_qty >= 0);
    END IF;
END
$$;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'tenant_items' AND column_name = 'stock_qty'
    ) THEN
        RAISE EXCEPTION 'Verification failed: tenant_items.stock_qty missing';
    END IF;
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conname = 'chk_tenant_items_stock_qty_nonneg'
          AND conrelid = 'public.tenant_items'::regclass
    ) THEN
        RAISE EXCEPTION 'Verification failed: chk_tenant_items_stock_qty_nonneg missing';
    END IF;
    RAISE NOTICE 'Migration 011 verified: tenant_items.stock_qty ready (% tracked items).',
        (SELECT COUNT(*) FROM public.tenant_items WHERE stock_qty IS NOT NULL);
END
$$;

COMMIT;
