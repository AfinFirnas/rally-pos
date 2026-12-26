// Phase 15: "Continue with KYUUCON" SSO helpers shared by AuthPage, the
// /auth/kyuucon/complete screen, apiClient and Demo Mode. Pure functions only.
import type { UserRecord } from '../../types/types';
import { DISPLAY_NAME_MAX_LENGTH } from './accountSettings';

/** `demo` = no backend: the button opens the simulated KYUUCON modal. */
export type KyuuconSsoMode = 'live' | 'mock' | 'demo';

export interface KyuuconSsoConfig {
  enabled: boolean;
  mode: KyuuconSsoMode;
}

export const KYUUCON_COMPLETE_PATH = '/auth/kyuucon/complete';

/**
 * KYUUCON brand colors for "Continue with KYUUCON". Fixed (not theme tokens)
 * so the button reads as KYUUCON in every Sky Hours theme; text pairs are
 * >= 4.5:1 (WCAG AA), checked in phase15KyuuconSsoAndEventApi.test.ts.
 */
export const KYUUCON_BRAND = {
  surface: '#1B1238',
  surfaceHover: '#2A1D52',
  border: '#7A68C9',
  text: '#FFFFFF',
  mark: '#C8124F',
  markText: '#FFFFFF',
} as const;
/** Sentinel password_hash of accounts that only sign in through KYUUCON. */
export const KYUUCON_PASSWORD_SENTINEL = 'OAUTH_KYUUCON';
export const KYUUCON_SYNTHETIC_EMAIL_DOMAIN = 'sso.kyuucon.invalid';

/** What the backend callback (or the Demo modal) puts in the URL #fragment. */
export interface KyuuconCallbackFragment {
  loginTicket: string | null;
  onboardingToken: string | null;
  next: string | null;
  error: string | null;
  linked: boolean;
}

export function parseKyuuconFragment(hash: string): KyuuconCallbackFragment {
  const params = new URLSearchParams(hash.startsWith('#') ? hash.slice(1) : hash);
  const pick = (key: string) => {
    const value = params.get(key);
    return value && value.trim() ? value.trim() : null;
  };
  return {
    loginTicket: pick('login_ticket'),
    onboardingToken: pick('onboarding_token'),
    next: pick('next'),
    error: pick('error'),
    linked: params.get('linked') === '1',
  };
}

/** The KYUUCON profile carried by an onboarding token (display only). */
export interface KyuuconOnboardingClaims {
  sub: string;
  name: string | null;
  email: string | null;
  email_verified: boolean;
  exp: number | null;
}

function base64UrlDecode(segment: string): string {
  const padded = segment.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(segment.length / 4) * 4, '=');
  const binary = atob(padded);
  const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0));
  return new TextDecoder().decode(bytes);
}

