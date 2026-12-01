-- ============================================================================
-- RallyPOS Migration 002 - Phase 2 modular user types & role assignments
--
--   users.is_merchant / users.is_admin  ->  user_role_assignments
--                                           (global 'merchant' / 'organizer')
--   every user                          ->  global 'buyer' assignment
--   ticket_uids.role_type (free text)   ->  FK to user_types.code
--                                           ('seller' -> 'merchant', ...)
--   CHECK chk_merchant_mode_requires_merchant -> deferred constraint trigger
--
-- Safe for an existing Phase 1 database (migration 001 applied):
--   * Runs in ONE transaction. Any failed check raises an exception and rolls
--     everything back, leaving the database exactly as it was.
--   * Refuses to run twice (aborts if public.user_types already exists).
--   * Refuses to guess: ticket role values it cannot map abort the migration.
--   * Verifies, per user, that no merchant/organizer privilege was lost or
--     invented before dropping users.is_merchant / users.is_admin.
--
-- Take a backup first (pg_dump) - this migration drops two columns.
-- Stop the API server first: the old code reads users.is_merchant/is_admin.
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
    IF to_regclass('public.user_types') IS NOT NULL THEN
        RAISE EXCEPTION 'Migration 002 has already been applied (public.user_types exists). Nothing to do.';
    END IF;

    IF to_regclass('public.tenant_events') IS NULL THEN
        RAISE EXCEPTION 'Apply migration 001 first (public.tenant_events does not exist).';
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'users' AND column_name = 'is_merchant'
    ) OR NOT EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'users' AND column_name = 'is_admin'
    ) THEN
        RAISE EXCEPTION 'public.users has no is_merchant / is_admin columns; there is nothing to backfill roles from.';
    END IF;
END
$$;

-- No sign-ups, check-ins or ticket imports may slip in between the snapshot
-- below and the column drop. Reads are blocked only for the few milliseconds
-- the migration takes.
LOCK TABLE public.users, public.ticket_uids IN ACCESS EXCLUSIVE MODE;

-- Snapshot legacy privileges for the post-migration verification step.
CREATE TEMP TABLE _m002_legacy_users ON COMMIT DROP AS
SELECT id, is_merchant, is_admin, active_view_mode
FROM public.users;

CREATE TEMP TABLE _m002_expected ON COMMIT DROP AS
SELECT
    (SELECT COUNT(*) FROM public.users)                       AS user_rows,
    (SELECT COUNT(*) FROM public.users WHERE is_merchant)     AS merchant_users,
    (SELECT COUNT(*) FROM public.users WHERE is_admin)        AS organizer_users,
    (SELECT COUNT(*) FROM public.ticket_uids)                 AS ticket_rows;

