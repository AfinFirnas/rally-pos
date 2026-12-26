import React, { useState } from 'react';
import { Check, Eye, EyeOff, Lock, X } from 'lucide-react';
import { ModalShell } from '../../../components/ModalShell';
import { CASHIER_PIN_LENGTH } from '../cashierLock';
import { PinPad } from './PinPad';

const STAYS_OPEN = ['POS', 'Orders', 'Perk Claimed'] as const;
const GETS_LOCKED = ['Analytics', 'Booth Setup & QRIS', 'Profile & Settings'] as const;

interface LockCashierModalProps {
  isOpen: boolean;
  onClose: () => void;
  boothName: string;
  onLock: (pin: string) => Promise<void>;
}

/** Before handing the device to a booth helper: what stays open, and the PIN that ends it. */
export const LockCashierModal: React.FC<LockCashierModalProps> = ({ isOpen, onClose, boothName, onLock }) => (
  <ModalShell
    isOpen={isOpen}
    onClose={onClose}
    title="Lock Cashier Mode"
    subtitle={`Hand this device to a helper at ${boothName}.`}
    icon={<Lock className="h-4 w-4" aria-hidden="true" />}
  >
    <LockCashierForm onLock={onLock} />
  </ModalShell>
);

const Scope: React.FC<{ title: string; items: readonly string[]; open: boolean }> = ({ title, items, open }) => {
  const Icon = open ? Check : X;
  return (
    <div className="rounded-xl border border-line bg-recess p-3">
      <p className="text-[11px] font-semibold text-ink-muted">{title}</p>
      <ul className="mt-1.5 space-y-1">
        {items.map((item) => (
          <li key={item} className="flex items-start gap-1.5 text-xs font-medium text-ink">
            <Icon
              className={`mt-0.5 h-3.5 w-3.5 shrink-0 ${open ? 'text-money' : 'text-danger'}`}
              aria-hidden="true"
            />
            {item}
          </li>
        ))}
      </ul>
    </div>
  );
};

export const LockCashierForm: React.FC<{ onLock: (pin: string) => Promise<void> }> = ({ onLock }) => {
  const [pin, setPin] = useState('');
  const [visible, setVisible] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const VisibilityIcon = visible ? EyeOff : Eye;

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (busy || pin.length !== CASHIER_PIN_LENGTH) return;
    setBusy(true);
    setError(null);
    try {
      await onLock(pin);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to lock this device.');
      setBusy(false);
    }
  };

  return (
    <form onSubmit={(e) => void submit(e)} noValidate>
      <div className="grid grid-cols-2 gap-2">
        <Scope title="Stays open" items={STAYS_OPEN} open />
        <Scope title="Gets locked" items={GETS_LOCKED} open={false} />
      </div>

      <div className="mb-2 mt-4 flex items-center justify-between">
        <p className="text-xs font-semibold text-ink">Choose a 4-digit PIN</p>
        <button
          type="button"
          onClick={() => setVisible((v) => !v)}
          aria-pressed={visible}
          className="inline-flex min-h-[32px] items-center gap-1.5 rounded-lg px-2 text-xs font-medium text-ink-muted hover:text-ink"
        >
          <VisibilityIcon className="h-3.5 w-3.5" aria-hidden="true" />
          {visible ? 'Hide PIN' : 'Show PIN'}
        </button>
      </div>
      <PinPad value={pin} onChange={setPin} label="New 4-digit PIN" visible={visible} disabled={busy} />
      <p className="mt-3 text-center text-xs text-ink-muted">
        Keep it to yourself. Your account password unlocks too.
      </p>

      {error && (
        <p role="alert" className="mt-3 rounded-xl border border-danger/40 bg-danger/10 px-3 py-2 text-xs text-ink">
          {error}
        </p>
      )}
      <button
        type="submit"
        disabled={busy || pin.length !== CASHIER_PIN_LENGTH}
        className="tm-btn-primary tm-disabled mt-4 min-h-[48px] w-full gap-2 px-4 text-sm"
      >
        <Lock className="h-4 w-4" aria-hidden="true" />
        {busy ? 'Locking...' : 'Lock Device'}
      </button>
    </form>
  );
};
