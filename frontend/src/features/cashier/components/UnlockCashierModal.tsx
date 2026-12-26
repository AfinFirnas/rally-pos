import React, { useState } from 'react';
import { LockOpen } from 'lucide-react';
import { ModalShell } from '../../../components/ModalShell';
import { useNow } from '../../../lib/useNow';
import { ApiHttpError } from '../../../services/api/http';
import { PasswordInput } from '../../identity/components/PasswordInput';
import { NO_PASSWORD_MESSAGE, type CashierSecret } from '../cashierApi';
import { CASHIER_PIN_LENGTH, formatWait } from '../cashierLock';
import { PinPad } from './PinPad';

interface UnlockCashierFormProps {
  onUnlock: (secret: CashierSecret) => Promise<void>;
  /** False for accounts that only sign in with KYUUCON or Google. */
  hasPassword: boolean;
  isDemoMode: boolean;
}

export const UnlockCashierModal: React.FC<UnlockCashierFormProps & { isOpen: boolean; onClose: () => void }> = ({
  isOpen,
  onClose,
  ...form
}) => (
  <ModalShell
    isOpen={isOpen}
    onClose={onClose}
    title="Unlock this device"
    subtitle="For the booth owner"
    icon={<LockOpen className="h-4 w-4" aria-hidden="true" />}
    widthClass="max-w-sm"
  >
    <UnlockCashierForm {...form} />
  </ModalShell>
);

const secondsToWait = (err: unknown): number => {
  const seconds = err instanceof ApiHttpError ? err.details?.retry_after_seconds : undefined;
  return typeof seconds === 'number' ? seconds : 0;
};

export const UnlockCashierForm: React.FC<UnlockCashierFormProps & { startWith?: 'pin' | 'password' }> = ({
  onUnlock,
  hasPassword,
  isDemoMode,
  startWith = 'pin',
}) => {
  const [method, setMethod] = useState(startWith);
  const [pin, setPin] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [waitUntilMs, setWaitUntilMs] = useState(0);
  const nowMs = useNow(waitUntilMs > 0);
  const waitSeconds = Math.max(0, Math.ceil((waitUntilMs - nowMs) / 1000));

  const unlock = async (secret: CashierSecret) => {
    setBusy(true);
    setError(null);
    try {
      await onUnlock(secret); // the locked workspace is gone after this
    } catch (err) {
      const seconds = secondsToWait(err);
      if (seconds > 0) setWaitUntilMs(Date.now() + seconds * 1000); // the countdown says the rest
      else setError(err instanceof Error ? err.message : 'Unable to unlock this device.');
      setPin('');
      setBusy(false);
    }
  };

  const switchTo = (next: 'pin' | 'password') => {
    setMethod(next);
    setError(null);
    setPin('');
    setPassword('');
  };

  const alert = error && (
    <p role="alert" className="rounded-xl border border-danger/40 bg-danger/10 px-3 py-2 text-xs text-ink">
      {error}
    </p>
  );

  return (
    <div className="space-y-4">
      {method === 'pin' ? (
        <>
          <PinPad
            value={pin}
            label="4-digit PIN"
            invalid={error !== null || waitSeconds > 0}
            disabled={busy || waitSeconds > 0}
            onChange={(next) => {
              setPin(next);
              if (next.length === CASHIER_PIN_LENGTH) void unlock({ pin: next });
              else if (error) setError(null);
            }}
          />
          {waitSeconds > 0 ? (
            <p className="rounded-xl border border-danger/40 bg-danger/10 px-3 py-2 text-center text-xs text-ink">
              <span role="alert">Too many wrong PINs.</span>{' '}
              <span role="timer">
                Try again in <span className="font-semibold tabular-nums">{formatWait(waitSeconds)}</span>
              </span>
            </p>
          ) : (
            alert
          )}
        </>
      ) : (
        <form
          className="space-y-3"
          onSubmit={(e) => {
            e.preventDefault();
            if (!busy && password) void unlock({ password });
          }}
        >
          {hasPassword ? (
            <PasswordInput
              id="cashier-password"
              label="Account password"
              value={password}
              onChange={setPassword}
              // "new-password": the browser must not fill in the seller's saved password for the helper.
              autoComplete="new-password"
            />
          ) : (
            <p className="text-xs text-ink-muted">{NO_PASSWORD_MESSAGE}</p>
          )}
          {alert}
          {hasPassword && (
            <button
              type="submit"
              disabled={busy || !password}
              className="tm-btn-primary tm-disabled min-h-[44px] w-full px-4 text-sm"
            >
              {busy ? 'Unlocking...' : 'Unlock'}
            </button>
          )}
        </form>
      )}

      <button
        type="button"
        onClick={() => switchTo(method === 'pin' ? 'password' : 'pin')}
        className="block min-h-[40px] w-full rounded-lg text-center text-xs font-semibold text-brand-highlight hover:underline"
      >
        {method === 'pin' ? 'Forgot PIN? Unlock with account password' : 'Use the 4-digit PIN instead'}
      </button>

      {isDemoMode && (
        <p className="rounded-xl border border-line bg-recess px-3 py-2 text-xs text-ink-muted">
          <strong className="font-semibold text-ink">Demo Mode:</strong> use the PIN you chose when locking. The demo
          accounts have no real password, so any text works as the account password.
        </p>
      )}
    </div>
  );
};
