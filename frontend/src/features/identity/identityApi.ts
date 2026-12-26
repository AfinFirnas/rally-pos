// ============================================================================
// Domain A (Identity & Access): /api/auth client.
//
// Sign-in (password, demo presets, KYUUCON SSO), the session, the account
// (display name, privacy, photo, password) and the Visitor/Tenant view mode.
// Every call falls back to the Demo Mode store with the server's rules.
// ============================================================================

import { USER_IDS } from '../../db/seed';
import { storedCashierLock, type CashierLock } from '../cashier/cashierLock';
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
  isEmailTaken,
  KYUUCON_PASSWORD_SENTINEL,
  readOnboardingClaims,
  resolveDemoKyuuconAccount,
  type DemoKyuuconAccount,
  type KyuuconSsoConfig,
} from './kyuuconSso';
import {
  cancelDemoCode,
  demoCodeForSignIn,
  redeemDemoCode,
  redeemDemoResetCode,
  sendDemoCode,
  sendDemoResetCode,
  userIdOfDemoToken,
} from './demoEmailOtp';
import { demoPasswordMatches } from './demoPasswords';
import {
  isVerificationRequired,
  RESEND_COOLDOWN_SECONDS,
  toPendingVerification,
  verificationFromError,
  type PendingVerification,
  type VerificationRequired,
} from './emailVerification';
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
import { ApiHttpError, isRemoteApiConfigured, requestWithFallback } from '../../services/api/http';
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

/** Signed in, or the account first needs the code sent to its email. */
export type SignInOutcome =
  | { kind: 'session'; auth: AuthResponse }
  | { kind: 'verify'; pending: PendingVerification };

export type DemoPresetRole = 'fresh_buyer' | 'active_buyer' | 'merchant' | 'admin';

/** Phase 15 Demo Mode: the simulated KYUUCON modal's outcome. */
export type DemoKyuuconSignInResult =
  | { kind: 'session'; auth: AuthResponse; linked: boolean }
  | { kind: 'verify'; pending: PendingVerification }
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

export interface ForgotPasswordResult {
  /** The same whether the address has an account or not. */
  message: string;
  /** When another code may be asked for. */
  resendAtMs: number;
  /** Demo Mode only, and only for an address with an account. */
  demoCode?: string;
}

export interface ResetPasswordRequest {
  email: string;
  code: string;
  newPassword: string;
}

export const DEMO_PASSWORD_CHANGE_MESSAGE =
  'Password changes need Synced mode. Demo Mode accounts have no real password.';

/** The same text whether the email or the password is wrong, like the server. */
const LOGIN_FAILED_MESSAGE = 'Incorrect email or password.';
const RESET_CODE_SENT_MESSAGE = 'If an account exists for that email, we sent a 6-digit reset code.';
const PASSWORD_CHANGED_MESSAGE = 'Your password has been changed. Sign in with the new one.';
const RESET_NEEDS_CONNECTION_MESSAGE = 'Resetting a password needs a connection to RallyPOS. Please try again.';
const EMAIL_TAKEN_MESSAGE = 'An account with this email already exists.';
const SIGN_UP_ENDED_MESSAGE = 'This sign-up is no longer valid. Please register again.';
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
  fields: Pick<UserRecord, 'email' | 'username' | 'password_hash'> &
    Partial<Pick<UserRecord, 'kyuucon_sub' | 'email_verified_at'>>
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

/** An unreachable server is not Demo Mode: no real password changes on this device. */
function requireDemoMode(): void {
  if (isRemoteApiConfigured) throw new ApiHttpError(RESET_NEEDS_CONNECTION_MESSAGE, 503);
}

const demoUserByEmail = (users: readonly UserRecord[], email: string): UserRecord | null =>
  users.find((u) => u.email.toLowerCase() === email) ?? null;

const emailTakenError = () => new ApiHttpError(EMAIL_TAKEN_MESSAGE, 409, { code: 'EMAIL_TAKEN' });

