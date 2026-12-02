-- ============================================================================
-- Migration 007: Phase 11 — Reusable account-level Tenant profile
--
-- Apply AFTER 006 on an existing database (fresh installs get the same shape
-- from sql/schema.sql). Idempotent and additive: no existing row is changed.
--
--   psql -U postgres -d rallypos -f sql\migrations\007_phase11_reusable_tenant.sql
--
-- A Tenant brand (public.tenants) is now created once per account via
-- POST /api/tenants, with no event, booth number or ticket code. Each event
-- booth is a separate public.tenant_events row added later by
-- POST /api/events/{event_id}/link-booth ("Join as Booth"), which reuses the
-- brand's menu (tenant_items) and static QRIS (tenants.qris_payload).
--
-- 1. tenants.social_handle   optional Instagram / X handle or portfolio link
--                            shown with the brand. NULL when not set.
-- ============================================================================

BEGIN;

ALTER TABLE public.tenants
    ADD COLUMN IF NOT EXISTS social_handle TEXT;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conname = 'chk_tenants_social_handle' AND conrelid = 'public.tenants'::regclass
    ) THEN
        ALTER TABLE public.tenants
            ADD CONSTRAINT chk_tenants_social_handle
            CHECK (
                social_handle IS NULL
                OR char_length(btrim(social_handle)) BETWEEN 1 AND 120
            );
    END IF;
END
$$;

COMMIT;
