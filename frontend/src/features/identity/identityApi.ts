// ============================================================================
// Domain A (Identity & Access): /api/auth client.
//
// Sign-in (password, demo presets, KYUUCON SSO), the session, the account
// (display name, privacy, photo, password) and the Visitor/Tenant view mode.
// Every call falls back to the Demo Mode store with the server's rules.
// ============================================================================

import { USER_IDS } from '../../db/seed';
import { httpUrlOrNull } from '../../lib/safeUrl';
import {
  DISPLAY_NAME_TAKEN,
  localDisplayNameAvailability,
  normalizeDisplayName,
  type DisplayNameAvailability,
} from './accountSettings';
import {
  emailForNewKyuuconAccount,
  encodeDemoOnboardingToken,
  KYUUCON_PASSWORD_SENTINEL,
  readOnboardingClaims,
  resolveDemoKyuuconAccount,
  type DemoKyuuconAccount,
  type KyuuconSsoConfig,
} from './kyuuconSso';
import { BUYER, grantRole, isMerchant } from './roles';
import {
  clearSession,
  getAuthToken,
  getLocalSessionUserId,
  resolveCurrentLocalUserId,
  setAuthToken,
  setLocalSessionUserId,
  storeSession,
  getBrowserSecret,
} from '../../services/api/authStorage';
import { ApiHttpError, requestWithFallback } from '../../services/api/http';
import { cleanImageUrl } from '../../services/api/imageInput';
import { createUuid, hydrateUser, loadLocalDataset, mutateLocalDataset } from '../../services/api/localStore';
import type { DemoSeedDataset, User, UserRecord, ViewMode } from '../../types/types';

// ----------------------------------------------------------------------------
// Contracts
// ----------------------------------------------------------------------------

export interface AuthResponse {
  token: string;
  user: User;
}

export type DemoPresetRole = 'fresh_buyer' | 'active_buyer' | 'merchant' | 'admin';

/** Phase 15 Demo Mode: the simulated KYUUCON modal's outcome. */
export type DemoKyuuconSignInResult =
  | { kind: 'session'; auth: AuthResponse; linked: boolean }
  | { kind: 'onboarding'; onboardingToken: string };

export interface UpdateProfileRequest {
  username?: string;
  anonymous_leaderboard?: boolean;
  /** Phase 6: 1:1 photo data URL / link; null removes it. Omitted = unchanged. */
  avatar_url?: string | null;
}

export interface ChangePasswordRequest {
  current_password: string;
  new_password: string;
}

export const DEMO_PASSWORD_CHANGE_MESSAGE =
  'Password changes need Synced mode. Demo Mode accounts have no real password.';

/** The same text whether the email or the password is wrong, like the server. */
const LOGIN_FAILED_MESSAGE = 'Incorrect email or password.';
const EMAIL_TAKEN_MESSAGE = 'An account with this email already exists.';
const KYUUCON_TICKET_INVALID_MESSAGE = 'This sign-in link has expired or was already used. Please sign in again.';
const KYUUCON_ONBOARDING_EXPIRED_MESSAGE = 'Your KYUUCON sign-in expired. Please continue with KYUUCON again.';
const KYUUCON_ALREADY_REGISTERED_MESSAGE =
  'This KYUUCON account already has a RallyPOS account. Continue with KYUUCON to sign in.';

const DEMO_EXPLORER = {
  email: 'demo.explorer@rallypos.id',
  username: 'DemoExplorer',
  password_hash: 'DEMO_HASH_EXPLORER',
} as const;

const DEMO_PRESET_USER_IDS: Record<Exclude<DemoPresetRole, 'fresh_buyer'>, string> = {
  active_buyer: USER_IDS.BUYER_01,
  merchant: USER_IDS.MERCHANT_01,
  admin: USER_IDS.ADMIN,
};

// ----------------------------------------------------------------------------
// Demo Mode helpers
// ----------------------------------------------------------------------------

/** A Demo Mode session for a stored user (and remember it as signed in). */
function localSession(ds: Pick<DemoSeedDataset, 'user_role_assignments'>, record: UserRecord): AuthResponse {
  setLocalSessionUserId(record.id);
  return { token: `local-jwt-${record.id}`, user: hydrateUser(ds, record) };
}

