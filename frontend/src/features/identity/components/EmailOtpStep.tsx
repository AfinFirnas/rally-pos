import React, { useEffect, useRef, useState } from 'react';
import { ArrowLeft, ArrowRight, MailCheck, RotateCw } from 'lucide-react';
import { useAppActions } from '../../../context/AppContext';
import { useNow } from '../../../lib/useNow';
import { ApiHttpError } from '../../../services/api/http';
import { formatCountdown } from '../../sales/walkUp';
import {
  backspaceOtp,
  completeOtp,
  EMPTY_OTP,
  OTP_LENGTH,
  pasteOtp,
  retryAfterSeconds,
  typeOtp,
  type OtpDigits,
  type OtpEdit,
  type PendingVerification,
} from '../emailVerification';

interface EmailOtpStepProps {
  pending: PendingVerification;
  /** Another code was sent, perhaps to a corrected address. */
  onPending: (pending: PendingVerification) => void;
  onVerified: () => void;
  /** Back to the sign-in form. */
  onBack: () => void;
}

const messageOf = (err: unknown) =>
  err instanceof Error ? err.message : 'Something went wrong. Please try again.';

/** "Resend code" with the seconds left. Alone, so only it re-renders every second. */
const ResendButton: React.FC<{ resendAtMs: number; busy: boolean; onResend: () => void }> = ({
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

/** Enter the 6-digit code from the email. The last digit submits it. */
export const EmailOtpStep: React.FC<EmailOtpStepProps> = ({ pending, onPending, onVerified, onBack }) => {
  const { verifyEmailOtp, resendEmailOtp } = useAppActions();
  const [digits, setDigits] = useState<OtpDigits>(EMPTY_OTP);
  const [busy, setBusy] = useState<'verify' | 'resend' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  /** The sign-up itself is over: only going back helps. */
  const [ended, setEnded] = useState(false);
  const [newEmail, setNewEmail] = useState<string | null>(null);
  const boxes = useRef<Array<HTMLInputElement | null>>([]);
  const verifying = useRef(false);

  const fail = (err: unknown) => {
    setNotice(null);
    setError(messageOf(err));
    if (err instanceof ApiHttpError && (err.code === 'SIGN_UP_ENDED' || err.code === 'EMAIL_ALREADY_VERIFIED')) {
      setEnded(true);
    }
  };

  const verify = async (code: string) => {
    if (verifying.current) return;
    verifying.current = true;
    setBusy('verify');
    setError(null);
    try {
      await verifyEmailOtp(pending, code);
      onVerified();
    } catch (err) {
      fail(err);
      setDigits(EMPTY_OTP);
      boxes.current[0]?.focus();
    } finally {
      verifying.current = false;
      setBusy(null);
    }
  };

  const apply = (edit: OtpEdit) => {
    setDigits(edit.digits);
    setError(null);
    boxes.current[edit.focus]?.focus();
    const code = completeOtp(edit.digits);
    if (code) void verify(code);
  };

  const resend = async (toEmail?: string) => {
    setBusy('resend');
    setError(null);
    setNotice(null);
    try {
      const next = await resendEmailOtp(pending, toEmail);
      onPending(next);
      setDigits(EMPTY_OTP);
      setNewEmail(null);
      setNotice(`We sent a new code to ${next.email}. Earlier codes no longer work.`);
      boxes.current[0]?.focus();
    } catch (err) {
      fail(err);
      const wait = retryAfterSeconds(err);
      // A pause for another address says nothing about this one.
      if (wait !== null && !toEmail) onPending({ ...pending, resendAtMs: Date.now() + wait * 1000 });
    } finally {
      setBusy(null);
    }
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const code = completeOtp(digits);
    if (code) void verify(code);
    else setError(`Enter all ${OTP_LENGTH} digits of the code.`);
  };

  const handleNewEmail = (e: React.FormEvent) => {
    e.preventDefault();
    const email = (newEmail ?? '').trim().toLowerCase();
    if (!email.includes('@')) setError('Please enter a valid email address.');
    else if (email === pending.email) setNewEmail(null);
    else void resend(email);
  };

  return (
    <div>
      <div className="flex items-center gap-3">
        <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-accent-soft text-accent-strong">
          <MailCheck className="h-5 w-5" aria-hidden="true" />
        </span>
        <h1 className="text-xl font-semibold text-ink">Verify your email</h1>
      </div>
      <p className="mt-3 text-sm text-ink-muted">
        {pending.codeSent ? 'Enter the 6-digit code we sent to ' : 'We have not sent a code yet to '}
        <strong className="font-semibold text-ink [overflow-wrap:anywhere]">{pending.email}</strong>.{' '}
        {pending.codeSent ? 'It works for 10 minutes. Check your spam folder too.' : 'Use Resend code below to try again.'}
      </p>

      {pending.demoCode && (
        <p
          data-testid="demo-otp-notice"
          className="mt-3 rounded-xl border border-dashed border-line-strong bg-raised px-3.5 py-2 text-xs text-ink-muted"
        >
          Demo Mode sends no email. Your code is{' '}
          <strong className="font-mono text-sm tracking-widest text-ink">{pending.demoCode}</strong>
        </p>
      )}

      {error && (
        <div
          role="alert"
          className="mt-4 rounded-xl border border-danger/40 bg-danger/10 px-3.5 py-2.5 text-xs font-medium text-ink"
        >
          {error}
        </div>
      )}
      {notice && (
        <p
          role="status"
          className="mt-4 rounded-xl bg-accent-soft px-3.5 py-2.5 text-xs font-semibold text-accent-strong [overflow-wrap:anywhere]"
        >
          {notice}
        </p>
      )}

      {!ended && (
        <>
          <form onSubmit={handleSubmit} noValidate className="mt-4 space-y-3.5">
            <div role="group" aria-label="6-digit code" className="grid grid-cols-6 gap-1.5 sm:gap-2.5">
              {digits.map((digit, i) => (
                <input
                  key={i}
                  ref={(el) => {
                    boxes.current[i] = el;
                  }}
                  type="text"
                  inputMode="numeric"
                  autoComplete={i === 0 ? 'one-time-code' : 'off'}
                  autoFocus={i === 0}
                  value={digit}
                  readOnly={busy === 'verify'}
                  aria-label={`Digit ${i + 1}`}
                  aria-invalid={Boolean(error) || undefined}
                  onFocus={(e) => e.target.select()}
                  onChange={(e) => apply(typeOtp(digits, i, e.target.value))}
                  onPaste={(e) => {
                    e.preventDefault();
                    if (busy !== 'verify') apply(pasteOtp(digits, i, e.clipboardData.getData('text')));
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'Backspace' && !digit) {
                      e.preventDefault();
                      apply(backspaceOtp(digits, i));
                    } else if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
                      e.preventDefault();
                      boxes.current[i + (e.key === 'ArrowLeft' ? -1 : 1)]?.focus();
                    }
                  }}
                  className="tm-input min-h-[52px] w-full min-w-0 px-0 text-center font-mono text-xl font-semibold tabular-nums"
                />
              ))}
            </div>
            <button
              type="submit"
              disabled={busy !== null}
              className="tm-disabled tm-btn-primary min-h-[44px] w-full gap-2 px-4 py-2.5 text-sm"
            >
              <span>{busy === 'verify' ? 'Checking...' : 'Verify and Continue'}</span>
              <ArrowRight className="h-4 w-4" aria-hidden="true" />
            </button>
          </form>

          <div className="mt-3">
            <ResendButton
              // A new deadline starts a new countdown.
              key={pending.resendAtMs}
              resendAtMs={pending.resendAtMs}
              busy={busy !== null}
              onResend={() => void resend()}
            />
          </div>

          {newEmail !== null && (
            <form onSubmit={handleNewEmail} noValidate className="mt-4 space-y-2 border-t border-line pt-4">
              <label htmlFor="otp-new-email" className="block text-xs font-semibold text-ink-muted">
                Correct email address
              </label>
              <input
                id="otp-new-email"
                type="email"
                autoComplete="email"
                autoFocus
                value={newEmail}
                onChange={(e) => setNewEmail(e.target.value)}
                className="tm-input min-h-[44px] w-full px-3.5 py-2.5 text-sm"
              />
              <button
                type="submit"
                disabled={busy !== null}
                className="tm-disabled tm-btn-secondary min-h-[44px] w-full px-4 text-xs"
              >
                {busy === 'resend' ? 'Sending...' : 'Send code to this address'}
              </button>
            </form>
          )}
        </>
      )}

      <div className="mt-3 flex flex-wrap items-center justify-between gap-x-4">
        <button
          type="button"
          onClick={onBack}
          className="inline-flex min-h-[44px] items-center gap-1.5 text-xs font-semibold text-ink-muted hover:text-ink"
        >
          <ArrowLeft className="h-3.5 w-3.5" aria-hidden="true" />
          Back to Sign In
        </button>
        {!ended && newEmail === null && (
          <button
            type="button"
            onClick={() => setNewEmail(pending.email)}
            className="inline-flex min-h-[44px] items-center text-xs font-semibold text-brand-highlight underline-offset-2 hover:underline"
          >
            Wrong email? Change it
          </button>
        )}
      </div>
    </div>
  );
};
