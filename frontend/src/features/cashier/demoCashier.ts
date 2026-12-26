// ============================================================================
// Demo Mode twin of backend/app/identity/cashier.py: the same rules and
// messages, for a lock that lives in this browser only.
// ============================================================================

import { findUserBooth } from '../../lib/booths';
import { getLocalSessionUserId } from '../../services/api/authStorage';
import { ApiHttpError } from '../../services/api/http';
import type { DemoSeedDataset } from '../../types/types';
import type { CashierLock } from './cashierLock';

const STORE_KEY = 'rallypos_demo_cashier_lock_v1';
const MAX_ATTEMPTS = 5;
const COOLDOWN_MS = 60_000;

export const BOOTH_REQUIRED_MESSAGE = 'Only a Tenant with a booth at this event can lock Cashier Mode.';

interface StoredLock extends CashierLock {
  user_id: string;
  pin: string;
  failed_attempts: number;
  locked_until_ms: number | null;
}

function load(): StoredLock | null {
  if (typeof window === 'undefined') return null;
  try {
    const lock = JSON.parse(window.localStorage.getItem(STORE_KEY) ?? 'null') as StoredLock | null;
    return lock && lock.user_id === getLocalSessionUserId() ? lock : null;
  } catch {
    return null;
  }
}

function save(lock: StoredLock | null): void {
  if (typeof window === 'undefined') return;
  if (lock) window.localStorage.setItem(STORE_KEY, JSON.stringify(lock));
  else window.localStorage.removeItem(STORE_KEY);
}

/** What the signed-in demo account is locked to, without the PIN. */
export function demoCashierLock(): CashierLock | null {
  const lock = load();
  if (!lock) return null;
  const { user_id: _user, pin: _pin, failed_attempts: _failed, locked_until_ms: _until, ...shown } = lock;
  return shown;
}

export function clearDemoCashierLock(): void {
  save(null);
}

export function demoLockCashier(ds: DemoSeedDataset, eventId: string, pin: string, userId: string): CashierLock {
  if (!/^[0-9]{4}$/.test(pin)) throw new ApiHttpError('The PIN must be exactly 4 digits.', 422);
  const booth = findUserBooth(ds, eventId, userId);
  if (!booth) throw new ApiHttpError(BOOTH_REQUIRED_MESSAGE, 403, { code: 'CASHIER_BOOTH_REQUIRED' });
  save({
    user_id: userId,
    pin,
    failed_attempts: 0,
    locked_until_ms: null,
    event_id: eventId,
    brand_id: booth.tenant_id,
    event_name: ds.events.find((e) => e.id === eventId)?.name ?? '',
    brand_name: booth.brand_name,
    booth_id: booth.id,
    booth_number: booth.booth_number,
    locked_at: new Date().toISOString(),
  });
  return demoCashierLock() as CashierLock;
}

const cooldownError = (untilMs: number, nowMs: number): ApiHttpError => {
  const seconds = Math.max(1, Math.ceil((untilMs - nowMs) / 1000));
  return new ApiHttpError(
    `Too many wrong PINs. Try again in ${seconds} seconds, or unlock with the account password.`,
    429,
    { code: 'CASHIER_PIN_COOLDOWN', details: { retry_after_seconds: seconds } }
  );
};

/** Clears the lock, or throws what the server would answer to a wrong PIN. */
export function demoUnlockWithPin(pin: string, nowMs: number = Date.now()): void {
  const lock = load();
  if (!lock) return;
  const until = lock.locked_until_ms;
  if (until !== null && until > nowMs) throw cooldownError(until, nowMs);
  if (pin === lock.pin) return save(null);

  // A cooldown that is over starts the count again.
  const failed = until === null ? lock.failed_attempts + 1 : 1;
  const nextUntil = failed >= MAX_ATTEMPTS ? nowMs + COOLDOWN_MS : null;
  save({ ...lock, failed_attempts: failed, locked_until_ms: nextUntil });
  if (nextUntil !== null) throw cooldownError(nextUntil, nowMs);
  const left = MAX_ATTEMPTS - failed;
  throw new ApiHttpError(`Wrong PIN. ${left === 1 ? '1 try' : `${left} tries`} left.`, 403, {
    code: 'CASHIER_PIN_INVALID',
  });
}