function base64UrlEncode(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = '';
  bytes.forEach((b) => {
    binary += String.fromCharCode(b);
  });
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/**
 * Read (NOT verify) the claims of an onboarding token so the finish screen can
 * show the KYUUCON email and pre-fill the name. The server verifies the
 * signature on submit; nothing here is trusted. Null when unreadable.
 */
export function readOnboardingClaims(token: string): KyuuconOnboardingClaims | null {
  try {
    const parts = token.split('.');
    const payloadPart = parts.length === 3 ? parts[1] : parts.length === 2 && parts[0] === 'demo' ? parts[1] : null;
    if (!payloadPart) return null;
    const raw = JSON.parse(base64UrlDecode(payloadPart)) as Record<string, unknown>;
    if (typeof raw.sub !== 'string' || !raw.sub) return null;
    return {
      sub: raw.sub,
      name: typeof raw.name === 'string' && raw.name.trim() ? raw.name : null,
      email: typeof raw.email === 'string' && raw.email.includes('@') ? raw.email : null,
      email_verified: raw.email_verified === true,
      exp: typeof raw.exp === 'number' ? raw.exp : null,
    };
  } catch {
    return null;
  }
}

/** "  Akira   Kazama " -> "Akira Kazama", cut to the 32-char display name limit. */
export function suggestDisplayName(name: string | null | undefined): string {
  if (!name) return '';
  return name.replace(/\s+/g, ' ').trim().slice(0, DISPLAY_NAME_MAX_LENGTH).trim();
}

/** A placeholder address is not worth showing as "your KYUUCON email". */
export function isSyntheticKyuuconEmail(email: string | null | undefined): boolean {
  return Boolean(email && email.toLowerCase().endsWith(`@${KYUUCON_SYNTHETIC_EMAIL_DOMAIN}`));
}

// ---------------------------------------------------------------------------
// DEMO MODE (no backend): simulated KYUUCON accounts and the same resolution
// rules as the server (match by sub; link a VERIFIED email; else onboard).
// ---------------------------------------------------------------------------

export interface DemoKyuuconAccount {
  sub: string;
  name: string;
  email: string;
  email_verified: boolean;
  /** One-line explanation shown in the simulated KYUUCON modal. */
  hint: string;
}

export const DEMO_KYUUCON_ACCOUNTS: readonly DemoKyuuconAccount[] = [
  {
    sub: 'ks_demo_rizky_pratama',
    name: 'Rizky Pratama',
    email: 'rizky.pratama@demo.id',
    email_verified: true,
    hint: 'Existing RallyPOS visitor: signs straight in.',
  },
  {
    sub: 'ks_demo_akira_kazama',
    name: 'Akira Kazama',
    email: 'akira.kazama@kyuucon.example',
    email_verified: true,
    hint: 'New to RallyPOS: picks a unique display name once.',
  },
  {
    sub: 'ks_demo_unverified_nadia',
    name: 'Nadia (unverified email)',
    email: 'nadia.putri@demo.id',
    email_verified: false,
    hint: 'Unverified email: never linked, and confirmed with a code.',
  },
];

export type DemoKyuuconResolution =
  | { kind: 'session'; userId: string; linkSub: boolean }
  | { kind: 'onboarding' };

export function resolveDemoKyuuconAccount(
  users: readonly UserRecord[],
  account: Pick<DemoKyuuconAccount, 'sub' | 'email' | 'email_verified'>
): DemoKyuuconResolution {
  const bySub = users.find((u) => u.kyuucon_sub === account.sub);
  if (bySub) return { kind: 'session', userId: bySub.id, linkSub: false };
  if (account.email_verified) {
    const email = account.email.trim().toLowerCase();
    const byEmail = users.find((u) => u.email.toLowerCase() === email && !u.kyuucon_sub);
    if (byEmail) return { kind: 'session', userId: byEmail.id, linkSub: true };
  }
  return { kind: 'onboarding' };
}

/** Demo Mode stand-in for the server's signed onboarding token (not a secret). */
export function encodeDemoOnboardingToken(account: DemoKyuuconAccount, nowMs: number = Date.now()): string {
  const payload = {
    sub: account.sub,
    name: account.name,
    email: account.email,
    email_verified: account.email_verified,
    exp: Math.floor(nowMs / 1000) + 600,
  };
  return `demo.${base64UrlEncode(JSON.stringify(payload))}`;
}

/**
 * Email of a new KYUUCON account and whether KYUUCON vouches for it. Any other
 * address (typed, or known to KYUUCON but unverified) needs a code. null = ask.
 */
export function emailForNewKyuuconAccount(
  users: readonly UserRecord[],
  claims: Pick<KyuuconOnboardingClaims, 'email' | 'email_verified'>,
  typedEmail?: string
): { email: string; verified: boolean } | null {
  const claimed = claims.email?.trim().toLowerCase();
  if (claimed && claims.email_verified && !isEmailTaken(users, claimed)) return { email: claimed, verified: true };
  const email = typedEmail?.trim().toLowerCase() || claimed;
  return email ? { email, verified: false } : null;
}

/** An address belongs to whoever verified it, not to an unfinished sign-up. */
export function isEmailTaken(users: readonly UserRecord[], email: string): boolean {
  return users.some((u) => u.email.toLowerCase() === email && u.email_verified_at !== null);
}
