import React, { useRef, useState } from 'react';
import { ArrowLeft, ArrowRight, KeyRound } from 'lucide-react';
import { ApiHttpError } from '../../../services/api/http';
import { useSession } from '../../../context/AppContext';
import { NEW_PASSWORD_MIN_LENGTH, newPasswordError } from '../accountSettings';
import { completeOtp, EMPTY_OTP, OTP_LENGTH, retryAfterSeconds, type OtpDigits } from '../emailVerification';
import { identityApi } from '../identityApi';
import { DemoCodeNotice } from './DemoCodeNotice';
import { OtpBoxes, type OtpBoxesHandle } from './OtpBoxes';
import { PasswordInput } from './PasswordInput';
import { ResendButton } from './ResendButton';

/** The address a code was asked for. Whether it has an account is not known. */
export interface ResetRequest {
  email: string;
  resendAtMs: number;
  demoCode?: string;
}

/** What is wrong with the second step's form, or null. */
export function resetFormError(digits: OtpDigits, password: string, confirmation: string): string | null {
  if (!completeOtp(digits)) return `Enter all ${OTP_LENGTH} digits of the code.`;
  const problem = newPasswordError(password);
  if (problem) return problem;
  return password === confirmation ? null : 'New passwords do not match.';
}

interface ForgotPasswordStepProps {
  initialEmail: string;
  onBack: () => void;
  onDone: (result: { email: string; message: string }) => void;
  /** For tests: start at the second step. */
  initialRequest?: ResetRequest;
}

const messageOf = (err: unknown) =>
  err instanceof Error ? err.message : 'Something went wrong. Please try again.';

