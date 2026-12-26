// ============================================================================
// Demo Mode twin of backend/app/identity/email_otp.py: the same limits and
// messages, without an email. The code is shown on the screen instead.
// ============================================================================

import { ApiHttpError } from '../../services/api/http';
import { OTP_LENGTH, RESEND_COOLDOWN_SECONDS, type VerificationRequired } from './emailVerification';

const CODE_TTL_MS = 10 * 60_000;
const MAX_ATTEMPTS = 5;
const SEND_WINDOW_MS = 15 * 60_000;
const MAX_SENDS = 5;
const STORE_KEY = 'rallypos_demo_email_otp_v1';
const TOKEN_PREFIX = 'demo-verify-';

interface DemoOtp {
  code: string;
  expiresAtMs: number;
  attempts: number;
}

interface DemoOtpStore {
  /** The live code of each account: its id, or resetKey(id) for a password reset. */
  codes: Record<string, DemoOtp>;
  /** When each address was sent a code. */
  sends: Record<string, number[]>;
}

let memory: DemoOtpStore = { codes: {}, sends: {} };

function load(): DemoOtpStore {
  if (typeof window === 'undefined') return memory;
  try {
    const raw = window.sessionStorage.getItem(STORE_KEY);
    return raw ? (JSON.parse(raw) as DemoOtpStore) : memory;
  } catch {
    return memory;
  }
}

function save(store: DemoOtpStore): void {
  memory = store;
  if (typeof window === 'undefined') return;
  try {
    window.sessionStorage.setItem(STORE_KEY, JSON.stringify(store));
  } catch {
    // Storage refused: the codes last until the page reloads.
  }
}

export function resetDemoEmailOtp(): void {
  save({ codes: {}, sends: {} });
}

export const demoVerificationToken = (userId: string): string => TOKEN_PREFIX + userId;

export function userIdOfDemoToken(token: string): string | null {
  return token.startsWith(TOKEN_PREFIX) ? token.slice(TOKEN_PREFIX.length) : null;
}

function randomCode(): string {
  const [n] = crypto.getRandomValues(new Uint32Array(1));
  return String(n % 10 ** OTP_LENGTH).padStart(OTP_LENGTH, '0');
}

function secondsUntilNextSend(sends: readonly number[], nowMs: number): { code: string; seconds: number } | null {
  const last = sends[sends.length - 1];
  const pauseEnds = last === undefined ? 0 : last + RESEND_COOLDOWN_SECONDS * 1000;
  if (pauseEnds > nowMs) return { code: 'OTP_COOLDOWN', seconds: Math.ceil((pauseEnds - nowMs) / 1000) };
  if (sends.length >= MAX_SENDS) {
    return { code: 'OTP_RATE_LIMITED', seconds: Math.ceil((sends[0] + SEND_WINDOW_MS - nowMs) / 1000) };
  }
  return null;
}

function describe(userId: string, email: string, otp: DemoOtp | null, resendIn: number): VerificationRequired {
  return {
    verification_required: true,
    email,
    verification_token: demoVerificationToken(userId),
    code_sent: otp !== null,
    expires_in_seconds: CODE_TTL_MS / 1000,
    resend_available_in_seconds: resendIn,
    ...(otp ? { demo_code: otp.code } : {}),
  };
}

/** Counts one email to this address: 429 inside the 60-second pause or after 5 in 15 minutes. */
function takeSendSlot(store: DemoOtpStore, email: string, nowMs: number): DemoOtpStore {
  const sends = (store.sends[email] ?? []).filter((at) => at > nowMs - SEND_WINDOW_MS);
  const wait = secondsUntilNextSend(sends, nowMs);
  if (wait) {
    const message =
      wait.code === 'OTP_COOLDOWN'
        ? `Please wait ${wait.seconds} seconds before asking for another code.`
        : `Too many codes were sent. Please try again in ${Math.ceil(wait.seconds / 60)} minutes.`;
    throw new ApiHttpError(message, 429, {
      code: wait.code,
      details: { retry_after_seconds: wait.seconds },
    });
  }
  return { ...store, sends: { ...store.sends, [email]: [...sends, nowMs] } };
}