/** A new sign-up replaces an unfinished one with the same address. */
function withoutUnfinishedSignUps(prev: DemoSeedDataset, email: string, exceptUserId?: string): DemoSeedDataset {
  if (isEmailTaken(prev.users, email)) throw emailTakenError();
  const gone = new Set(
    prev.users.filter((u) => u.email.toLowerCase() === email && u.id !== exceptUserId).map((u) => u.id)
  );
  if (gone.size === 0) return prev;
  return {
    ...prev,
    users: prev.users.filter((u) => !gone.has(u.id)),
    user_role_assignments: prev.user_role_assignments.filter((a) => !gone.has(a.user_id)),
  };
}

/** The account a code is for; it must still be waiting under that address. */
function waitingDemoUser(users: readonly UserRecord[], pending: PendingVerification): UserRecord {
  const userId = userIdOfDemoToken(pending.verificationToken);
  const user = users.find((u) => u.id === userId && u.email.toLowerCase() === pending.email);
  if (!user) throw new ApiHttpError(SIGN_UP_ENDED_MESSAGE, 409, { code: 'SIGN_UP_ENDED' });
  if (user.email_verified_at !== null) {
    throw new ApiHttpError('This email is already verified. Please sign in.', 409, { code: 'EMAIL_ALREADY_VERIFIED' });
  }
  return user;
}

/** Runs a sign-in; the server's "enter the code first" becomes an outcome. */
async function signIn(request: () => Promise<AuthResponse | VerificationRequired>): Promise<SignInOutcome> {
  try {
    const res = await request();
    return isVerificationRequired(res)
      ? { kind: 'verify', pending: toPendingVerification(res) }
      : { kind: 'session', auth: remember(res) };
  } catch (err) {
    const waiting = verificationFromError(err);
    if (!waiting) throw err;
    return { kind: 'verify', pending: toPendingVerification(waiting) };
  }
}

function remember(res: AuthResponse): AuthResponse {
  storeSession(res);
  return res;
}

// ----------------------------------------------------------------------------
// API
// ----------------------------------------------------------------------------

