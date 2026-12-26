import React, { useEffect, useState } from 'react';
import { RotateCw } from 'lucide-react';
import { useNow } from '../../../lib/useNow';
import { formatCountdown } from '../../sales/walkUp';

/**
 * "Resend code" with the seconds left. Alone, so only it re-renders every
 * second. Give it `key={resendAtMs}`: a new deadline starts a new countdown.
 */
export const ResendButton: React.FC<{ resendAtMs: number; busy: boolean; onResend: () => void }> = ({
  resendAtMs,
  busy,
  onResend,
}) => {
  const [waiting, setWaiting] = useState(() => resendAtMs > Date.now());
  const nowMs = useNow(waiting);
  const secondsLeft = Math.max(0, Math.ceil((resendAtMs - nowMs) / 1000));
  useEffect(() => setWaiting(resendAtMs > Date.now()), [resendAtMs, secondsLeft]);
  return (
    <button
      type="button"
      onClick={onResend}
      disabled={busy || secondsLeft > 0}
      className="tm-disabled tm-btn-ghost min-h-[44px] w-full gap-2 px-4 py-2.5 text-xs tabular-nums"
    >
      <RotateCw className="h-3.5 w-3.5" aria-hidden="true" />
      {secondsLeft > 0 ? `Resend code in ${formatCountdown(secondsLeft)}` : 'Resend code'}
    </button>
  );
};
