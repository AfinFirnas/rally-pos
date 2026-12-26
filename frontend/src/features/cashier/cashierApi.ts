/** Locks and unlocks this device (backend/app/identity/routes/cashier.py). Both answers carry its new session. */
import { clearSession, resolveCurrentLocalUserId, storeSession } from '../../services/api/authStorage';
import { ApiHttpError, isRemoteApiConfigured, requestWithFallback } from '../../services/api/http';
import { hydrateUser, loadLocalDataset } from '../../services/api/localStore';
import type { User } from '../../types/types';
import { demoAccountHasPassword, demoPasswordMatches } from '../identity/demoPasswords';
import type { AuthResponse } from '../identity/identityApi';
import type { CashierLock } from './cashierLock';
import { clearDemoCashierLock, demoLockCashier, demoUnlockWithPin } from './demoCashier';

export type CashierSecret = { pin: string } | { password: string };

export const NO_PASSWORD_MESSAGE =
  'This account has no password yet. Use the PIN, or set a password with "Forgot password?" on another device and sign in again here.';
const LOCK_NEEDS_CONNECTION = 'Locking needs a connection to RallyPOS. Please try again.';
const UNLOCK_NEEDS_CONNECTION = 'Unlocking needs a connection to RallyPOS. Please try again.';

/** An unreachable server is not Demo Mode: only the server locks and unlocks a real booth. */
function requireDemoMode(message: string): void {
  if (isRemoteApiConfigured) throw new ApiHttpError(message, 503);
}

function localUser(userId: string): { token: string; user: User } {
  const dataset = loadLocalDataset();
  const record = dataset.users.find((u) => u.id === userId);
  if (!record) throw new ApiHttpError('Please sign in first.', 401);
  return { token: `local-jwt-${record.id}`, user: hydrateUser(dataset, record) };
}

function demoUnlock(secret: CashierSecret): AuthResponse {
  const userId = resolveCurrentLocalUserId();
  if ('pin' in secret) {
    demoUnlockWithPin(secret.pin);
  } else {
    const hash = loadLocalDataset().users.find((u) => u.id === userId)?.password_hash ?? '';
    if (!demoAccountHasPassword(hash)) {
      throw new ApiHttpError(NO_PASSWORD_MESSAGE, 400, { code: 'CASHIER_NO_PASSWORD' });
    }
    if (!demoPasswordMatches(hash, secret.password)) {
      throw new ApiHttpError('Incorrect password.', 403, { code: 'CASHIER_PASSWORD_INVALID' });
    }
    clearDemoCashierLock();
  }
  return localUser(userId);
}

export const cashierApi = {
  async lockCashierMode(eventId: string, pin: string): Promise<AuthResponse & { cashier: CashierLock }> {
    const res = await requestWithFallback<AuthResponse & { cashier: CashierLock }>(
      '/api/auth/cashier-lock',
      { method: 'POST', body: JSON.stringify({ event_id: eventId, pin }) },
      () => {
        requireDemoMode(LOCK_NEEDS_CONNECTION);
        const userId = resolveCurrentLocalUserId();
        return { ...localUser(userId), cashier: demoLockCashier(loadLocalDataset(), eventId, pin, userId) };
      }
    );
    storeSession(res);
    return res;
  },

  /** The PIN or the account password. A session that is over anyway is forgotten: the caller signs in again. */
  async unlockCashierMode(secret: CashierSecret): Promise<AuthResponse> {
    try {
      const res = await requestWithFallback<AuthResponse>(
        '/api/auth/cashier-unlock',
        { method: 'POST', body: JSON.stringify(secret) },
        () => {
          requireDemoMode(UNLOCK_NEEDS_CONNECTION);
          return demoUnlock(secret);
        }
      );
      storeSession(res);
      return res;
    } catch (err) {
      if (err instanceof ApiHttpError && err.status === 401) clearSession();
      throw err;
    }
  },
};