export const identityApi = {
  async login(payload: { email: string; password: string }): Promise<SignInOutcome> {
    const normalizedEmail = payload.email.trim().toLowerCase();
    return signIn(() =>
      requestWithFallback<AuthResponse | VerificationRequired>(
        '/api/auth/login',
        {
          method: 'POST',
          body: JSON.stringify({ email: normalizedEmail, password: payload.password }),
        },
        () => {
          const dataset = loadLocalDataset();
          const matched = dataset.users.find((u) => u.email.toLowerCase() === normalizedEmail);
          if (!matched || !demoPasswordMatches(matched.password_hash, payload.password)) {
            throw new Error(LOGIN_FAILED_MESSAGE);
          }
          return matched.email_verified_at === null
            ? demoCodeForSignIn(matched.id, matched.email)
            : localSession(dataset, matched);
        }
      )
    );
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

  /** The account exists afterwards, but only the emailed code opens it. */
  async register(payload: { email: string; username: string; password: string }): Promise<SignInOutcome> {
    const normalizedEmail = payload.email.trim().toLowerCase();
    const cleanUsername = normalizeDisplayName(payload.username);

    return signIn(() =>
      requestWithFallback<AuthResponse | VerificationRequired>(
        '/api/auth/register',
        {
          method: 'POST',
          body: JSON.stringify({ email: normalizedEmail, username: cleanUsername, password: payload.password }),
        },
        () =>
          mutateLocalDataset<VerificationRequired>((prev) => {
            const base = withoutUnfinishedSignUps(prev, normalizedEmail);
            if (!localDisplayNameAvailability(cleanUsername, base.users).available) {
              throw new ApiHttpError(DISPLAY_NAME_TAKEN, 409);
            }
            const { next, record } = addLocalVisitor(base, {
              email: normalizedEmail,
              username: cleanUsername,
              password_hash: `DEMO_PW_${payload.password}`,
              email_verified_at: null,
            });
            return { next, result: sendDemoCode(record.id, normalizedEmail) };
          })
      )
    );
  },

  /** POST /api/auth/verify-email-otp: the right code verifies the email and signs in. */
  async verifyEmailOtp(pending: PendingVerification, code: string): Promise<AuthResponse> {
    const res = await requestWithFallback<AuthResponse>(
      '/api/auth/verify-email-otp',
      {
        method: 'POST',
        body: JSON.stringify({ email: pending.email, otp: code, verification_token: pending.verificationToken }),
      },
      () =>
        mutateLocalDataset((prev) => {
          const user = waitingDemoUser(prev.users, pending);
          redeemDemoCode(user.id, code);
          const nowIso = new Date().toISOString();
          const verified: UserRecord = { ...user, email_verified_at: nowIso, updated_at: nowIso };
          const next = { ...prev, users: prev.users.map((u) => (u.id === user.id ? verified : u)) };
          return { next, result: localSession(next, verified) };
        })
    );
    return remember(res);
  },

  /** POST /api/auth/resend-email-otp, optionally to a corrected address. */
  async resendEmailOtp(pending: PendingVerification, newEmail?: string): Promise<PendingVerification> {
    const target = newEmail?.trim().toLowerCase() || pending.email;
    const res = await requestWithFallback<
      Pick<VerificationRequired, 'email' | 'resend_available_in_seconds' | 'demo_code'>
    >(
      '/api/auth/resend-email-otp',
      {
        method: 'POST',
        body: JSON.stringify({
          email: pending.email,
          verification_token: pending.verificationToken,
          ...(target === pending.email ? {} : { new_email: target }),
        }),
      },
      () =>
        mutateLocalDataset((prev) => {
          const user = waitingDemoUser(prev.users, pending);
          const base = withoutUnfinishedSignUps(prev, target, user.id);
          const result = sendDemoCode(user.id, target);
          return {
            next: { ...base, users: base.users.map((u) => (u.id === user.id ? { ...u, email: target } : u)) },
            result,
          };
        })
    );
    return {
      email: res.email,
      verificationToken: pending.verificationToken,
      codeSent: true,
      resendAtMs: Date.now() + res.resend_available_in_seconds * 1000,
      ...(res.demo_code ? { demoCode: res.demo_code } : {}),
    };
  },

  /** POST /api/auth/forgot-password: emails a code if the address has an account. */
  async forgotPassword(email: string): Promise<ForgotPasswordResult> {
    const address = email.trim().toLowerCase();
    const res = await requestWithFallback<{
      message: string;
      resend_available_in_seconds: number;
      demo_code?: string | null;
    }>('/api/auth/forgot-password', { method: 'POST', body: JSON.stringify({ email: address }) }, () => {
      requireDemoMode();
      const user = demoUserByEmail(loadLocalDataset().users, address);
      return {
        message: RESET_CODE_SENT_MESSAGE,
        resend_available_in_seconds: RESEND_COOLDOWN_SECONDS,
        demo_code: sendDemoResetCode(user?.id ?? null, address),
      };
    });
    return {
      message: res.message,
      resendAtMs: Date.now() + res.resend_available_in_seconds * 1000,
      ...(res.demo_code ? { demoCode: res.demo_code } : {}),
    };
  },

  /** POST /api/auth/reset-password: the emailed code sets a new password. Signs nobody in. */
  async resetPassword({ email, code, newPassword }: ResetPasswordRequest): Promise<{ message: string }> {
    const address = email.trim().toLowerCase();
    return requestWithFallback<{ message: string }>(
      '/api/auth/reset-password',
      { method: 'POST', body: JSON.stringify({ email: address, code, new_password: newPassword }) },
      () => {
        requireDemoMode();
        return mutateLocalDataset((prev) => {
          const user = demoUserByEmail(prev.users, address);
          redeemDemoResetCode(user?.id ?? null, code);
          const { id } = user as UserRecord;
          cancelDemoCode(id);
          const nowIso = new Date().toISOString();
          return {
            next: {
              ...prev,
              users: prev.users.map((u) =>
                u.id === id
                  ? {
                      ...u,
                      password_hash: `DEMO_PW_${newPassword}`,
                      // Whoever entered the code reads that inbox.
                      email_verified_at: u.email_verified_at === null ? nowIso : u.email_verified_at,
                      updated_at: nowIso,
                    }
                  : u
              ),
            },
            result: { message: PASSWORD_CHANGED_MESSAGE },
          };
        });
      }
    );
  },

  async loginDemo(preset: DemoPresetRole = 'fresh_buyer'): Promise<AuthResponse> {
    const res = await requestWithFallback<AuthResponse>(
      '/api/auth/demo',
      { method: 'POST', body: JSON.stringify({ preset }) },
      () => mutateLocalDataset((prev) => signInDemoPreset(prev, preset))
    );
    return remember(res);
  },

  /** `cashier`: the booth this device is locked to (Phase 25); missing on older APIs. */
  async getSession(): Promise<{ user: User | null; cashier?: CashierLock | null }> {
    const token = getAuthToken();
    const localId = getLocalSessionUserId();
    if (!token && !localId) {
      return { user: null };
    }

    return requestWithFallback<{ user: User | null; cashier?: CashierLock | null }>('/api/auth/me', { method: 'GET' }, () => {
      const dataset = loadLocalDataset();
      const record = localId ? dataset.users.find((u) => u.id === localId) : undefined;
      return { user: record ? hydrateUser(dataset, record) : null, cashier: storedCashierLock() };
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
  async redeemKyuuconLoginTicket(loginTicket: string): Promise<SignInOutcome> {
    return signIn(() =>
      requestWithFallback<AuthResponse>(
        '/api/auth/kyuucon/session',
        { method: 'POST', body: JSON.stringify({ login_ticket: loginTicket, browser_secret: getBrowserSecret() }) },
        () => {
          throw new ApiHttpError(KYUUCON_TICKET_INVALID_MESSAGE, 401);
        }
      )
    );
  },

  /**
   * 1-step onboarding: unique display name -> new Visitor account bound to
   * KYUUCON. `email` replaces an address KYUUCON has not verified; it gets a code.
   */
  async completeKyuuconSignIn(onboardingToken: string, displayName: string, email?: string): Promise<SignInOutcome> {
    const cleanName = normalizeDisplayName(displayName);
    const typedEmail = email?.trim().toLowerCase() || undefined;
    return signIn(() =>
      requestWithFallback<AuthResponse | VerificationRequired>(
        '/api/auth/kyuucon/complete',
        {
          method: 'POST',
          body: JSON.stringify({
            onboarding_token: onboardingToken,
            display_name: cleanName,
            browser_secret: getBrowserSecret(),
            ...(typedEmail ? { email: typedEmail } : {}),
          }),
        },
        () =>
          mutateLocalDataset<AuthResponse | VerificationRequired>((prev) => {
            const claims = onboardingToken.startsWith('demo.') ? readOnboardingClaims(onboardingToken) : null;
            if (!claims || (claims.exp !== null && claims.exp * 1000 < Date.now())) {
              throw new ApiHttpError(KYUUCON_ONBOARDING_EXPIRED_MESSAGE, 401);
            }
            if (prev.users.some((u) => u.kyuucon_sub === claims.sub)) {
              throw new ApiHttpError(KYUUCON_ALREADY_REGISTERED_MESSAGE, 409);
            }
            const address = emailForNewKyuuconAccount(prev.users, claims, typedEmail);
            if (!address) {
              throw new ApiHttpError('Enter your email address to continue.', 422, { code: 'EMAIL_REQUIRED' });
            }
            const base = withoutUnfinishedSignUps(prev, address.email);
            if (!localDisplayNameAvailability(cleanName, base.users).available) {
              throw new ApiHttpError(DISPLAY_NAME_TAKEN, 409);
            }
            const { next, record } = addLocalVisitor(base, {
              email: address.email,
              username: cleanName,
              password_hash: KYUUCON_PASSWORD_SENTINEL,
              kyuucon_sub: claims.sub,
              email_verified_at: address.verified ? new Date().toISOString() : null,
            });
            return {
              next,
              result: address.verified ? localSession(next, record) : sendDemoCode(record.id, address.email),
            };
          })
      )
    );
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
      const known = prev.users.find((u) => u.id === resolution.userId) as UserRecord;
      if (!resolution.linkSub && known.email_verified_at === null) {
        return {
          next: prev,
          result: { kind: 'verify' as const, pending: toPendingVerification(demoCodeForSignIn(known.id, known.email)) },
        };
      }
      const users = resolution.linkSub
        ? prev.users.map((u) =>
            u.id === resolution.userId
              ? {
                  ...u,
                  kyuucon_sub: account.sub,
                  password_hash: KYUUCON_PASSWORD_SENTINEL,
                  // KYUUCON verified this address: as good as the code.
                  email_verified_at: u.email_verified_at === null ? new Date().toISOString() : u.email_verified_at,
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
