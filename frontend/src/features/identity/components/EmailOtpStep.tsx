import React, { useRef, useState } from 'react';
import { ArrowLeft, ArrowRight, MailCheck } from 'lucide-react';
import { useAppActions } from '../../../context/AppContext';
import { ApiHttpError } from '../../../services/api/http';
import {
  completeOtp,
  EMPTY_OTP,
  OTP_LENGTH,
  retryAfterSeconds,
  type OtpDigits,
  type PendingVerification,
} from '../emailVerification';
import { DemoCodeNotice } from './DemoCodeNotice';
import { OtpBoxes, type OtpBoxesHandle } from './OtpBoxes';
import { ResendButton } from './ResendButton';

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
  const boxes = useRef<OtpBoxesHandle>(null);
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
      boxes.current?.focusFirst();
    } finally {
      verifying.current = false;
      setBusy(null);
    }
  };

  const enter = (next: OtpDigits) => {
    setDigits(next);
    setError(null);
    const code = completeOtp(next);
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
      boxes.current?.focusFirst();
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

      {pending.demoCode && <DemoCodeNotice code={pending.demoCode} />}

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
            <OtpBoxes
              ref={boxes}
              digits={digits}
              onDigits={enter}
              readOnly={busy === 'verify'}
              invalid={Boolean(error)}
            />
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