function withNewCode(store: DemoOtpStore, key: string, nowMs: number): { store: DemoOtpStore; otp: DemoOtp } {
  const otp: DemoOtp = { code: randomCode(), expiresAtMs: nowMs + CODE_TTL_MS, attempts: 0 };
  return { store: { ...store, codes: { ...store.codes, [key]: otp } }, otp };
}

/** "Send" a verification code. */
export function sendDemoCode(userId: string, email: string, nowMs: number = Date.now()): VerificationRequired {
  const { store, otp } = withNewCode(takeSendSlot(load(), email, nowMs), userId, nowMs);
  save(store);
  return describe(userId, email, otp, RESEND_COOLDOWN_SECONDS);
}

/** Reset codes live apart from verification codes: neither works as the other. */
const resetKey = (userId: string): string => `reset:${userId}`;

/**
 * "Send" a password reset code. An unknown address (`userId` null) is counted
 * the same way and gets no code. Returns the code to show, if any.
 */
export function sendDemoResetCode(userId: string | null, email: string, nowMs: number = Date.now()): string | null {
  const counted = takeSendSlot(load(), email, nowMs);
  if (userId === null) {
    save(counted);
    return null;
  }
  const { store, otp } = withNewCode(counted, resetKey(userId), nowMs);
  save(store);
  return otp.code;
}

export const DEMO_RESET_CODE_REFUSED =
  `That code is wrong or has expired. After ${MAX_ATTEMPTS} wrong tries a code stops working and you need a new one.`;

/** Uses a reset code up. Every refusal reads the same, also for an unknown address. */
export function redeemDemoResetCode(userId: string | null, code: string, nowMs: number = Date.now()): void {
  try {
    if (userId === null) throw refused('OTP_INVALID', DEMO_RESET_CODE_REFUSED);
    redeemDemoCode(resetKey(userId), code, nowMs);
  } catch {
    throw refused('OTP_INVALID', DEMO_RESET_CODE_REFUSED);
  }
}

/** The address is proven another way: its verification code is no longer needed. */
export function cancelDemoCode(userId: string): void {
  const store = load();
  const { [userId]: _gone, ...codes } = store.codes;
  save({ ...store, codes });
}

/** Signing in with an unverified account: the live code, or a new one if allowed. */
export function demoCodeForSignIn(userId: string, email: string, nowMs: number = Date.now()): VerificationRequired {
  const store = load();
  const live = store.codes[userId];
  const sends = (store.sends[email] ?? []).filter((at) => at > nowMs - SEND_WINDOW_MS);
  const wait = secondsUntilNextSend(sends, nowMs);
  if (live && live.expiresAtMs > nowMs) return describe(userId, email, live, wait?.seconds ?? 0);
  return wait ? describe(userId, email, null, wait.seconds) : sendDemoCode(userId, email, nowMs);
}

const refused = (code: string, message: string, details?: Record<string, unknown>) =>
  new ApiHttpError(message, 400, { code, details });

/** Uses the code up; throws while it is wrong, expired or locked. */
export function redeemDemoCode(userId: string, code: string, nowMs: number = Date.now()): void {
  const store = load();
  const otp = store.codes[userId];
  if (!otp) throw refused('OTP_EXPIRED', 'This code has expired. Send a new one.');
  if (otp.attempts >= MAX_ATTEMPTS) {
    throw refused('OTP_LOCKED', `Too many wrong codes (${MAX_ATTEMPTS}). Send a new one.`, { attempts_left: 0 });
  }
  if (otp.expiresAtMs <= nowMs) throw refused('OTP_EXPIRED', 'This code has expired. Send a new one.');
  if (otp.code !== code) {
    const attempts = otp.attempts + 1;
    save({ ...store, codes: { ...store.codes, [userId]: { ...otp, attempts } } });
    const left = MAX_ATTEMPTS - attempts;
    if (left === 0) {
      throw refused('OTP_LOCKED', `Too many wrong codes (${MAX_ATTEMPTS}). Send a new one.`, { attempts_left: 0 });
    }
    throw refused('OTP_INVALID', `That code is not right. ${left} ${left === 1 ? 'try' : 'tries'} left.`, {
      attempts_left: left,
    });
  }
  const { [userId]: _used, ...codes } = store.codes;
  save({ ...store, codes });
}
