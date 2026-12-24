-- ============================================================================
-- RallyPOS Migration 015 - Phase 17b: digital photo packs and My Collection
--
--   public.digital_albums          a brand's photo packs (tenant_id owns the
--                                  pack, booth_id is where it was created)
--   public.digital_album_photos    one master + one WebP preview per photo.
--                                  uploaded_at NULL = space reserved, upload
--                                  not finished yet (buyers never see it)
--   public.digital_entitlements    who unlocked which pack with which sale;
--                                  revoked_at is set when the sale is voided
--
--   public.tenant_items.item_type         'physical' (default) | 'digital' | 'bundle'
--   public.tenant_items.digital_album_id  the pack a digital / bundle item unlocks
--   public.transaction_items.digital_album_id
--       Receipt snapshot of the above, so a Claim QR still unlocks the pack
--       that was sold after the menu item is edited or deleted.
--   public.tenants.storage_quota_mb       INTEGER NULL
--       Organizer override of the brand's photo storage (1 MB = 1,000,000
--       bytes). NULL = the server's DEFAULT_BOOTH_QUOTA_MB.
--
-- Files live in the storage backend (STORAGE_BACKEND=local | r2), never here:
-- the tables only keep object keys and sizes.
--
-- Safe for an existing database (migration 014 applied):
--   * Runs in ONE transaction; idempotent (re-running it is a no-op).
--   * Constant defaults: no table rewrite. Every existing item is 'physical'.
--   * The API keeps selling before it runs; photo pack requests answer 503
--     with a pointer to this file.
-- ============================================================================

BEGIN;

SET LOCAL lock_timeout = '10s';

-- ----------------------------------------------------------------------------
-- 1. Albums and photos
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.digital_albums (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id UUID NOT NULL REFERENCES public.tenants (id) ON DELETE CASCADE,
    booth_id UUID REFERENCES public.tenant_events (id) ON DELETE SET NULL,
    title TEXT NOT NULL
        CONSTRAINT chk_digital_albums_title CHECK (char_length(btrim(title)) BETWEEN 1 AND 100),
    description TEXT NOT NULL DEFAULT ''
        CONSTRAINT chk_digital_albums_description CHECK (char_length(description) <= 1000),
    cover_photo_id UUID,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_digital_albums_tenant
    ON public.digital_albums (tenant_id, created_at DESC);

CREATE TABLE IF NOT EXISTS public.digital_album_photos (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    album_id UUID NOT NULL REFERENCES public.digital_albums (id) ON DELETE CASCADE,
    filename TEXT NOT NULL
        CONSTRAINT chk_digital_album_photos_filename CHECK (char_length(btrim(filename)) BETWEEN 1 AND 200),
    mime_type TEXT NOT NULL
        CONSTRAINT chk_digital_album_photos_mime_type
        CHECK (mime_type IN ('image/jpeg', 'image/png', 'image/webp')),
    master_object_key TEXT NOT NULL UNIQUE,
    preview_object_key TEXT NOT NULL UNIQUE,
    master_size_bytes BIGINT NOT NULL,
    preview_size_bytes BIGINT NOT NULL,
    width INTEGER NOT NULL,
    height INTEGER NOT NULL,
    sort_order INTEGER NOT NULL DEFAULT 0,
    uploaded_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT chk_digital_album_photos_sizes
        CHECK (master_size_bytes > 0 AND preview_size_bytes > 0 AND width > 0 AND height > 0)
);

CREATE INDEX IF NOT EXISTS idx_digital_album_photos_album
    ON public.digital_album_photos (album_id, sort_order ASC);
-- Finds abandoned uploads (their reserved space is given back).
CREATE INDEX IF NOT EXISTS idx_digital_album_photos_pending
    ON public.digital_album_photos (created_at)
    WHERE uploaded_at IS NULL;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conname = 'fk_digital_albums_cover_photo'
          AND conrelid = 'public.digital_albums'::regclass
    ) THEN
        ALTER TABLE public.digital_albums
            ADD CONSTRAINT fk_digital_albums_cover_photo
            FOREIGN KEY (cover_photo_id) REFERENCES public.digital_album_photos (id) ON DELETE SET NULL;
    END IF;
END
$$;

DROP TRIGGER IF EXISTS trg_digital_albums_updated_at ON public.digital_albums;
CREATE TRIGGER trg_digital_albums_updated_at
    BEFORE UPDATE ON public.digital_albums
    FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

