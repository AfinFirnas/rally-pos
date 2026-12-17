-- ============================================================================
-- RallyPOS Migration 013 - Phase 15: "Continue with KYUUCON" SSO
--
-- KYUUCON 2026 SSO (OAuth 2.0 + OpenID Connect, Authorization Code + PKCE S256).
--
--   public.users.kyuucon_sub   TEXT UNIQUE (nullable)
--       The KYUUCON account id (`sub`, e.g. "ks_..."). A KYUUCON sign-in is
--       matched to a RallyPOS account by this value ONLY, never by email.
--       SSO-only accounts store the sentinel password_hash 'OAUTH_KYUUCON':
--       they have no local password (verify_password never accepts it and
--       "Change Password" is hidden for them).
--
--   public.oauth_states
--       Short-lived (5 minute), single-use CSRF `state` + PKCE `code_verifier`
--       (+ OIDC `nonce`) for one in-flight sign-in. The callback deletes the
--       row it uses, so a replayed or forged `state` is rejected.
--
-- Safe for an existing database (migration 012 applied):
--   * Runs in ONE transaction; idempotent (IF NOT EXISTS everywhere).
--     Re-running it is a no-op.
--   * Adds a nullable column: no table rewrite, existing accounts unchanged.
-- ============================================================================

BEGIN;

SET LOCAL lock_timeout = '10s';

ALTER TABLE public.users
    ADD COLUMN IF NOT EXISTS kyuucon_sub TEXT;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conname = 'users_kyuucon_sub_format'
          AND conrelid = 'public.users'::regclass
    ) THEN
        ALTER TABLE public.users
            ADD CONSTRAINT users_kyuucon_sub_format
            CHECK (kyuucon_sub IS NULL OR char_length(kyuucon_sub) BETWEEN 1 AND 255);
    END IF;
END
$$;

-- UNIQUE but nullable: any number of accounts without a KYUUCON link.
CREATE UNIQUE INDEX IF NOT EXISTS idx_users_kyuucon_sub
    ON public.users (kyuucon_sub)
    WHERE kyuucon_sub IS NOT NULL;

CREATE TABLE IF NOT EXISTS public.oauth_states (
    state TEXT PRIMARY KEY
        CHECK (char_length(state) BETWEEN 32 AND 128),
    provider TEXT NOT NULL DEFAULT 'kyuucon'
        CHECK (provider IN ('kyuucon')),
    code_verifier TEXT NOT NULL
        CHECK (char_length(code_verifier) BETWEEN 43 AND 128),
    nonce TEXT NOT NULL
        CHECK (char_length(nonce) BETWEEN 16 AND 128),
    -- Same-app path to open after sign-in ("/events", "/claim/<token>", ...).
    redirect_to TEXT NOT NULL DEFAULT '/events'
        CHECK (char_length(redirect_to) BETWEEN 1 AND 512 AND redirect_to LIKE '/%'),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    expires_at TIMESTAMPTZ NOT NULL DEFAULT (NOW() + INTERVAL '5 minutes')
);

CREATE INDEX IF NOT EXISTS idx_oauth_states_expires_at
    ON public.oauth_states (expires_at);

COMMIT;
