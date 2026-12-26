// ============================================================================
// Email verification (Phase 21): what the app knows while an account waits for
// its 6-digit code, and the rules of the code boxes. No network, no React.
// ============================================================================

import { ApiHttpError } from '../../services/api/http';

export const OTP_LENGTH = 6;
export const RESEND_COOLDOWN_SECONDS = 60;

/** The server's answer when an account still has to enter a code. */
export interface VerificationRequired {
  verification_required: true;
  email: string;
  /** Names this sign-up; it signs nobody in. */
  verification_token: string;
  code_sent: boolean;
  expires_in_seconds: number;
  resend_available_in_seconds: number;
  /** Demo Mode only: no email leaves the device, so the screen shows the code. */
  demo_code?: string;
}

export interface PendingVerification {
  email: string;
  verificationToken: string;
  codeSent: boolean;
  /** When another code may be asked for. */
  resendAtMs: number;
  demoCode?: string;
}

export function toPendingVerification(res: VerificationRequired, nowMs: number = Date.now()): PendingVerification {
  return {
    email: res.email,
    verificationToken: res.verification_token,
    codeSent: res.code_sent,
    resendAtMs: nowMs + res.resend_available_in_seconds * 1000,
    ...(res.demo_code ? { demoCode: res.demo_code } : {}),
  };
}

export const isVerificationRequired = (value: object): value is VerificationRequired =>
  'verification_required' in value && value.verification_required === true;

/** The code screen's data inside a 403 EMAIL_NOT_VERIFIED, else null. */
export function verificationFromError(err: unknown): VerificationRequired | null {
  if (!(err instanceof ApiHttpError) || err.code !== 'EMAIL_NOT_VERIFIED' || !err.details) return null;
  return isVerificationRequired(err.details) ? err.details : null;
}

/** Seconds to wait that came with a 429, else null. */
export function retryAfterSeconds(err: unknown): number | null {
  const seconds = err instanceof ApiHttpError ? err.details?.retry_after_seconds : undefined;
  return typeof seconds === 'number' && seconds > 0 ? seconds : null;
}

// ----------------------------------------------------------------------------
// Survives a reload: reading the email on a phone often means leaving the page
// ----------------------------------------------------------------------------
const PENDING_KEY = 'rallypos_pending_verification_v1';

export function savePendingVerification(pending: PendingVerification | null): void {
  if (typeof window === 'undefined') return;
  try {
    if (pending) window.sessionStorage.setItem(PENDING_KEY, JSON.stringify(pending));
    else window.sessionStorage.removeItem(PENDING_KEY);
  } catch {
    // Private windows may refuse storage; signing in again asks for the code.
  }
}

export function loadPendingVerification(): PendingVerification | null {
  if (typeof window === 'undefined') return null;
  try {
    const raw = JSON.parse(window.sessionStorage.getItem(PENDING_KEY) ?? 'null') as Partial<PendingVerification> | null;
    if (!raw || typeof raw.email !== 'string' || typeof raw.verificationToken !== 'string') return null;
    return {
      email: raw.email,
      verificationToken: raw.verificationToken,
      codeSent: raw.codeSent === true,
      resendAtMs: typeof raw.resendAtMs === 'number' ? raw.resendAtMs : 0,
      ...(typeof raw.demoCode === 'string' ? { demoCode: raw.demoCode } : {}),
    };
  } catch {
    return null;
  }
}

// ----------------------------------------------------------------------------
// The six boxes
// ----------------------------------------------------------------------------
/** One entry per box: a digit or ''. */
export type OtpDigits = readonly string[];

export const EMPTY_OTP: OtpDigits = Array.from({ length: OTP_LENGTH }, () => '');

export interface OtpEdit {
  digits: OtpDigits;
  /** The box to focus next. */
  focus: number;
}

/** The 6-digit code inside pasted text ("Your code: 012 345"), else its digits. */
export function digitsFromText(text: string): string {
  const code = /(?<!\d)(\d{3})[\s-]?(\d{3})(?!\d)/.exec(text);
  return code ? code[1] + code[2] : text.replace(/\D/g, '').slice(0, OTP_LENGTH);
}

/** Paste or autofill. A whole code fills every box, wherever it lands. */
export function pasteOtp(digits: OtpDigits, index: number, text: string): OtpEdit {
  const pasted = digitsFromText(text);
  if (!pasted) return { digits, focus: index };
  const start = pasted.length === OTP_LENGTH ? 0 : index;
  const next = [...digits];
  [...pasted].forEach((digit, i) => {
    if (start + i < OTP_LENGTH) next[start + i] = digit;
  });
  return { digits: next, focus: Math.min(OTP_LENGTH - 1, start + pasted.length) };
}

/** The new text of one box. Typing over a digit replaces it. */
export function typeOtp(digits: OtpDigits, index: number, text: string): OtpEdit {
  const typed = text.replace(/\D/g, '');
  if (typed.length > 2) return pasteOtp(digits, index, typed);
  if (!typed) {
    // Cleared, or something that is not a digit.
    return { digits: text ? digits : digits.map((d, i) => (i === index ? '' : d)), focus: index };
  }
  const digit = typed.length === 2 && typed[1] === digits[index] ? typed[0] : typed[typed.length - 1];
  return {
    digits: digits.map((d, i) => (i === index ? digit : d)),
    focus: Math.min(OTP_LENGTH - 1, index + 1),
  };
}

/** Backspace in an empty box clears the one before it. */
export function backspaceOtp(digits: OtpDigits, index: number): OtpEdit {
  const target = digits[index] ? index : Math.max(0, index - 1);
  return { digits: digits.map((d, i) => (i === target ? '' : d)), focus: target };
}

/** The code once every box is filled, else null. */
export function completeOtp(digits: OtpDigits): string | null {
  const code = digits.join('');
  return /^\d{6}$/.test(code) ? code : null;
}
