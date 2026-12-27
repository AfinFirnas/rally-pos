-- ============================================================================
-- RallyPOS Standalone PostgreSQL 16+ Schema (Phase 2 normalized model)
-- Tables, Constraints, Partial Unique Indexes & Triggers
--
-- FRESH INSTALLS ONLY. This file describes the current schema for an empty
-- database. Databases created from the pre-Phase-1 schema must be upgraded with
-- sql/migrations/001_phase1_tenant_events_and_tx_items.sql and then
-- sql/migrations/002_phase2_user_types_and_roles.sql, then 003 through 020, instead
-- (re-running this file does NOT reshape existing tables).
--
-- Role model (Phase 2):
--   user_types            catalog of role codes (buyer, merchant, organizer, staff)
--   user_role_assignments who holds which role, globally (event_id NULL) or for
--                         one event (event_id set, e.g. event staff)
--   ticket_uids.role_type references user_types.code
--
-- Booth model:
--   tenants            global, persistent merchant brand (owned by a user)
--   tenant_events      a brand's booth participation in one event
--   tenant_items       the brand's reusable global menu
--   transactions       POS sales, booked against a tenant_events booth
--   transaction_items  immutable receipt line-item snapshots per sale
--   digital_albums     the brand's photo packs (digital_album_photos: one row per photo)
--   digital_entitlements  packs a buyer unlocked with a sale
-- ============================================================================

CREATE EXTENSION IF NOT EXISTS "pgcrypto";

