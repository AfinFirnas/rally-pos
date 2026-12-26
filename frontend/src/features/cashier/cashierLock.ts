// ============================================================================
// Phase 25 "Cashier Mode": is this device locked to one booth, and to which?
//
// Live mode reads it from the session the server issued: a locked device holds
// a token that only works for that booth, so changing anything here opens
// nothing. Demo Mode has no server and keeps its lock in demoCashier.ts.
// ============================================================================

import { getAuthToken } from '../../services/api/authStorage';
import { isRemoteApiConfigured } from '../../services/api/http';
import { demoCashierLock } from './demoCashier';

/** The only address a locked device shows. */
export const CASHIER_PATH = '/cashier';

export const CASHIER_PIN_LENGTH = 4;

export interface CashierLock {
  event_id: string;
  brand_id: string;
  /** The names are '' until the server has answered. */
  event_name: string;
  brand_name: string;
  booth_id: string;
  booth_number: string;
  locked_at: string;
}

function tokenClaims(token: string): Record<string, unknown> | null {
  try {
    const payload = token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
    const claims: unknown = JSON.parse(atob(payload));
    return claims && typeof claims === 'object' ? (claims as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** The lock a session token names, known before the server has answered anything. */
export function lockFromToken(token: string | null): CashierLock | null {
  const claims = token ? tokenClaims(token) : null;
  if (!claims || !('cashier_mode' in claims || 'cashier_lock_id' in claims)) return null;
  return {
    event_id: String(claims.cashier_event_id ?? ''),
    brand_id: String(claims.cashier_brand_id ?? ''),
    event_name: '',
    brand_name: '',
    booth_id: '',
    booth_number: '',
    locked_at: '',
  };
}

/** The lock this browser is under right now, read from its storage. */
export function storedCashierLock(): CashierLock | null {
  return isRemoteApiConfigured ? lockFromToken(getAuthToken()) : demoCashierLock();
}

const lockKey = (lock: CashierLock | null): string => (lock ? `${lock.event_id}/${lock.brand_id}` : '');

/**
 * Calls `onChange` when the browser is no longer in the state this page shows:
 * another tab locked or unlocked it, or Back revived a page from before.
 */
export function watchCashierLock(shown: () => CashierLock | null, onChange: () => void): () => void {
  const check = () => {
    if (lockKey(storedCashierLock()) !== lockKey(shown())) onChange();
  };
  window.addEventListener('storage', check);
  window.addEventListener('pageshow', check);
  document.addEventListener('visibilitychange', check);
  return () => {
    window.removeEventListener('storage', check);
    window.removeEventListener('pageshow', check);
    document.removeEventListener('visibilitychange', check);
  };
}

/** "0:42" */
export function formatWait(totalSeconds: number): string {
  const seconds = Math.max(0, Math.ceil(totalSeconds));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
}