-- ----------------------------------------------------------------------------
-- 2. Entitlements
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.digital_entitlements (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID NOT NULL REFERENCES public.users (id) ON DELETE CASCADE,
    album_id UUID NOT NULL REFERENCES public.digital_albums (id) ON DELETE CASCADE,
    booth_id UUID NOT NULL REFERENCES public.tenant_events (id) ON DELETE CASCADE,
    event_id UUID NOT NULL REFERENCES public.events (id) ON DELETE CASCADE,
    transaction_id UUID NOT NULL REFERENCES public.transactions (id) ON DELETE CASCADE,
    granted_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    revoked_at TIMESTAMPTZ
);

-- One unlock per sale and pack: a retried checkout or a re-claimed receipt
-- updates the row instead of adding a second one.
CREATE UNIQUE INDEX IF NOT EXISTS uq_digital_entitlements_transaction_album
    ON public.digital_entitlements (transaction_id, album_id);
CREATE INDEX IF NOT EXISTS idx_digital_entitlements_user_active
    ON public.digital_entitlements (user_id, album_id)
    WHERE revoked_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_digital_entitlements_album
    ON public.digital_entitlements (album_id);

-- ----------------------------------------------------------------------------
-- 3. Menu item types and the receipt snapshot
-- ----------------------------------------------------------------------------
ALTER TABLE public.tenant_items
    ADD COLUMN IF NOT EXISTS item_type TEXT NOT NULL DEFAULT 'physical',
    ADD COLUMN IF NOT EXISTS digital_album_id UUID
        REFERENCES public.digital_albums (id) ON DELETE SET NULL;

ALTER TABLE public.transaction_items
    ADD COLUMN IF NOT EXISTS digital_album_id UUID
        REFERENCES public.digital_albums (id) ON DELETE SET NULL;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conname = 'chk_tenant_items_item_type'
          AND conrelid = 'public.tenant_items'::regclass
    ) THEN
        ALTER TABLE public.tenant_items
            ADD CONSTRAINT chk_tenant_items_item_type
            CHECK (item_type IN ('physical', 'digital', 'bundle'));
    END IF;
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conname = 'chk_tenant_items_physical_has_no_album'
          AND conrelid = 'public.tenant_items'::regclass
    ) THEN
        ALTER TABLE public.tenant_items
            ADD CONSTRAINT chk_tenant_items_physical_has_no_album
            CHECK (item_type <> 'physical' OR digital_album_id IS NULL);
    END IF;
END
$$;

CREATE INDEX IF NOT EXISTS idx_tenant_items_digital_album
    ON public.tenant_items (digital_album_id)
    WHERE digital_album_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_transaction_items_digital_album
    ON public.transaction_items (digital_album_id)
    WHERE digital_album_id IS NOT NULL;

-- ----------------------------------------------------------------------------
-- 4. Per-brand storage quota override
-- ----------------------------------------------------------------------------
ALTER TABLE public.tenants
    ADD COLUMN IF NOT EXISTS storage_quota_mb INTEGER;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conname = 'chk_tenants_storage_quota_mb'
          AND conrelid = 'public.tenants'::regclass
    ) THEN
        ALTER TABLE public.tenants
            ADD CONSTRAINT chk_tenants_storage_quota_mb
            CHECK (storage_quota_mb IS NULL OR storage_quota_mb >= 0);
    END IF;
END
$$;

-- ----------------------------------------------------------------------------
-- 5. Verify
-- ----------------------------------------------------------------------------
DO $$
DECLARE
    found_columns INTEGER;
    odd_items BIGINT;
BEGIN
    IF to_regclass('public.digital_albums') IS NULL
        OR to_regclass('public.digital_album_photos') IS NULL
        OR to_regclass('public.digital_entitlements') IS NULL THEN
        RAISE EXCEPTION 'Verification failed: a digital photo pack table is missing';
    END IF;
    SELECT COUNT(*) INTO found_columns
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND (
          (table_name = 'tenant_items' AND column_name IN ('item_type', 'digital_album_id'))
          OR (table_name = 'transaction_items' AND column_name = 'digital_album_id')
          OR (table_name = 'tenants' AND column_name = 'storage_quota_mb')
      );
    IF found_columns <> 4 THEN
        RAISE EXCEPTION 'Verification failed: % of 4 new columns present', found_columns;
    END IF;
    SELECT COUNT(*) INTO odd_items FROM public.tenant_items WHERE item_type IS NULL;
    IF odd_items > 0 THEN
        RAISE EXCEPTION 'Verification failed: % menu items have no type', odd_items;
    END IF;
    RAISE NOTICE 'Migration 015 verified: % menu items typed, % photo packs, % entitlements.',
        (SELECT COUNT(*) FROM public.tenant_items),
        (SELECT COUNT(*) FROM public.digital_albums),
        (SELECT COUNT(*) FROM public.digital_entitlements);
END
$$;

COMMIT;