-- ----------------------------------------------------------------------------
-- 1. USERS
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.users (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    email TEXT NOT NULL UNIQUE,
    username TEXT NOT NULL UNIQUE,
    password_hash TEXT NOT NULL,
    -- 'merchant' requires a global merchant role (trg_users_merchant_view_mode).
    active_view_mode TEXT NOT NULL DEFAULT 'buyer'
        CHECK (active_view_mode IN ('buyer', 'merchant')),
    lifetime_actual_spent_idr BIGINT NOT NULL DEFAULT 0
        CHECK (lifetime_actual_spent_idr >= 0),
    lifetime_sales_idr BIGINT NOT NULL DEFAULT 0
        CHECK (lifetime_sales_idr >= 0),
    events_count INTEGER NOT NULL DEFAULT 0
        CHECK (events_count >= 0),
    earned_badges TEXT[] NOT NULL DEFAULT '{}'::TEXT[],
    -- Phase 5 (migration 003): show "Anonymous" on public leaderboards / TV.
    anonymous_leaderboard BOOLEAN NOT NULL DEFAULT FALSE,
    -- Phase 6 (migration 004): optional 1:1 profile photo (256x256 data URL / path).
    avatar_url TEXT,
    -- Migration 010: tokens issued before this instant are rejected (set on
    -- password change, which signs out every other session).
    tokens_valid_after TIMESTAMPTZ,
    -- Phase 15 (migration 013): KYUUCON SSO account id (`sub`, e.g. "ks_...").
    -- KYUUCON sign-ins match on this ONLY, never on email. SSO-only accounts
    -- store password_hash 'OAUTH_KYUUCON' (no local password).
    kyuucon_sub TEXT
        CONSTRAINT users_kyuucon_sub_format
        CHECK (kyuucon_sub IS NULL OR char_length(kyuucon_sub) BETWEEN 1 AND 255),
    -- Phase 19 (migration 017): the permanent User QR, scanned at any booth.
    -- Shown to its owner only.
    user_qr_code TEXT NOT NULL
        DEFAULT ('RP-' || upper(substr(replace(gen_random_uuid()::TEXT, '-', ''), 1, 12)))
        CONSTRAINT chk_users_user_qr_code CHECK (user_qr_code ~ '^RP-[0-9A-F]{12}$'),
    -- Phase 21 (migration 019): when the owner entered a code sent to `email`.
    -- NULL = not verified: the account cannot sign in.
    email_verified_at TIMESTAMPTZ NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_users_email_lower ON public.users (LOWER(email));
CREATE INDEX IF NOT EXISTS idx_users_username_lower ON public.users (LOWER(username));
-- Phase 14 (migration 012): display names are unique case-insensitively.
CREATE UNIQUE INDEX IF NOT EXISTS idx_users_display_name_lower
    ON public.users (LOWER(TRIM(username)));
-- Phase 15 (migration 013): one RallyPOS account per KYUUCON account.
CREATE UNIQUE INDEX IF NOT EXISTS idx_users_kyuucon_sub
    ON public.users (kyuucon_sub)
    WHERE kyuucon_sub IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_users_user_qr_code
    ON public.users (user_qr_code);

-- Phase 21 (migration 019; password reset: 020): one row per emailed code. Only a keyed hash of the
-- code is stored, never the code itself.
CREATE TABLE IF NOT EXISTS public.email_otp_codes (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID NOT NULL REFERENCES public.users (id) ON DELETE CASCADE,
    email TEXT NOT NULL
        CONSTRAINT chk_email_otp_codes_email CHECK (email = LOWER(BTRIM(email))),
    purpose TEXT NOT NULL
        CONSTRAINT chk_email_otp_codes_purpose CHECK (purpose IN ('verify_email', 'reset_password')),
    code_hash TEXT NOT NULL,
    attempts INT NOT NULL DEFAULT 0
        CONSTRAINT chk_email_otp_codes_attempts CHECK (attempts >= 0),
    max_attempts INT NOT NULL DEFAULT 5
        CONSTRAINT chk_email_otp_codes_max_attempts CHECK (max_attempts > 0),
    expires_at TIMESTAMPTZ NOT NULL,
    consumed_at TIMESTAMPTZ NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_email_otp_codes_email_purpose_created
    ON public.email_otp_codes (email, purpose, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_email_otp_codes_user_consumed
    ON public.email_otp_codes (user_id, consumed_at);

-- ----------------------------------------------------------------------------
-- 1b. USER TYPES (Role Catalog)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.user_types (
    code TEXT PRIMARY KEY
        CHECK (code ~ '^[a-z][a-z0-9_]*$'),
    display_name TEXT NOT NULL
        CHECK (char_length(btrim(display_name)) > 0),
    description TEXT NOT NULL DEFAULT '',
    -- System types are referenced by application code and must not be removed.
    is_system BOOLEAN NOT NULL DEFAULT FALSE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

INSERT INTO public.user_types (code, display_name, description, is_system) VALUES
    ('buyer', 'Visitor', 'Event visitor: collects stamps and buys from booths.', TRUE),
    ('merchant', 'Tenant', 'Tenant: runs a brand and its booth POS terminal.', TRUE),
    ('organizer', 'Organizer', 'Event organizer: full Command Center access.', TRUE),
    ('staff', 'Staff', 'Event crew: scoped to the events they are assigned to.', TRUE)
ON CONFLICT (code) DO NOTHING;

-- ----------------------------------------------------------------------------
-- 2. EVENTS
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.events (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    name TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'draft'
        CHECK (status IN ('draft', 'active', 'archived')),
    min_stamp_spend_idr BIGINT NOT NULL DEFAULT 20000
        CHECK (min_stamp_spend_idr >= 0),
    -- Encrypted by the API ('enc:v1:...', app/events/void_pin_storage.py). It also
    -- reads plain text, as in seed.sql; scripts/encrypt_void_pins.py encrypts that.
    admin_void_pin TEXT NOT NULL
        CHECK (char_length(admin_void_pin) >= 4),
    -- Migration 017: 'open' = visitors join with their first purchase;
    -- 'ticket_required' = only visitors who checked in with a ticket.
    check_in_mode TEXT NOT NULL DEFAULT 'open'
        CONSTRAINT chk_events_check_in_mode CHECK (check_in_mode IN ('open', 'ticket_required')),
    -- Migration 014, deprecated by 018 (leaderboards rank by Rupiah): not read
    -- or written any more.
    stamp_bonus_points INTEGER NOT NULL DEFAULT 100,
    spend_point_step INTEGER NOT NULL DEFAULT 2000,
    max_pointable_spend_per_booth INTEGER DEFAULT 100000,
    cold_bounty_multiplier NUMERIC(4, 2) NOT NULL DEFAULT 1.50
        CHECK (cold_bounty_multiplier >= 1.00),
    hidden_bounty_bonus_idr BIGINT NOT NULL DEFAULT 25000
        CHECK (hidden_bounty_bonus_idr >= 0),
    venue_zones TEXT[] NOT NULL DEFAULT ARRAY[
        'Main Stage',
        'Photo Zone A',
        'Photo Zone B',
        'Cosplay Lounge',
        'Food Court'
    ]::TEXT[],
    meetup_locations TEXT[] NOT NULL DEFAULT ARRAY[
        'Main Stage',
        'Photo Zone A',
        'Cosplay Lounge',
        'Food Court'
    ]::TEXT[],
    event_date TIMESTAMPTZ,
    -- Migration 008: public schedule & venue shown on /events and /admin.
    -- end_date is only set for multi-day conventions ("14–15 Nov 2026").
    start_date DATE,
    end_date DATE,
    event_time TEXT
        CONSTRAINT chk_events_event_time
        CHECK (event_time IS NULL OR char_length(btrim(event_time)) BETWEEN 1 AND 60),
    venue_location TEXT
        CONSTRAINT chk_events_venue_location
        CHECK (venue_location IS NULL OR char_length(btrim(venue_location)) BETWEEN 1 AND 160),
    -- Migration 022: the uploaded poster (app/events/banner.py), a file in the
    -- photo storage. NULL = none, the app draws one. Every upload is a new key.
    banner_storage_key TEXT,
    banner_size_bytes BIGINT,
    banner_updated_at TIMESTAMPTZ,
    started_at TIMESTAMPTZ,
    ended_at TIMESTAMPTZ,
    created_by UUID REFERENCES public.users (id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT chk_events_date_range
        CHECK (end_date IS NULL OR (start_date IS NOT NULL AND end_date >= start_date)),
    CONSTRAINT chk_events_banner CHECK (
        num_nonnulls(banner_storage_key, banner_size_bytes, banner_updated_at) IN (0, 3)
        AND (banner_size_bytes IS NULL OR banner_size_bytes > 0)
    ),
    CONSTRAINT chk_events_scoring_rules CHECK (
        stamp_bonus_points >= 0
        AND spend_point_step > 0
        AND (max_pointable_spend_per_booth IS NULL OR max_pointable_spend_per_booth >= 0)
    )
);

ALTER TABLE public.events
    ADD COLUMN IF NOT EXISTS meetup_locations TEXT[] NOT NULL DEFAULT ARRAY[
        'Main Stage',
        'Photo Zone A',
        'Cosplay Lounge',
        'Food Court'
    ]::TEXT[];

CREATE INDEX IF NOT EXISTS idx_events_status ON public.events (status, started_at DESC);

-- ----------------------------------------------------------------------------
-- 2b. USER ROLE ASSIGNMENTS (Global or Event-Scoped)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.user_role_assignments (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID NOT NULL REFERENCES public.users (id) ON DELETE CASCADE,
    user_type_code TEXT NOT NULL REFERENCES public.user_types (code) ON DELETE RESTRICT,
    -- NULL = global role; set = role scoped to one event (e.g. event staff).
    event_id UUID REFERENCES public.events (id) ON DELETE CASCADE,
    granted_by_user_id UUID REFERENCES public.users (id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- A plain UNIQUE (user_id, user_type_code, event_id) would allow duplicate
-- global rows because NULLs never compare equal, hence two partial indexes.
CREATE UNIQUE INDEX IF NOT EXISTS uq_user_role_assignments_global
    ON public.user_role_assignments (user_id, user_type_code)
    WHERE event_id IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uq_user_role_assignments_event
    ON public.user_role_assignments (user_id, user_type_code, event_id)
    WHERE event_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_user_role_assignments_type
    ON public.user_role_assignments (user_type_code, event_id);
CREATE INDEX IF NOT EXISTS idx_user_role_assignments_event
    ON public.user_role_assignments (event_id)
    WHERE event_id IS NOT NULL;

-- ----------------------------------------------------------------------------
-- 3. EVENT TICKET CODES (Single-Claim)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.ticket_uids (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    event_id UUID NOT NULL REFERENCES public.events (id) ON DELETE CASCADE,
    uid_code TEXT NOT NULL UNIQUE,
    role_type TEXT NOT NULL,
    claimed_by_user_id UUID REFERENCES public.users (id) ON DELETE SET NULL,
    claimed_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT ticket_uids_role_type_fkey
        FOREIGN KEY (role_type) REFERENCES public.user_types (code) ON DELETE RESTRICT,
    CONSTRAINT chk_ticket_claim_pair
        CHECK (
            (claimed_by_user_id IS NULL AND claimed_at IS NULL)
            OR (claimed_by_user_id IS NOT NULL AND claimed_at IS NOT NULL)
        )
);

CREATE INDEX IF NOT EXISTS idx_ticket_uids_event_code
    ON public.ticket_uids (event_id, UPPER(uid_code));
CREATE INDEX IF NOT EXISTS idx_ticket_uids_unclaimed
    ON public.ticket_uids (event_id, role_type)
    WHERE claimed_by_user_id IS NULL;

-- ----------------------------------------------------------------------------
-- 4. EVENT PARTICIPANTS (Attendee Passes & Dual-IDR Balances)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.event_participants (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    event_id UUID NOT NULL REFERENCES public.events (id) ON DELETE CASCADE,
    user_id UUID NOT NULL REFERENCES public.users (id) ON DELETE CASCADE,
    qr_code TEXT NOT NULL
        CHECK (qr_code ~ '^EV-[A-Z0-9]{6}$'),
    actual_spent_idr BIGINT NOT NULL DEFAULT 0
        CHECK (actual_spent_idr >= 0),
    leaderboard_idr BIGINT NOT NULL DEFAULT 0
        CHECK (leaderboard_idr >= 0),
    -- Deprecated by migration 018: not read or written any more.
    streak_expires_at TIMESTAMPTZ,
    -- Phase 12 (migration 009): external ticket this pass checked in with and a
    -- display snapshot of the verified holder. Not a validity cache.
    external_ticket_code TEXT,
    holder_pairwise_id TEXT,
    holder_name TEXT,
    ticket_tier TEXT,
    last_verified_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT uq_participant_event_user UNIQUE (event_id, user_id),
    CONSTRAINT uq_participant_event_qr UNIQUE (event_id, qr_code)
);

CREATE INDEX IF NOT EXISTS idx_event_participants_leaderboard
    ON public.event_participants (event_id, leaderboard_idr DESC, updated_at ASC);
CREATE INDEX IF NOT EXISTS idx_event_participants_qr
    ON public.event_participants (event_id, UPPER(qr_code));
-- One external ticket admits one pass per event (no ticket sharing).
CREATE UNIQUE INDEX IF NOT EXISTS uq_event_participants_external_ticket
    ON public.event_participants (event_id, UPPER(external_ticket_code))
    WHERE external_ticket_code IS NOT NULL;

-- ----------------------------------------------------------------------------
-- 5. TENANTS (Global Persistent Merchant Brands)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.tenants (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    owner_user_id UUID NOT NULL REFERENCES public.users (id) ON DELETE CASCADE,
    brand_name TEXT NOT NULL
        CHECK (char_length(btrim(brand_name)) > 0),
    description TEXT NOT NULL DEFAULT '',
    default_stamp_image_url TEXT,
    -- Phase 10 (migration 006): static EMVCo QRIS string. The POS builds the
    -- dynamic code (Tag 01 = 12, Tag 54 = cart total) from it on the device.
    qris_payload TEXT
        CONSTRAINT chk_tenants_qris_payload CHECK (
            qris_payload IS NULL
            OR (char_length(qris_payload) BETWEEN 12 AND 512 AND qris_payload LIKE '000201%')
        ),
    -- Phase 11 (migration 007): optional Instagram / X handle or portfolio link.
    social_handle TEXT
        CONSTRAINT chk_tenants_social_handle CHECK (
            social_handle IS NULL
            OR char_length(btrim(social_handle)) BETWEEN 1 AND 120
        ),
    -- Migration 014: who sees the brand's Top Supporters at its booths.
    supporter_board_visibility TEXT NOT NULL DEFAULT 'private'
        CONSTRAINT chk_tenants_supporter_board_visibility
        CHECK (supporter_board_visibility IN ('private', 'top3', 'top10', 'top20')),
    -- Migration 017: fanmeet page. Goal = target and what it unlocks, or neither.
    fanmeet_goal_target_idr BIGINT,
    fanmeet_goal_label TEXT,
    -- [{"name", "min_spend_idr"}], ascending; NULL = the app's default tiers.
    supporter_tiers JSONB,
    -- Migration 015: organizer override of the brand's photo storage in MB
    -- (1,000,000 bytes). NULL = the server's DEFAULT_BOOTH_QUOTA_MB.
    storage_quota_mb INTEGER
        CONSTRAINT chk_tenants_storage_quota_mb
        CHECK (storage_quota_mb IS NULL OR storage_quota_mb >= 0),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT chk_tenants_fanmeet_goal CHECK (
        (fanmeet_goal_target_idr IS NULL AND fanmeet_goal_label IS NULL)
        OR (
            fanmeet_goal_target_idr IS NOT NULL
            AND fanmeet_goal_target_idr BETWEEN 1 AND 99999999999
            AND fanmeet_goal_label IS NOT NULL
            AND char_length(btrim(fanmeet_goal_label)) BETWEEN 1 AND 60
        )
    ),
    CONSTRAINT chk_tenants_supporter_tiers CHECK (
        supporter_tiers IS NULL
        OR CASE WHEN jsonb_typeof(supporter_tiers) = 'array'
                THEN jsonb_array_length(supporter_tiers) BETWEEN 1 AND 5
                ELSE FALSE END
    )
);

-- One brand name per owner (case-insensitive); an owner may run several brands.
CREATE UNIQUE INDEX IF NOT EXISTS uq_tenants_owner_brand_ci
    ON public.tenants (owner_user_id, LOWER(btrim(brand_name)));

-- ----------------------------------------------------------------------------
-- 6. TENANT EVENTS (A Brand's Booth Participation in One Event)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.tenant_events (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id UUID NOT NULL REFERENCES public.tenants (id) ON DELETE CASCADE,
    event_id UUID NOT NULL REFERENCES public.events (id) ON DELETE CASCADE,
    booth_number TEXT NOT NULL
        CHECK (char_length(btrim(booth_number)) > 0),
    -- Optional per-event artwork override; falls back to tenants.default_stamp_image_url.
    stamp_image_url TEXT,
    event_sales_idr BIGINT NOT NULL DEFAULT 0
        CHECK (event_sales_idr >= 0),
    unique_stamps_count INTEGER NOT NULL DEFAULT 0
        CHECK (unique_stamps_count >= 0),
    is_cold_bounty BOOLEAN NOT NULL DEFAULT FALSE,
    cold_bounty_expires_at TIMESTAMPTZ,
    -- NULL falls back to events.cold_bounty_multiplier at checkout.
    cold_bounty_multiplier NUMERIC(4, 2)
        CHECK (cold_bounty_multiplier IS NULL OR cold_bounty_multiplier >= 1.00),
    is_hidden_bounty BOOLEAN NOT NULL DEFAULT FALSE,
    hidden_bounty_bonus_idr BIGINT NOT NULL DEFAULT 0
        CHECK (hidden_bounty_bonus_idr >= 0),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT uq_tenant_events_event_tenant UNIQUE (event_id, tenant_id)
);

-- Booth numbers are unique per event, case-insensitively ("a-01" == "A-01").
-- The API maps violations of this index to HTTP 409 Conflict.
CREATE UNIQUE INDEX IF NOT EXISTS uq_tenant_events_event_booth_ci
    ON public.tenant_events (event_id, LOWER(booth_number));
CREATE INDEX IF NOT EXISTS idx_tenant_events_event
    ON public.tenant_events (event_id);
CREATE INDEX IF NOT EXISTS idx_tenant_events_tenant
    ON public.tenant_events (tenant_id);

-- ----------------------------------------------------------------------------
-- 6b. DIGITAL ALBUMS (Photo Packs, Migration 015)
-- Files live in the storage backend; these tables keep object keys and sizes.
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.digital_albums (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    -- The brand owns the pack; booth_id is the booth it was created at.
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
    -- NULL = space reserved, upload not finished yet (buyers never see it).
    uploaded_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT chk_digital_album_photos_sizes
        CHECK (master_size_bytes > 0 AND preview_size_bytes > 0 AND width > 0 AND height > 0)
);

CREATE INDEX IF NOT EXISTS idx_digital_album_photos_album
    ON public.digital_album_photos (album_id, sort_order ASC);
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

-- ----------------------------------------------------------------------------
-- 7. TENANT ITEMS (Global Reusable Brand Menu / Quick-Tap POS Catalog)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.tenant_items (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id UUID NOT NULL REFERENCES public.tenants (id) ON DELETE CASCADE,
    item_name TEXT NOT NULL,
    price_idr BIGINT NOT NULL
        CHECK (price_idr > 0),
    sort_order INTEGER NOT NULL DEFAULT 0,
    is_active BOOLEAN NOT NULL DEFAULT TRUE,
    -- Phase 6 (migration 004): optional 1:1 POS tile thumbnail.
    image_url TEXT,
    -- Phase 13 (migration 011): NULL = unlimited, > 0 = tracked, 0 = Sold Out.
    -- Seller-private: never returned to visitors.
    stock_qty INTEGER
        CONSTRAINT chk_tenant_items_stock_qty_nonneg CHECK (stock_qty IS NULL OR stock_qty >= 0),
    -- Migration 015: selling a 'digital' or 'bundle' item unlocks its photo
    -- pack for the buyer. Seller-private like the rest of the menu.
    item_type TEXT NOT NULL DEFAULT 'physical'
        CONSTRAINT chk_tenant_items_item_type CHECK (item_type IN ('physical', 'digital', 'bundle')),
    digital_album_id UUID REFERENCES public.digital_albums (id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT chk_tenant_items_physical_has_no_album
        CHECK (item_type <> 'physical' OR digital_album_id IS NULL)
);

CREATE INDEX IF NOT EXISTS idx_tenant_items_tenant
    ON public.tenant_items (tenant_id, is_active, sort_order ASC);
CREATE INDEX IF NOT EXISTS idx_tenant_items_digital_album
    ON public.tenant_items (digital_album_id)
    WHERE digital_album_id IS NOT NULL;

-- ----------------------------------------------------------------------------
-- 8. STAMPS (Check-In #1 + Unique Booth Stamps)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.stamps (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    event_id UUID NOT NULL REFERENCES public.events (id) ON DELETE CASCADE,
    participant_id UUID NOT NULL REFERENCES public.event_participants (id) ON DELETE CASCADE,
    -- NULL only for the check-in stamp (Stamp #1), which is not tied to a booth.
    tenant_event_id UUID REFERENCES public.tenant_events (id) ON DELETE CASCADE,
    stamp_type TEXT NOT NULL
        CHECK (stamp_type IN ('checkin', 'booth')),
    unlocked_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT chk_stamp_type_tenant_event
        CHECK (
            (stamp_type = 'checkin' AND tenant_event_id IS NULL)
            OR (stamp_type = 'booth' AND tenant_event_id IS NOT NULL)
        )
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_stamps_checkin_per_participant
    ON public.stamps (participant_id)
    WHERE stamp_type = 'checkin';

-- One booth stamp per visitor per booth. participant_id is event-scoped
-- (uq_participant_event_user), so this is the (event, visitor, booth) guard;
-- checkout inserts with ON CONFLICT DO NOTHING against this index.
CREATE UNIQUE INDEX IF NOT EXISTS uq_stamps_booth_per_participant
    ON public.stamps (participant_id, tenant_event_id)
    WHERE stamp_type = 'booth' AND tenant_event_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_stamps_event_participant
    ON public.stamps (event_id, participant_id);

-- ----------------------------------------------------------------------------
-- 9. TRANSACTIONS (Idempotent Dual-IDR Master Ledger)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.transactions (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    client_tx_id TEXT UNIQUE,
    event_id UUID NOT NULL REFERENCES public.events (id) ON DELETE CASCADE,
    -- NULL for an unclaimed walk-up sale (Phase 10, migration 006).
    participant_id UUID REFERENCES public.event_participants (id) ON DELETE RESTRICT,
    tenant_event_id UUID NOT NULL REFERENCES public.tenant_events (id) ON DELETE CASCADE,
    actual_amount_idr BIGINT NOT NULL
        CHECK (actual_amount_idr > 0),
    leaderboard_amount_idr BIGINT NOT NULL
        CHECK (leaderboard_amount_idr >= actual_amount_idr),
    multiplier_applied NUMERIC(5, 2) NOT NULL DEFAULT 1.00
        CHECK (multiplier_applied >= 1.00),
    hit_hidden_bounty BOOLEAN NOT NULL DEFAULT FALSE,
    hidden_bounty_bonus_idr BIGINT NOT NULL DEFAULT 0
        CHECK (hidden_bounty_bonus_idr >= 0),
    status TEXT NOT NULL DEFAULT 'completed'
        CHECK (status IN ('completed', 'voided')),
    is_flagged BOOLEAN NOT NULL DEFAULT FALSE,
    flag_reason TEXT,
    voided_at TIMESTAMPTZ,
    voided_by_user_id UUID REFERENCES public.users (id) ON DELETE SET NULL,
    -- Walk-up Claim Receipt (Phase 10, migration 006): single-use URL-safe
    -- token, valid until claim_expires_at; claimed_at is set when a visitor
    -- binds the sale to their pass.
    claim_token TEXT,
    claim_expires_at TIMESTAMPTZ,
    claimed_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT chk_transactions_walkup_claimable
        CHECK (
            participant_id IS NOT NULL
            OR (claim_token IS NOT NULL AND claim_expires_at IS NOT NULL)
        ),
    CONSTRAINT chk_transactions_claimed_has_visitor
        CHECK (claimed_at IS NULL OR participant_id IS NOT NULL)
);

-- Unique among issued claim tokens only (regular sales carry none).
CREATE UNIQUE INDEX IF NOT EXISTS uq_transactions_claim_token
    ON public.transactions (claim_token)
    WHERE claim_token IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_transactions_cooldown
    ON public.transactions (event_id, participant_id, tenant_event_id, created_at DESC)
    WHERE status = 'completed';

CREATE INDEX IF NOT EXISTS idx_transactions_streak_window
    ON public.transactions (event_id, participant_id, created_at DESC)
    WHERE status = 'completed';

-- Serves server-side total_buyers (COUNT(DISTINCT participant_id) filtered by
-- tenant_event_id + status) and booth analytics (recent sales) through its
-- (tenant_event_id, status) prefix, so no second index is needed.
CREATE INDEX IF NOT EXISTS idx_transactions_tenant_event_status
    ON public.transactions (tenant_event_id, status, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_transactions_flagged
    ON public.transactions (event_id, created_at DESC)
    WHERE is_flagged = TRUE;

-- Keyset pagination of the organizer Master Dual-IDR Ledger (one event / all events).
CREATE INDEX IF NOT EXISTS idx_transactions_event_created
    ON public.transactions (event_id, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_transactions_created
    ON public.transactions (created_at DESC, id DESC);

-- ----------------------------------------------------------------------------
-- 10. TRANSACTION ITEMS (Immutable POS Receipt Line Items / Saved Keranjang)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.transaction_items (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    transaction_id UUID NOT NULL REFERENCES public.transactions (id) ON DELETE CASCADE,
    -- NULL for ad-hoc / custom-amount charges, or after the menu item is deleted.
    tenant_item_id UUID REFERENCES public.tenant_items (id) ON DELETE SET NULL,
    item_name_snapshot TEXT NOT NULL,
    unit_price_idr BIGINT NOT NULL
        CHECK (unit_price_idr >= 0),
    quantity INTEGER NOT NULL
        CHECK (quantity > 0),
    subtotal_idr BIGINT NOT NULL
        CHECK (subtotal_idr >= 0),
    -- Migration 015: the photo pack this line unlocked (snapshot, so a Claim QR
    -- still works after the menu item is edited or deleted).
    digital_album_id UUID REFERENCES public.digital_albums (id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT chk_transaction_items_subtotal
        CHECK (subtotal_idr = unit_price_idr * quantity)
);

CREATE INDEX IF NOT EXISTS idx_transaction_items_transaction
    ON public.transaction_items (transaction_id);
CREATE INDEX IF NOT EXISTS idx_transaction_items_digital_album
    ON public.transaction_items (digital_album_id)
    WHERE digital_album_id IS NOT NULL;

-- ----------------------------------------------------------------------------
-- 10b. BOOTH SUPPORTER PERKS (Thank-You Perks for Top Supporters, Migration 014)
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

-- ----------------------------------------------------------------------------
-- 10c. DIGITAL ENTITLEMENTS (Who Unlocked Which Photo Pack, Migration 015)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.digital_entitlements (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID NOT NULL REFERENCES public.users (id) ON DELETE CASCADE,
    album_id UUID NOT NULL REFERENCES public.digital_albums (id) ON DELETE CASCADE,
    booth_id UUID NOT NULL REFERENCES public.tenant_events (id) ON DELETE CASCADE,
    event_id UUID NOT NULL REFERENCES public.events (id) ON DELETE CASCADE,
    transaction_id UUID NOT NULL REFERENCES public.transactions (id) ON DELETE CASCADE,
    granted_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    -- Set when the sale is voided or its claim is revoked.
    revoked_at TIMESTAMPTZ
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_digital_entitlements_transaction_album
    ON public.digital_entitlements (transaction_id, album_id);
CREATE INDEX IF NOT EXISTS idx_digital_entitlements_user_active
    ON public.digital_entitlements (user_id, album_id)
    WHERE revoked_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_digital_entitlements_album
    ON public.digital_entitlements (album_id);

-- ----------------------------------------------------------------------------
-- 10d. STANDINGS (Leaderboard Rollups, Migrations 017 and 018)
-- Completed sales added up per visitor. The API rewrites the rows of the one
-- visitor a sale, claim, revoke or void touches, in that same transaction
-- (app/services/standings_service.py). Never edit them by hand.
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

CREATE TABLE IF NOT EXISTS public.event_user_standings (
    event_id UUID NOT NULL REFERENCES public.events (id) ON DELETE CASCADE,
    user_id UUID NOT NULL REFERENCES public.users (id) ON DELETE CASCADE,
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

-- The event leaderboard is this index in order.
CREATE INDEX IF NOT EXISTS idx_event_standings_rank
    ON public.event_user_standings (
        event_id, total_spend_idr DESC, unique_stamps DESC, first_tx_at ASC, user_id ASC
    )
    INCLUDE (last_tx_at)
    WHERE total_spend_idr > 0;
CREATE INDEX IF NOT EXISTS idx_event_user_standings_user
    ON public.event_user_standings (user_id);

-- ----------------------------------------------------------------------------
-- 11. EVENT CHAT MESSAGES (Announcements & Cosplay/Meetup Board)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.event_chat_messages (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    event_id UUID NOT NULL REFERENCES public.events (id) ON DELETE CASCADE,
    sender_user_id UUID NOT NULL REFERENCES public.users (id) ON DELETE CASCADE,
    sender_username TEXT NOT NULL,
    sender_role TEXT NOT NULL
        CHECK (sender_role IN ('organizer', 'buyer', 'merchant')),
    message_type TEXT NOT NULL
        CHECK (message_type IN ('admin_announcement', 'looking_for')),
    announcement_text TEXT,
    target_character TEXT,
    target_location TEXT,
    target_activity TEXT,
    interested_user_ids UUID[] NOT NULL DEFAULT '{}'::UUID[],
    is_pinned BOOLEAN NOT NULL DEFAULT FALSE,
    -- Phase 6 (migration 004): live meetup timer. A post is active while
    -- closed_at IS NULL AND (expires_at IS NULL OR expires_at > NOW()).
    expires_at TIMESTAMPTZ,
    closed_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    -- Official announcements never carry a timer and cannot be closed.
    CONSTRAINT chk_chat_timers_only_for_meetups
        CHECK (
            message_type = 'looking_for'
            OR (expires_at IS NULL AND closed_at IS NULL)
        ),
    CONSTRAINT chk_chat_anti_spam_structure
        CHECK (
            (
                message_type = 'admin_announcement'
                AND sender_role = 'organizer'
                AND announcement_text IS NOT NULL
                AND char_length(btrim(announcement_text)) > 0
                AND target_character IS NULL
                AND target_location IS NULL
                AND target_activity IS NULL
            )
            OR
            (
                message_type = 'looking_for'
                AND announcement_text IS NULL
                AND target_character IS NOT NULL
                AND char_length(btrim(target_character)) > 0
                AND target_location IS NOT NULL
                AND char_length(btrim(target_location)) > 0
                AND target_activity IS NOT NULL
                AND char_length(btrim(target_activity)) > 0
            )
        )
);

CREATE INDEX IF NOT EXISTS idx_chat_event_created
    ON public.event_chat_messages (event_id, is_pinned DESC, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_chat_event_open
    ON public.event_chat_messages (event_id, created_at DESC)
    WHERE closed_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_chat_interested_gin
    ON public.event_chat_messages USING GIN (interested_user_ids);

CREATE INDEX IF NOT EXISTS idx_chat_event_created_at
    ON public.event_chat_messages (event_id, created_at DESC);

-- ----------------------------------------------------------------------------
-- 12. CHECKOUT IDEMPOTENCY KEYS (Phase 9, migration 005)
-- Idempotency-Key replay cache for POST /api/pos/checkout, written in the same
-- transaction as the order. Rows older than 24 hours are purged by the API.
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.idempotency_keys (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID NOT NULL REFERENCES public.users (id) ON DELETE CASCADE,
    idempotency_key TEXT NOT NULL
        CHECK (char_length(idempotency_key) BETWEEN 1 AND 255),
    request_hash TEXT NOT NULL
        CHECK (char_length(request_hash) = 64),
    status_code INTEGER
        CHECK (status_code IS NULL OR status_code BETWEEN 100 AND 599),
    response_body JSONB,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT uq_idempotency_keys_user_key UNIQUE (user_id, idempotency_key)
);

CREATE INDEX IF NOT EXISTS idx_idempotency_keys_created
    ON public.idempotency_keys (created_at);

-- ----------------------------------------------------------------------------
-- 12b. REVOKED SESSION TOKENS (migration 010)
-- Signed-out JWTs by `jti`, kept until the token's own expiry.
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.revoked_tokens (
    jti TEXT PRIMARY KEY
        CHECK (char_length(jti) BETWEEN 1 AND 128),
    user_id UUID REFERENCES public.users (id) ON DELETE CASCADE,
    expires_at TIMESTAMPTZ NOT NULL,
    revoked_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_revoked_tokens_expires_at
    ON public.revoked_tokens (expires_at);

-- Phase 15 (migration 013): single-use, 5-minute OAuth `state` + PKCE
-- `code_verifier` (+ OIDC `nonce`) for one in-flight KYUUCON sign-in.
CREATE TABLE IF NOT EXISTS public.oauth_states (
    state TEXT PRIMARY KEY
        CHECK (char_length(state) BETWEEN 32 AND 128),
    provider TEXT NOT NULL DEFAULT 'kyuucon'
        CHECK (provider IN ('kyuucon')),
    code_verifier TEXT NOT NULL
        CHECK (char_length(code_verifier) BETWEEN 43 AND 128),
    nonce TEXT NOT NULL
        CHECK (char_length(nonce) BETWEEN 16 AND 128),
    redirect_to TEXT NOT NULL DEFAULT '/events'
        CHECK (char_length(redirect_to) BETWEEN 1 AND 512 AND redirect_to LIKE '/%'),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    expires_at TIMESTAMPTZ NOT NULL DEFAULT (NOW() + INTERVAL '5 minutes')
);

CREATE INDEX IF NOT EXISTS idx_oauth_states_expires_at
    ON public.oauth_states (expires_at);

-- ----------------------------------------------------------------------------
-- 13. EXTERNAL TICKET VERIFICATION (Phase 12, migration 009)
-- event_ticketing_configs: per-event 3rd-party ticketing API settings (KYUUCON
-- 2026, custom REST or mock). Secrets are stored encrypted, never returned.
-- ticket_verification_logs: audit + quota observability; masked codes only.
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.event_ticketing_configs (
    event_id UUID PRIMARY KEY REFERENCES public.events (id) ON DELETE CASCADE,
    enabled BOOLEAN NOT NULL DEFAULT FALSE,
    provider_type TEXT NOT NULL DEFAULT 'kyuucon_2026'
        CHECK (provider_type IN ('kyuucon_2026', 'custom_rest', 'mock')),
    endpoint_url TEXT NOT NULL
        DEFAULT 'https://kyuucon-api.jagadsaga.group/v1/external/tickets/lookup'
        CHECK (char_length(endpoint_url) BETWEEN 1 AND 2048),
    api_key_encrypted TEXT,
    -- Last 4 characters of the API key, for the masked "••••abcd" badge.
    api_key_hint TEXT
        CHECK (api_key_hint IS NULL OR char_length(api_key_hint) <= 8),
    secret_env_key TEXT
        CHECK (secret_env_key IS NULL OR secret_env_key ~ '^[A-Z][A-Z0-9_]{0,63}$'),
    signing_secret_encrypted TEXT,
    hmac_enabled BOOLEAN NOT NULL DEFAULT FALSE,
    accepted_event_ids JSONB NOT NULL DEFAULT '[]'::jsonb
        CHECK (jsonb_typeof(accepted_event_ids) = 'array'),
    requested_fields JSONB
        CHECK (requested_fields IS NULL OR jsonb_typeof(requested_fields) = 'array'),
    custom_adapter_config JSONB
        CHECK (custom_adapter_config IS NULL OR jsonb_typeof(custom_adapter_config) = 'object'),
    timeout_ms INT NOT NULL DEFAULT 2500
        CHECK (timeout_ms BETWEEN 500 AND 10000),
    failure_policy TEXT NOT NULL DEFAULT 'strict'
        CHECK (failure_policy IN ('strict', 'fail_open_if_checked_in')),
    locked_until TIMESTAMPTZ,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS public.ticket_verification_logs (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    event_id UUID NOT NULL REFERENCES public.events (id) ON DELETE CASCADE,
    participant_id UUID REFERENCES public.event_participants (id) ON DELETE SET NULL,
    trigger_source TEXT NOT NULL
        CHECK (trigger_source IN ('pos_pass_scan', 'claim_receipt_qr', 'admin_test', 'event_check_in')),
    ticket_code_masked TEXT NOT NULL
        CHECK (char_length(ticket_code_masked) BETWEEN 1 AND 16),
    result_status TEXT NOT NULL
        CHECK (result_status IN (
            'VALID', 'UNPAID', 'INACTIVE', 'NOT_FOUND',
            'PASS_MISMATCH', 'TEMP_LOCKED', 'UPSTREAM_ERROR'
        )),
    -- TRUE when the scan / claim was let through (VALID, or fail-open).
    allowed BOOLEAN NOT NULL DEFAULT FALSE,
    http_status INT,
    upstream_request_id TEXT,
    rate_limit_remaining INT,
    daily_quota_remaining INT,
    latency_ms INT NOT NULL CHECK (latency_ms >= 0),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_ticket_verification_logs_event_created
    ON public.ticket_verification_logs (event_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_ticket_verification_logs_participant
    ON public.ticket_verification_logs (participant_id, created_at DESC)
    WHERE participant_id IS NOT NULL;

-- ----------------------------------------------------------------------------
-- UPDATED_AT TRIGGER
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

DROP TRIGGER IF EXISTS trg_users_updated_at ON public.users;
CREATE TRIGGER trg_users_updated_at
    BEFORE UPDATE ON public.users
    FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

DROP TRIGGER IF EXISTS trg_events_updated_at ON public.events;
CREATE TRIGGER trg_events_updated_at
    BEFORE UPDATE ON public.events
    FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

DROP TRIGGER IF EXISTS trg_event_participants_updated_at ON public.event_participants;
CREATE TRIGGER trg_event_participants_updated_at
    BEFORE UPDATE ON public.event_participants
    FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

DROP TRIGGER IF EXISTS trg_tenants_updated_at ON public.tenants;
CREATE TRIGGER trg_tenants_updated_at
    BEFORE UPDATE ON public.tenants
    FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

DROP TRIGGER IF EXISTS trg_tenant_events_updated_at ON public.tenant_events;
CREATE TRIGGER trg_tenant_events_updated_at
    BEFORE UPDATE ON public.tenant_events
    FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

DROP TRIGGER IF EXISTS trg_digital_albums_updated_at ON public.digital_albums;
CREATE TRIGGER trg_digital_albums_updated_at
    BEFORE UPDATE ON public.digital_albums
    FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

DROP TRIGGER IF EXISTS trg_booth_supporter_perks_updated_at ON public.booth_supporter_perks;
CREATE TRIGGER trg_booth_supporter_perks_updated_at
    BEFORE UPDATE ON public.booth_supporter_perks
    FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

DROP TRIGGER IF EXISTS trg_event_ticketing_configs_updated_at ON public.event_ticketing_configs;
CREATE TRIGGER trg_event_ticketing_configs_updated_at
    BEFORE UPDATE ON public.event_ticketing_configs
    FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

-- ----------------------------------------------------------------------------
-- MERCHANT VIEW MODE REQUIRES A GLOBAL MERCHANT ROLE
-- Replaces the pre-Phase-2 CHECK (active_view_mode = 'buyer' OR is_merchant).
-- Deferred to COMMIT so a user row and its role grant can be written in either
-- order inside one transaction (seed.sql inserts users before their roles).
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.enforce_merchant_view_mode()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
    IF EXISTS (
        SELECT 1 FROM public.users u
        WHERE u.id = NEW.id
          AND u.active_view_mode = 'merchant'
          AND NOT EXISTS (
              SELECT 1 FROM public.user_role_assignments ura
              WHERE ura.user_id = u.id
                AND ura.user_type_code = 'merchant'
                AND ura.event_id IS NULL
          )
    ) THEN
        RAISE EXCEPTION 'User % cannot use merchant view mode without the merchant role', NEW.id
            USING ERRCODE = 'check_violation';
    END IF;
    RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS trg_users_merchant_view_mode ON public.users;
CREATE CONSTRAINT TRIGGER trg_users_merchant_view_mode
    AFTER INSERT OR UPDATE OF active_view_mode ON public.users
    DEFERRABLE INITIALLY DEFERRED
    FOR EACH ROW EXECUTE FUNCTION public.enforce_merchant_view_mode();

-- ----------------------------------------------------------------------------
-- 14. SECURITY HARDENING (Phase 18, migration 016)
-- rate_limits: shared counters behind every request limit (hashed keys only).
-- deleted_photo_files: files removed while their R2 upload link still worked;
-- they count toward the quota until the API has removed them a second time.
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.rate_limits (
    bucket TEXT PRIMARY KEY
        CONSTRAINT chk_rate_limits_bucket CHECK (char_length(bucket) BETWEEN 1 AND 120),
    hits INTEGER NOT NULL
        CONSTRAINT chk_rate_limits_hits CHECK (hits >= 0),
    expires_at TIMESTAMPTZ NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_rate_limits_expires_at
    ON public.rate_limits (expires_at);

CREATE TABLE IF NOT EXISTS public.deleted_photo_files (
    object_key TEXT PRIMARY KEY,
    tenant_id UUID REFERENCES public.tenants (id) ON DELETE SET NULL,
    size_bytes BIGINT NOT NULL
        CONSTRAINT chk_deleted_photo_files_size CHECK (size_bytes > 0),
    purge_after TIMESTAMPTZ NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_deleted_photo_files_purge_after
    ON public.deleted_photo_files (purge_after);

-- ----------------------------------------------------------------------------
-- 15. CASHIER MODE LOCKS (Phase 25, migration 021)
-- One row per device a seller handed to a helper. The device's session names
-- its row and only works while the row exists.
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.cashier_mode_locks (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID NOT NULL REFERENCES public.users (id) ON DELETE CASCADE,
    event_id UUID NOT NULL,
    brand_id UUID NOT NULL,
    -- HMAC-SHA256 with a server key, over this row's id and the PIN.
    pin_hash TEXT NOT NULL,
    failed_attempts INTEGER NOT NULL DEFAULT 0
        CONSTRAINT chk_cashier_mode_locks_attempts CHECK (failed_attempts >= 0),
    -- No PIN is checked before this time (set by the 5th wrong PIN in a row).
    locked_until TIMESTAMPTZ,
    -- When the device's session ends by itself.
    expires_at TIMESTAMPTZ NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    -- A lock belongs to a booth: without the booth the device is signed out.
    CONSTRAINT fk_cashier_mode_locks_booth FOREIGN KEY (event_id, brand_id)
        REFERENCES public.tenant_events (event_id, tenant_id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_cashier_mode_locks_user
    ON public.cashier_mode_locks (user_id);
CREATE INDEX IF NOT EXISTS idx_cashier_mode_locks_booth
    ON public.cashier_mode_locks (event_id, brand_id);
CREATE INDEX IF NOT EXISTS idx_cashier_mode_locks_expires_at
    ON public.cashier_mode_locks (expires_at);

-- ----------------------------------------------------------------------------
-- TRANSACTION ITEMS ARE IMMUTABLE RECEIPT SNAPSHOTS
-- Voids flip transactions.status; line items are never edited. Deletes stay
-- allowed so ON DELETE CASCADE from transactions/events keeps working, and the
-- tenant_item_id FK may still be cleared by ON DELETE SET NULL.
-- ----------------------------------------------------------------------------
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
