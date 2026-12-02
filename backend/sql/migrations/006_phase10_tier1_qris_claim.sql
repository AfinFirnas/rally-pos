-- ============================================================================
-- Migration 006: Phase 10 Tier 1 — Dynamic QRIS + Walk-Up Claim Receipts
--
-- Apply AFTER 005 on an existing database (fresh installs get the same shape
-- from sql/schema.sql). Idempotent: safe to run more than once.
--
--   psql -U postgres -d rallypos -f sql\migrations\006_phase10_tier1_qris_claim.sql
--
-- 1. tenants.qris_payload   the brand's STATIC EMVCo QRIS string. The POS turns
--                           it into a dynamic code (Tag 01 = 12, Tag 54 = cart
--                           total) on the device. The uploaded QRIS image stays
--                           device-local and remains the fallback.
-- 2. Walk-up sales          transactions.participant_id may be NULL until the
--                           buyer scans the single-use Claim Receipt QR:
--                             claim_token       URL-safe secret (partial unique index)
--                             claim_expires_at  3 minutes after the sale / re-issue
--                             claimed_at        when a visitor bound the order
-- ============================================================================

BEGIN;

-- ----------------------------------------------------------------------------
-- 1. Static QRIS payload per brand (one QRIS account per merchant brand,
--    reused at every event booth, same scope as the uploaded QRIS image)
-- ----------------------------------------------------------------------------
ALTER TABLE public.tenants
    ADD COLUMN IF NOT EXISTS qris_payload TEXT;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conname = 'chk_tenants_qris_payload' AND conrelid = 'public.tenants'::regclass
    ) THEN
        ALTER TABLE public.tenants
            ADD CONSTRAINT chk_tenants_qris_payload
            CHECK (
                qris_payload IS NULL
                OR (char_length(qris_payload) BETWEEN 12 AND 512 AND qris_payload LIKE '000201%')
            );
    END IF;
END;
$$;

-- ----------------------------------------------------------------------------
-- 2. Walk-up sales + single-use claim tokens
-- ----------------------------------------------------------------------------
ALTER TABLE public.transactions
    ALTER COLUMN participant_id DROP NOT NULL;

ALTER TABLE public.transactions
    ADD COLUMN IF NOT EXISTS claim_token TEXT,
    ADD COLUMN IF NOT EXISTS claim_expires_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS claimed_at TIMESTAMPTZ;

-- Unique among issued tokens only; regular sales carry no token.
CREATE UNIQUE INDEX IF NOT EXISTS uq_transactions_claim_token
    ON public.transactions (claim_token)
    WHERE claim_token IS NOT NULL;

DO $$
BEGIN
    -- A sale without a visitor must be claimable (it carries a token + expiry).
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conname = 'chk_transactions_walkup_claimable' AND conrelid = 'public.transactions'::regclass
    ) THEN
        ALTER TABLE public.transactions
            ADD CONSTRAINT chk_transactions_walkup_claimable
            CHECK (
                participant_id IS NOT NULL
                OR (claim_token IS NOT NULL AND claim_expires_at IS NOT NULL)
            );
    END IF;
    -- claimed_at only exists on a sale that has a visitor.
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conname = 'chk_transactions_claimed_has_visitor' AND conrelid = 'public.transactions'::regclass
    ) THEN
        ALTER TABLE public.transactions
            ADD CONSTRAINT chk_transactions_claimed_has_visitor
            CHECK (claimed_at IS NULL OR participant_id IS NOT NULL);
    END IF;
END;
$$;

-- ----------------------------------------------------------------------------
-- 3. Demo dataset parity: synthetic static QRIS (valid CRC-16) on the seeded
--    Kitsune Ink Studio brand (booth A-01). Matches only the fixed demo UUID,
--    so it is a no-op on any non-demo database.
-- ----------------------------------------------------------------------------
UPDATE public.tenants
SET qris_payload = '00020101021126620016ID.RALLYPOS.DEMO01189360000000000000010209RPDEMOA010303UMI51440014ID.CO.QRIS.WWW0215ID10250000000010303UMI5204594553033605802ID5918KITSUNE INK STUDIO6007JAKARTA61051011062070703A0163047A2D'
WHERE id = '31000000-0000-4000-8000-000000000001'
  AND brand_name = 'Kitsune Ink Studio'
  AND qris_payload IS NULL;

COMMIT;