/** Demo Mode twin of users_repo.insert_visitor(): a new account with the buyer role. */
function addLocalVisitor(
  prev: DemoSeedDataset,
  fields: Pick<UserRecord, 'email' | 'username' | 'password_hash'> & Partial<Pick<UserRecord, 'kyuucon_sub'>>
): { next: DemoSeedDataset; record: UserRecord } {
  const nowIso = new Date().toISOString();
  const record: UserRecord = {
    id: createUuid(),
    ...fields,
    active_view_mode: 'buyer',
    lifetime_actual_spent_idr: 0,
    lifetime_sales_idr: 0,
    events_count: 0,
    earned_badges: [],
    created_at: nowIso,
    updated_at: nowIso,
  };
  const next: DemoSeedDataset = {
    ...prev,
    users: [...prev.users, record],
    user_role_assignments: grantRole(prev.user_role_assignments, {
      userId: record.id,
      role: BUYER,
      createdAt: nowIso,
      createId: createUuid,
    }),
  };
  return { next, record };
}

/** Replace one stored user (the signed-in one unless `userId` is given). */
function updateLocalUser(
  prev: DemoSeedDataset,
  userId: string | undefined,
  update: (record: UserRecord) => UserRecord
): { next: DemoSeedDataset; result: { user: User } } {
  const targetId = resolveCurrentLocalUserId(userId);
  let updated: UserRecord | null = null;
  const users = prev.users.map((u) => {
    if (u.id !== targetId) return u;
    updated = update(u);
    return updated;
  });
  if (!updated) {
    throw new Error('User not found.');
  }
  return { next: { ...prev, users }, result: { user: hydrateUser(prev, updated) } };
}

function signInDemoPreset(prev: DemoSeedDataset, preset: DemoPresetRole): { next: DemoSeedDataset; result: AuthResponse } {
  if (preset === 'fresh_buyer') {
    const existing = prev.users.find((u) => u.email === DEMO_EXPLORER.email);
    if (existing) return { next: prev, result: localSession(prev, existing) };
    const { next, record } = addLocalVisitor(prev, DEMO_EXPLORER);
    return { next, result: localSession(next, record) };
  }
  const user = prev.users.find((u) => u.id === DEMO_PRESET_USER_IDS[preset]);
  if (!user) {
    throw new Error('Demo account could not be found. Try resetting demo state.');
  }
  return { next: prev, result: localSession(prev, user) };
}

function remember(res: AuthResponse): AuthResponse {
  storeSession(res);
  return res;
}

// ----------------------------------------------------------------------------
// API
// ----------------------------------------------------------------------------