/** Forgot password: ask for a code by email, then enter it with the new password. */
export const ForgotPasswordStep: React.FC<ForgotPasswordStepProps> = ({
  initialEmail,
  onBack,
  onDone,
  initialRequest,
}) => {
  const { isDemoMode } = useSession();
  const [email, setEmail] = useState(initialRequest?.email ?? initialEmail);
  const [request, setRequest] = useState<ResetRequest | null>(initialRequest ?? null);
  const [digits, setDigits] = useState<OtpDigits>(EMPTY_OTP);
  const [password, setPassword] = useState('');
  const [confirmation, setConfirmation] = useState('');
  const [busy, setBusy] = useState<'send' | 'reset' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const boxes = useRef<OtpBoxesHandle>(null);

  const sendCode = async (address: string) => {
    setBusy('send');
    setError(null);
    setNotice(null);
    try {
      const sent = await identityApi.forgotPassword(address);
      setRequest({ email: address, resendAtMs: sent.resendAtMs, demoCode: sent.demoCode });
      setDigits(EMPTY_OTP);
      setNotice(sent.message);
      boxes.current?.focusFirst();
    } catch (err) {
      const wait = retryAfterSeconds(err);
      if (wait !== null && err instanceof ApiHttpError && err.code === 'OTP_COOLDOWN') {
        // Asked a moment ago (e.g. before a reload): that code still works.
        setRequest((prev) => ({
          email: address,
          resendAtMs: Date.now() + wait * 1000,
          demoCode: prev?.email === address ? prev.demoCode : undefined,
        }));
        setNotice('A code was requested less than a minute ago. Enter it here, or resend when the timer ends.');
      } else {
        setError(messageOf(err));
      }
    } finally {
      setBusy(null);
    }
  };

  const handleEmail = (e: React.FormEvent) => {
    e.preventDefault();
    const address = email.trim().toLowerCase();
    if (!address.includes('@')) setError('Please enter a valid email address.');
    else void sendCode(address);
  };

  const handleReset = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!request) return;
    const problem = resetFormError(digits, password, confirmation);
    if (problem) {
      setNotice(null);
      setError(problem);
      return;
    }
    setBusy('reset');
    setError(null);
    setNotice(null);
    try {
      const { message } = await identityApi.resetPassword({
        email: request.email,
        code: completeOtp(digits) as string,
        newPassword: password,
      });
      onDone({ email: request.email, message });
    } catch (err) {
      setError(messageOf(err));
      setBusy(null);
      if (err instanceof ApiHttpError && err.code === 'OTP_INVALID') {
        setDigits(EMPTY_OTP);
        boxes.current?.focusFirst();
      }
    }
  };

  return (
    <div>
      <div className="flex items-center gap-3">
        <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-accent-soft text-accent-strong">
          <KeyRound className="h-5 w-5" aria-hidden="true" />
        </span>
        <h1 className="text-xl font-semibold text-ink">{request ? 'Choose a new password' : 'Forgot your password?'}</h1>
      </div>
      <p className="mt-3 text-sm text-ink-muted">
        {request ? (
          <>
            Enter the 6-digit code for{' '}
            <strong className="font-semibold text-ink [overflow-wrap:anywhere]">{request.email}</strong>. It works for 10
            minutes. Check your spam folder too.
          </>
        ) : (
          'Enter the email address of your account. We will send you a 6-digit code to set a new password.'
        )}
      </p>

      {error && (
        <div
          role="alert"
          className="mt-4 rounded-xl border border-danger/40 bg-danger/10 px-3.5 py-2.5 text-xs font-medium text-ink"
        >
          {error}
        </div>
      )}
      {notice && (
        <p role="status" className="mt-4 rounded-xl bg-accent-soft px-3.5 py-2.5 text-xs font-semibold text-accent-strong">
          {notice}
        </p>
      )}

      {request ? (
        <>
          {request.demoCode ? (
            <DemoCodeNotice code={request.demoCode} />
          ) : (
            isDemoMode && (
              <p className="mt-3 rounded-xl border border-dashed border-line-strong bg-raised px-3.5 py-2 text-xs text-ink-muted">
                Demo Mode sends no email. A code appears here if this address has a demo account.
              </p>
            )
          )}
          <form onSubmit={(e) => void handleReset(e)} noValidate className="mt-4 space-y-3.5">
            <OtpBoxes
              ref={boxes}
              digits={digits}
              onDigits={(next) => {
                setDigits(next);
                setError(null);
              }}
              readOnly={busy === 'reset'}
            />
            <PasswordInput
              id="reset-password"
              label="New password"
              value={password}
              onChange={setPassword}
              autoComplete="new-password"
              placeholder={`Minimum ${NEW_PASSWORD_MIN_LENGTH} characters`}
            />
            <PasswordInput
              id="reset-password-confirm"
              label="Confirm new password"
              value={confirmation}
              onChange={setConfirmation}
              autoComplete="new-password"
              placeholder="Type it again"
            />
            <button
              type="submit"
              disabled={busy !== null}
              className="tm-disabled tm-btn-primary min-h-[44px] w-full gap-2 px-4 py-2.5 text-sm"
            >
              <span>{busy === 'reset' ? 'Please wait...' : 'Change Password'}</span>
              <ArrowRight className="h-4 w-4" aria-hidden="true" />
            </button>
          </form>
          <div className="mt-3">
            <ResendButton
              key={request.resendAtMs}
              resendAtMs={request.resendAtMs}
              busy={busy !== null}
              onResend={() => void sendCode(request.email)}
            />
          </div>
        </>
      ) : (
        <form onSubmit={handleEmail} noValidate className="mt-4 space-y-3.5">
          <div>
            <label htmlFor="forgot-email" className="mb-1.5 block text-xs font-semibold text-ink-muted">
              Email Address
            </label>
            <input
              id="forgot-email"
              type="email"
              autoComplete="email"
              autoFocus
              value={email}
              onChange={(e) => {
                setEmail(e.target.value);
                setError(null);
              }}
              placeholder="you@example.com"
              className="tm-input min-h-[44px] w-full px-3.5 py-2.5 text-sm"
            />
          </div>
          <button
            type="submit"
            disabled={busy !== null}
            className="tm-disabled tm-btn-primary min-h-[44px] w-full gap-2 px-4 py-2.5 text-sm"
          >
            <span>{busy === 'send' ? 'Sending...' : 'Send Reset Code'}</span>
            <ArrowRight className="h-4 w-4" aria-hidden="true" />
          </button>
        </form>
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
        {request && (
          <button
            type="button"
            onClick={() => {
              setRequest(null);
              setError(null);
              setNotice(null);
            }}
            className="inline-flex min-h-[44px] items-center text-xs font-semibold text-brand-highlight underline-offset-2 hover:underline"
          >
            Use another email
          </button>
        )}
      </div>
    </div>
  );
};
