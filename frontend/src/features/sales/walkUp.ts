// ============================================================================
// WALK-UP SALES & CLAIM RECEIPTS (Phase 10)
//
// A POS sale without a visitor is a "walk-up" sale. It gets a single-use
// Claim Receipt QR (/claim/<token>, valid 15 minutes) that a visitor scans to
// bind the sale to their pass: Dual-IDR credit + booth stamp.
// ============================================================================

import { isUserQr } from '../events/attendance';
import type { Transaction } from '../../types/types';

export const WALK_UP_LABEL = 'Walk-Up';
export const UNCLAIMED_LABEL = 'Unclaimed';
/** Long enough to sign up and enter the emailed code at the booth. */
export const CLAIM_TTL_SECONDS = 15 * 60;
export const CLAIM_PATH_PREFIX = '/claim/';

/** Backend detail prefix for 428: the claimant has no pass for that event yet. */
export const CHECK_IN_REQUIRED_PREFIX = 'CHECK_IN_REQUIRED:';

export const CLAIM_NOT_FOUND_MESSAGE =
  'This claim link is not valid. Ask the booth to show the Claim QR again.';
export const CLAIM_TAKEN_MESSAGE =
  'This receipt was already claimed by another visitor. Ask the booth for help.';
export const CLAIM_EXPIRED_MESSAGE = 'This Claim QR has expired. Ask the booth to show a fresh one.';
export const CLAIM_VOIDED_MESSAGE = 'This sale was voided by the booth, so there is nothing to claim.';
export const NOT_WALK_UP_MESSAGE = 'Only walk-up sales have a claim receipt.';

export function checkInRequiredMessage(eventName: string): string {
  return (
    `${CHECK_IN_REQUIRED_PREFIX} Check in to ${eventName} with your Event Ticket Code first, ` +
    'then open this claim link again. The receipt stays reserved until the QR expires.'
  );
}

/** Text after the CHECK_IN_REQUIRED: prefix, for display. */
export function stripCheckInPrefix(message: string): string {
  return message.startsWith(CHECK_IN_REQUIRED_PREFIX)
    ? message.slice(CHECK_IN_REQUIRED_PREFIX.length).trim()
    : message;
}

export function isWalkUpUnclaimed(tx: Pick<Transaction, 'participant_id'>): boolean {
  return tx.participant_id === null;
}

export function claimUrl(token: string, origin: string = window.location.origin): string {
  return `${origin}${CLAIM_PATH_PREFIX}${encodeURIComponent(token)}`;
}

/** Whole seconds left until `expiresAt` (never negative). */
export function secondsUntil(expiresAt: string | null | undefined, nowMs: number = Date.now()): number {
  if (!expiresAt) return 0;
  const t = Date.parse(expiresAt);
  if (Number.isNaN(t)) return 0;
  return Math.max(0, Math.ceil((t - nowMs) / 1000));
}

/** 180 -> "3:00", 9 -> "0:09". */
export function formatCountdown(totalSeconds: number): string {
  const safe = Math.max(0, Math.floor(totalSeconds));
  return `${Math.floor(safe / 60)}:${String(safe % 60).padStart(2, '0')}`;
}

/**
 * Where to go after sign-in. Only same-app absolute paths are allowed
 * ("/claim/abc"), never "//host" or "https://..." (open redirect).
 */
export function safeRedirectPath(raw: string | null | undefined): string | null {
  if (!raw) return null;
  let value = raw.trim();
  try {
    value = decodeURIComponent(value);
  } catch {
    return null;
  }
  if (!value.startsWith('/') || value.startsWith('//') || value.startsWith('/\\')) return null;
  if (/[\u0000-\u001f]/.test(value)) return null;
  return value;
}

/** "/auth?redirect=%2Fclaim%2Fabc" for a protected path. */
export function authPathFor(redirectPath: string): string {
  return `/auth?redirect=${encodeURIComponent(redirectPath)}`;
}

// ----------------------------------------------------------------------------
// In-app "Scan Receipt QR" (Phase 11)
// ----------------------------------------------------------------------------

/** Claim tokens are URL-safe base64 (32 chars server-side); allow some slack. */
const CLAIM_TOKEN_PATTERN = /^[A-Za-z0-9_-]{16,128}$/;
const CLAIM_PATH_PATTERN = /^\/?claim\/([^/?#]+)\/?$/;

export const NOT_A_CLAIM_QR_MESSAGE =
  "That doesn't look like a Claim Receipt QR — scan the receipt QR shown after payment.";

function asClaimToken(candidate: string): string | null {
  let value = candidate;
  try {
    value = decodeURIComponent(candidate);
  } catch {
    return null;
  }
  return CLAIM_TOKEN_PATTERN.test(value) ? value : null;
}

/**
 * Claim token from whatever the scanner (or a paste) produced, or null when
 * it is not a Claim Receipt QR. Accepts:
 *   - full URLs with a /claim/<token> path, from any origin (http/https)
 *   - relative paths "/claim/<token>"
 *   - the raw token itself
 * Visitor passes (EV-XXXXXX), User QRs, ticket codes and EMVCo QRIS payment strings are
 * rejected, so a mis-scan never navigates anywhere.
 */
export function parseClaimTokenFromScan(raw: string | null | undefined): string | null {
  const value = (raw ?? '').trim();
  if (!value || value.length > 2048) return null;
  // EMVCo payment QR (QRIS): starts with Tag 00 = "01".
  if (value.startsWith('000201')) return null;

  if (/^[a-z][a-z0-9+.-]*:/i.test(value)) {
    let url: URL;
    try {
      url = new URL(value);
    } catch {
      return null;
    }
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
    const match = CLAIM_PATH_PATTERN.exec(url.pathname);
    return match ? asClaimToken(match[1]) : null;
  }

  const pathOnly = value.split(/[?#]/, 1)[0];
  const pathMatch = CLAIM_PATH_PATTERN.exec(pathOnly);
  if (pathMatch) return asClaimToken(pathMatch[1]);
  if (value.includes('/')) return null;

  // Raw token. Pass codes, User QRs and TKT-... codes are shorter than 16 chars,
  // but reject their shapes explicitly in case a format ever grows.
  if (/^EV-[A-Z0-9]+$/i.test(value) || /^TKT-/i.test(value) || isUserQr(value)) return null;
  return asClaimToken(value);
}