-- ----------------------------------------------------------------------------
-- 1. ROLE CATALOG (public.user_types)
-- ----------------------------------------------------------------------------
CREATE TABLE public.user_types (
    code TEXT PRIMARY KEY
        CHECK (code ~ '^[a-z][a-z0-9_]*$'),
    display_name TEXT NOT NULL
        CHECK (char_length(btrim(display_name)) > 0),
    description TEXT NOT NULL DEFAULT '',
    is_system BOOLEAN NOT NULL DEFAULT FALSE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

INSERT INTO public.user_types (code, display_name, description, is_system) VALUES
    ('buyer', 'Buyer', 'Event attendee: collects stamps and buys from booths.', TRUE),
    ('merchant', 'Merchant', 'Booth operator: runs a brand and its POS terminal.', TRUE),
    ('organizer', 'Organizer', 'Event organizer: full Command Center access.', TRUE),
    ('staff', 'Staff', 'Event crew: scoped to the events they are assigned to.', TRUE);

-- ----------------------------------------------------------------------------
-- 2. ROLE ASSIGNMENTS (public.user_role_assignments)
-- ----------------------------------------------------------------------------
CREATE TABLE public.user_role_assignments (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID NOT NULL REFERENCES public.users (id) ON DELETE CASCADE,
    user_type_code TEXT NOT NULL REFERENCES public.user_types (code) ON DELETE RESTRICT,
    event_id UUID REFERENCES public.events (id) ON DELETE CASCADE,
    granted_by_user_id UUID REFERENCES public.users (id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX uq_user_role_assignments_global
    ON public.user_role_assignments (user_id, user_type_code)
    WHERE event_id IS NULL;
CREATE UNIQUE INDEX uq_user_role_assignments_event
    ON public.user_role_assignments (user_id, user_type_code, event_id)
    WHERE event_id IS NOT NULL;
CREATE INDEX idx_user_role_assignments_type
    ON public.user_role_assignments (user_type_code, event_id);
CREATE INDEX idx_user_role_assignments_event
    ON public.user_role_assignments (event_id)
    WHERE event_id IS NOT NULL;

-- Everyone keeps attendee access; legacy flags become global roles. The user's
-- own created_at is kept so "role held since" stays meaningful.
-- (event_id / granted_by_user_id default to NULL: global, system-granted.)
INSERT INTO public.user_role_assignments (user_id, user_type_code, created_at)
SELECT id, 'buyer', created_at FROM public.users
UNION ALL
SELECT id, 'merchant', created_at FROM public.users WHERE is_merchant
UNION ALL
SELECT id, 'organizer', created_at FROM public.users WHERE is_admin;

-- ----------------------------------------------------------------------------
-- 3. NORMALIZE ticket_uids.role_type -> user_types.code
-- ----------------------------------------------------------------------------
-- Drop the old CHECK (role_type IN ('buyer', 'merchant')) whatever its name.
DO $$
DECLARE
    c RECORD;
BEGIN
    FOR c IN
        SELECT conname FROM pg_constraint
        WHERE conrelid = 'public.ticket_uids'::regclass
          AND contype = 'c'
          AND pg_get_constraintdef(oid) ILIKE '%role_type%'
    LOOP
        EXECUTE format('ALTER TABLE public.ticket_uids DROP CONSTRAINT %I', c.conname);
    END LOOP;
END
$$;

CREATE TEMP TABLE _m002_role_map (legacy TEXT PRIMARY KEY, code TEXT NOT NULL) ON COMMIT DROP;
INSERT INTO _m002_role_map (legacy, code) VALUES
    ('buyer', 'buyer'),
    ('attendee', 'buyer'),
    ('visitor', 'buyer'),
    ('guest', 'buyer'),
    ('merchant', 'merchant'),
    ('seller', 'merchant'),
    ('vendor', 'merchant'),
    ('booth', 'merchant'),
    ('tenant', 'merchant'),
    ('organizer', 'organizer'),
    ('organiser', 'organizer'),
    ('admin', 'organizer'),
    ('staff', 'staff'),
    ('crew', 'staff');

CREATE TEMP TABLE _m002_ticket_remaps ON COMMIT DROP AS
SELECT t.id, t.role_type AS legacy_value, m.code AS new_value
FROM public.ticket_uids t
JOIN _m002_role_map m ON m.legacy = LOWER(btrim(t.role_type))
WHERE t.role_type <> m.code;

UPDATE public.ticket_uids t
SET role_type = r.new_value
FROM _m002_ticket_remaps r
WHERE t.id = r.id;

DO $$
DECLARE
    unknown TEXT;
BEGIN
    SELECT string_agg(DISTINCT format('%L', t.role_type), ', ')
    INTO unknown
    FROM public.ticket_uids t
    LEFT JOIN public.user_types ut ON ut.code = t.role_type
    WHERE ut.code IS NULL;

    IF unknown IS NOT NULL THEN
        RAISE EXCEPTION 'ticket_uids.role_type has values that do not map to a user type: %. Fix or delete those tickets, then re-run.', unknown;
    END IF;
END
$$;

ALTER TABLE public.ticket_uids
    ADD CONSTRAINT ticket_uids_role_type_fkey
    FOREIGN KEY (role_type) REFERENCES public.user_types (code) ON DELETE RESTRICT;

-- ----------------------------------------------------------------------------
-- 4. VERIFY, THEN DROP THE LEGACY ROLE COLUMNS
-- ----------------------------------------------------------------------------
DO $$
DECLARE
    exp RECORD;
    v_buyer_rows BIGINT;
    v_merchant_rows BIGINT;
    v_organizer_rows BIGINT;
    v_lost BIGINT;
    v_invented BIGINT;
    v_merchant_mode_without_role BIGINT;
BEGIN
    SELECT * INTO exp FROM _m002_expected;

    SELECT
        COUNT(*) FILTER (WHERE user_type_code = 'buyer'),
        COUNT(*) FILTER (WHERE user_type_code = 'merchant'),
        COUNT(*) FILTER (WHERE user_type_code = 'organizer')
    INTO v_buyer_rows, v_merchant_rows, v_organizer_rows
    FROM public.user_role_assignments
    WHERE event_id IS NULL;

    IF (SELECT COUNT(*) FROM public.users) <> exp.user_rows THEN
        RAISE EXCEPTION 'Verification failed: users row count changed during migration';
    END IF;

    IF v_buyer_rows <> exp.user_rows THEN
        RAISE EXCEPTION 'Verification failed: % users but % buyer assignments', exp.user_rows, v_buyer_rows;
    END IF;

    IF v_merchant_rows <> exp.merchant_users OR v_organizer_rows <> exp.organizer_users THEN
        RAISE EXCEPTION 'Verification failed: expected % merchant / % organizer assignments, got % / %',
            exp.merchant_users, exp.organizer_users, v_merchant_rows, v_organizer_rows;
    END IF;

    -- Privileges held before but missing now (per user, not just totals).
    SELECT COUNT(*) INTO v_lost
    FROM (
        SELECT id, 'merchant' AS code FROM _m002_legacy_users WHERE is_merchant
        UNION ALL
        SELECT id, 'organizer' FROM _m002_legacy_users WHERE is_admin
        EXCEPT
        SELECT user_id, user_type_code FROM public.user_role_assignments
        WHERE event_id IS NULL AND user_type_code IN ('merchant', 'organizer')
    ) lost;
    IF v_lost > 0 THEN
        RAISE EXCEPTION 'Verification failed: % merchant/organizer privileges would be lost', v_lost;
    END IF;

    -- Privileges that did not exist before (nobody may be silently promoted).
    SELECT COUNT(*) INTO v_invented
    FROM (
        SELECT user_id, user_type_code FROM public.user_role_assignments
        WHERE event_id IS NULL AND user_type_code IN ('merchant', 'organizer')
        EXCEPT
        (
            SELECT id, 'merchant' FROM _m002_legacy_users WHERE is_merchant
            UNION ALL
            SELECT id, 'organizer' FROM _m002_legacy_users WHERE is_admin
        )
    ) invented;
    IF v_invented > 0 THEN
        RAISE EXCEPTION 'Verification failed: % unexpected merchant/organizer grants', v_invented;
    END IF;

    SELECT COUNT(*) INTO v_merchant_mode_without_role
    FROM _m002_legacy_users l
    WHERE l.active_view_mode = 'merchant'
      AND NOT EXISTS (
          SELECT 1 FROM public.user_role_assignments ura
          WHERE ura.user_id = l.id AND ura.user_type_code = 'merchant' AND ura.event_id IS NULL
      );
    IF v_merchant_mode_without_role > 0 THEN
        RAISE EXCEPTION 'Verification failed: % users in merchant view mode have no merchant role',
            v_merchant_mode_without_role;
    END IF;

    IF (SELECT COUNT(*) FROM public.ticket_uids) <> exp.ticket_rows THEN
        RAISE EXCEPTION 'Verification failed: ticket_uids row count changed during migration';
    END IF;

    RAISE NOTICE 'Migration 002 verified: % users, % buyer / % merchant / % organizer role assignments, % tickets (% legacy role values remapped)',
        exp.user_rows, v_buyer_rows, v_merchant_rows, v_organizer_rows,
        exp.ticket_rows, (SELECT COUNT(*) FROM _m002_ticket_remaps);
END
$$;

ALTER TABLE public.users DROP CONSTRAINT IF EXISTS chk_merchant_mode_requires_merchant;
ALTER TABLE public.users DROP COLUMN is_merchant;
ALTER TABLE public.users DROP COLUMN is_admin;

-- ----------------------------------------------------------------------------
-- 5. MERCHANT VIEW MODE REQUIRES A GLOBAL MERCHANT ROLE (replaces the CHECK)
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

COMMIT;