export const identityApi = {
  async login(payload: { email: string; password: string }): Promise<AuthResponse> {
    const normalizedEmail = payload.email.trim().toLowerCase();
    const res = await requestWithFallback<AuthResponse>(
      '/api/auth/login',
      {
        method: 'POST',
        body: JSON.stringify({ email: normalizedEmail, password: payload.password }),
      },
      () => {
        const dataset = loadLocalDataset();
        const matched = dataset.users.find((u) => u.email.toLowerCase() === normalizedEmail);
        const passwordOk =
          matched?.password_hash.startsWith('DEMO_HASH_') || matched?.password_hash === `DEMO_PW_${payload.password}`;
        if (!matched || !passwordOk) {
          throw new Error(LOGIN_FAILED_MESSAGE);
        }
        if (payload.password.length < 1) {
          throw new Error('Please enter your password.');
        }
        return localSession(dataset, matched);
      }
    );
    return remember(res);
  },

  /**
   * GET /api/auth/display-name-available (Phase 14 live sign-up check).
   * Returns only {available, reason}. Demo Mode checks the local users. Pass an
   * AbortSignal to cancel stale checks; an aborted check rejects with AbortError.
   */
  async checkDisplayNameAvailable(
    name: string,
    options: { signal?: AbortSignal } = {}
  ): Promise<DisplayNameAvailability> {
    return requestWithFallback<DisplayNameAvailability>(
      `/api/auth/display-name-available?name=${encodeURIComponent(name)}`,
      { method: 'GET', signal: options.signal },
      () => localDisplayNameAvailability(name, loadLocalDataset().users)
    );
  },

  async register(payload: { email: string; username: string; password: string }): Promise<AuthResponse> {
    const normalizedEmail = payload.email.trim().toLowerCase();
    const cleanUsername = normalizeDisplayName(payload.username);

    const res = await requestWithFallback<AuthResponse>(
      '/api/auth/register',
      {
        method: 'POST',
        body: JSON.stringify({ email: normalizedEmail, username: cleanUsername, password: payload.password }),
      },
      () =>
        mutateLocalDataset((prev) => {
          if (prev.users.some((u) => u.email.toLowerCase() === normalizedEmail)) {
            throw new Error(EMAIL_TAKEN_MESSAGE);
          }
          if (!localDisplayNameAvailability(cleanUsername, prev.users).available) {
            throw new ApiHttpError(DISPLAY_NAME_TAKEN, 409);
          }
          const { next, record } = addLocalVisitor(prev, {
            email: normalizedEmail,
            username: cleanUsername,
            password_hash: `DEMO_PW_${payload.password}`,
          });
          return { next, result: localSession(next, record) };
        })
    );
    return remember(res);
  },

  async loginDemo(preset: DemoPresetRole = 'fresh_buyer'): Promise<AuthResponse> {
    const res = await requestWithFallback<AuthResponse>(
      '/api/auth/demo',
      { method: 'POST', body: JSON.stringify({ preset }) },
      () => mutateLocalDataset((prev) => signInDemoPreset(prev, preset))
    );
    return remember(res);
  },

  async getSession(): Promise<{ user: User | null }> {
    const token = getAuthToken();
    const localId = getLocalSessionUserId();
    if (!token && !localId) {
      return { user: null };
    }

    return requestWithFallback<{ user: User | null }>('/api/auth/me', { method: 'GET' }, () => {
      const dataset = loadLocalDataset();
      const record = localId ? dataset.users.find((u) => u.id === localId) : undefined;
      return { user: record ? hydrateUser(dataset, record) : null };
    });
  },

  async logout(): Promise<{ ok: boolean }> {
    try {
      return await requestWithFallback<{ ok: boolean }>('/api/auth/logout', { method: 'POST' }, () => ({
        ok: true,
      }));
    } finally {
      clearSession();
    }
  },

  async switchViewMode(mode: ViewMode, userId?: string): Promise<{ user: User }> {
    return requestWithFallback<{ user: User }>(
      '/api/auth/view-mode',
      { method: 'PATCH', body: JSON.stringify({ active_view_mode: mode }) },
      () =>
        mutateLocalDataset((prev) =>
          updateLocalUser(prev, userId, (u) => {
            if (mode === 'merchant' && !isMerchant(hydrateUser(prev, u))) {
              throw new ApiHttpError('Unlock a Tenant booth first.', 403);
            }
            return { ...u, active_view_mode: mode, updated_at: new Date().toISOString() };
          })
        )
    );
  },

  /** PATCH /api/auth/me: display name, leaderboard privacy and/or photo. Demo Mode updates the local store. */
  async updateProfile(payload: UpdateProfileRequest, userId?: string): Promise<{ user: User }> {
    const body: UpdateProfileRequest = {};
    if (payload.username !== undefined) body.username = normalizeDisplayName(payload.username);
    if (payload.anonymous_leaderboard !== undefined) {
      body.anonymous_leaderboard = payload.anonymous_leaderboard;
    }
    if (payload.avatar_url !== undefined) body.avatar_url = cleanImageUrl(payload.avatar_url);
    if (body.username === undefined && body.anonymous_leaderboard === undefined && body.avatar_url === undefined) {
      throw new Error('Nothing to update.');
    }

    return requestWithFallback<{ user: User }>('/api/auth/me', { method: 'PATCH', body: JSON.stringify(body) }, () =>
      mutateLocalDataset((prev) => {
        const nextName = body.username;
        if (
          nextName !== undefined &&
          !localDisplayNameAvailability(nextName, prev.users, resolveCurrentLocalUserId(userId)).available
        ) {
          throw new ApiHttpError(DISPLAY_NAME_TAKEN, 409);
        }
        return updateLocalUser(prev, userId, (u) => ({
          ...u,
          ...(nextName !== undefined ? { username: nextName } : {}),
          ...(body.anonymous_leaderboard !== undefined ? { anonymous_leaderboard: body.anonymous_leaderboard } : {}),
          ...(body.avatar_url !== undefined ? { avatar_url: body.avatar_url } : {}),
          updated_at: new Date().toISOString(),
        }));
      })
    );
  },

  /**
   * POST /api/auth/change-password. Demo Mode keeps no real credentials, so it
   * refuses with a clear message instead of pretending to change anything.
   */
  async changePassword(payload: ChangePasswordRequest): Promise<{ ok: boolean }> {
    const response = await requestWithFallback<{ ok: boolean; token?: string }>(
      '/api/auth/change-password',
      { method: 'POST', body: JSON.stringify(payload) },
      () => {
        throw new ApiHttpError(DEMO_PASSWORD_CHANGE_MESSAGE, 409);
      }
    );
    // The server signs out every session issued before the change, including
    // this one, and returns a fresh token for this device.
    if (response.token) {
      setAuthToken(response.token);
    }
    return { ok: response.ok };
  },

  // --------------------------------------------------------------------------
  // PHASE 15: "CONTINUE WITH KYUUCON" SSO
  // --------------------------------------------------------------------------

  /** Show the KYUUCON button? Demo Mode (no backend) uses the simulated modal. */
  async getKyuuconSsoConfig(): Promise<KyuuconSsoConfig> {
    try {
      return await requestWithFallback<KyuuconSsoConfig>('/api/auth/kyuucon/config', { method: 'GET' }, () => ({
        enabled: true,
        mode: 'demo',
      }));
    } catch {
      return { enabled: false, mode: 'live' };
    }
  },

  /** Start the OAuth + PKCE flow server-side. Returns KYUUCON's sign-in page to navigate to. */
  async startKyuuconSignIn(redirectPath: string): Promise<string> {
    const res = await requestWithFallback<{ authorize_url: string }>(
      '/api/auth/kyuucon/start',
      { method: 'POST', body: JSON.stringify({ browser_secret: getBrowserSecret(), redirect: redirectPath }) },
      () => {
        throw new ApiHttpError('KYUUCON sign-in needs a connection to RallyPOS. Please try again.', 503);
      }
    );
    const url = httpUrlOrNull(res.authorize_url);
    if (!url) throw new Error('KYUUCON sign-in failed. Please try again.');
    return url;
  },

  /** Redeem the callback's single-use login ticket for a RallyPOS session. */
  async redeemKyuuconLoginTicket(loginTicket: string): Promise<AuthResponse> {
    const res = await requestWithFallback<AuthResponse>(
      '/api/auth/kyuucon/session',
      { method: 'POST', body: JSON.stringify({ login_ticket: loginTicket, browser_secret: getBrowserSecret() }) },
      () => {
        throw new ApiHttpError(KYUUCON_TICKET_INVALID_MESSAGE, 401);
      }
    );
    return remember(res);
  },

  /** 1-step onboarding: unique display name -> new Visitor account bound to KYUUCON. */
  async completeKyuuconSignIn(onboardingToken: string, displayName: string): Promise<AuthResponse> {
    const cleanName = normalizeDisplayName(displayName);
    const res = await requestWithFallback<AuthResponse>(
      '/api/auth/kyuucon/complete',
      {
        method: 'POST',
        body: JSON.stringify({
          onboarding_token: onboardingToken,
          display_name: cleanName,
          browser_secret: getBrowserSecret(),
        }),
      },
      () =>
        mutateLocalDataset((prev) => {
          const claims = onboardingToken.startsWith('demo.') ? readOnboardingClaims(onboardingToken) : null;
          if (!claims || (claims.exp !== null && claims.exp * 1000 < Date.now())) {
            throw new ApiHttpError(KYUUCON_ONBOARDING_EXPIRED_MESSAGE, 401);
          }
          if (prev.users.some((u) => u.kyuucon_sub === claims.sub)) {
            throw new ApiHttpError(KYUUCON_ALREADY_REGISTERED_MESSAGE, 409);
          }
          if (!localDisplayNameAvailability(cleanName, prev.users).available) {
            throw new ApiHttpError(DISPLAY_NAME_TAKEN, 409);
          }
          const { next, record } = addLocalVisitor(prev, {
            email: emailForNewKyuuconAccount(prev.users, claims),
            username: cleanName,
            password_hash: KYUUCON_PASSWORD_SENTINEL,
            kyuucon_sub: claims.sub,
          });
          return { next, result: { token: `local-jwt-${record.id}`, user: hydrateUser(next, record) } };
        })
    );
    return remember(res);
  },

  /**
   * Demo Mode only: the simulated KYUUCON modal's choice, resolved with the
   * server's rules (sub first; link a verified email; else onboarding).
   */
  demoKyuuconSignIn(account: DemoKyuuconAccount): DemoKyuuconSignInResult {
    return mutateLocalDataset<DemoKyuuconSignInResult>((prev) => {
      const resolution = resolveDemoKyuuconAccount(prev.users, account);
      if (resolution.kind === 'onboarding') {
        return {
          next: prev,
          result: { kind: 'onboarding' as const, onboardingToken: encodeDemoOnboardingToken(account) },
        };
      }
      const users = resolution.linkSub
        ? prev.users.map((u) =>
            u.id === resolution.userId
              ? {
                  ...u,
                  kyuucon_sub: account.sub,
                  password_hash: KYUUCON_PASSWORD_SENTINEL,
                  updated_at: new Date().toISOString(),
                }
              : u
          )
        : prev.users;
      const next = { ...prev, users };
      const record = users.find((u) => u.id === resolution.userId) as UserRecord;
      const auth = remember({ token: `local-jwt-${record.id}`, user: hydrateUser(next, record) });
      return { next, result: { kind: 'session' as const, auth, linked: resolution.linkSub } };
    });
  },
};
