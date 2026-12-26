import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import { AlertCircle, ArrowRight, BadgeCheck, CheckCircle2, Loader2, Mail } from 'lucide-react';
import { useAppActions } from '../../../context/AppContext';
import { KyuuconMark } from '../components/KyuuconSignIn';
import { displayNameFormatError } from '../accountSettings';
import {
  isSyntheticKyuuconEmail,
  parseKyuuconFragment,
  readOnboardingClaims,
  suggestDisplayName,
  type KyuuconOnboardingClaims,
} from '../kyuuconSso';
import {
  blocksSubmit,
  displayNameCheckMessage,
  useDisplayNameAvailability,
} from '../useDisplayNameAvailability';
import { authPathFor, safeRedirectPath } from '../../sales/walkUp';
import { soundFeedback } from '../../../lib/soundFeedback';
import { ApiHttpError } from '../../../services/api/http';
import { savePendingVerification, type PendingVerification } from '../emailVerification';

type Stage =
  | { kind: 'loading' }
  | { kind: 'error'; message: string }
  | { kind: 'linked' }
  | { kind: 'onboarding'; token: string; claims: KyuuconOnboardingClaims | null };

/**
 * /auth/kyuucon/complete: where the KYUUCON callback (or the Demo Mode modal)
 * lands. A #login_ticket signs a known KYUUCON user straight in; an
 * #onboarding_token shows the 1-step "pick your display name" screen. An
 * address KYUUCON has not verified gets a code, entered on /auth.
 */
export const KyuuconCompletePage: React.FC = () => {
  const { completeKyuuconLoginTicket, finishKyuuconOnboarding } = useAppActions();
  const location = useLocation();
  const navigate = useNavigate();
  const [stage, setStage] = useState<Stage>({ kind: 'loading' });
  const [nextPath, setNextPath] = useState('/events');
  const [displayName, setDisplayName] = useState('');
  const [email, setEmail] = useState('');
  /** KYUUCON's own address cannot be used as it is: ask for one. */
  const [askEmail, setAskEmail] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const handled = useRef(false);

  const onboarding = stage.kind === 'onboarding';
  const nameCheck = useDisplayNameAvailability(displayName, onboarding);
  const nameNotice = displayNameCheckMessage(nameCheck);
  const nameBlocked = onboarding && blocksSubmit(nameCheck);

  const enterCode = useCallback(
    (pending: PendingVerification, next: string) => {
      savePendingVerification(pending);
      navigate(authPathFor(next), { replace: true });
    },
    [navigate]
  );

  useEffect(() => {
    if (handled.current) return;
    handled.current = true;
    const fragment = parseKyuuconFragment(location.hash);
    // Tickets must not linger in the address bar or history.
    if (location.hash) window.history.replaceState(window.history.state, '', location.pathname);
    const next = safeRedirectPath(fragment.next) ?? '/events';
    setNextPath(next);

    if (fragment.error) {
      setStage({ kind: 'error', message: fragment.error });
    } else if (fragment.loginTicket) {
      completeKyuuconLoginTicket(fragment.loginTicket)
        .then((result) => {
          if (result.kind === 'verify') enterCode(result.pending, next);
          else if (fragment.linked) setStage({ kind: 'linked' });
          else navigate(next, { replace: true });
        })
        .catch((err: unknown) =>
          setStage({ kind: 'error', message: err instanceof Error ? err.message : 'KYUUCON sign-in failed.' })
        );
    } else if (fragment.onboardingToken) {
      const claims = readOnboardingClaims(fragment.onboardingToken);
      setDisplayName(suggestDisplayName(claims?.name));
      if (!claims?.email || !claims.email_verified) {
        setAskEmail(true);
        setEmail(claims?.email ?? '');
      }
      setStage({ kind: 'onboarding', token: fragment.onboardingToken, claims });
    } else {
      setStage({ kind: 'error', message: 'This KYUUCON sign-in link is incomplete. Please try again.' });
    }
  }, [location.hash, location.pathname, completeKyuuconLoginTicket, enterCode, navigate]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (stage.kind !== 'onboarding') return;
    const formatError = displayNameFormatError(displayName);
    if (formatError) {
      setSubmitError(formatError);
      return;
    }
    if (nameBlocked) return;
    if (askEmail && !email.includes('@')) {
      setSubmitError('Please enter a valid email address.');
      return;
    }
    setSubmitError(null);
    setSubmitting(true);
    try {
      await soundFeedback.unlockAudioContext();
      const result = await finishKyuuconOnboarding(stage.token, displayName, askEmail ? email : undefined);
      if (result.kind === 'verify') enterCode(result.pending, nextPath);
      else navigate(nextPath, { replace: true });
    } catch (err) {
      if (err instanceof ApiHttpError && (err.code === 'EMAIL_REQUIRED' || err.code === 'EMAIL_TAKEN')) setAskEmail(true);
      setSubmitError(err instanceof Error ? err.message : 'Could not finish KYUUCON sign-in.');
    } finally {
      setSubmitting(false);
    }
  };

  const kyuuconEmail = stage.kind === 'onboarding' ? stage.claims?.email ?? null : null;
  const showEmail = kyuuconEmail && !isSyntheticKyuuconEmail(kyuuconEmail);

  return (
    <div className="mx-auto flex min-h-[calc(100vh-4rem)] max-w-md items-start px-4 py-8 sm:items-center">
      <div className="w-full rounded-2xl border border-line-strong bg-surface p-5 shadow-2xl shadow-black/20 sm:p-7">
        <div className="flex items-center gap-2.5">
          <KyuuconMark className="h-8 w-8 text-sm" />
          <div>
            <p className="text-[11px] font-semibold uppercase tracking-wider text-ink-muted">KYUUCON Account</p>
            <h1 className="text-lg font-semibold text-ink">
              {stage.kind === 'onboarding'
                ? 'Finish KYUUCON Sign-In'
                : stage.kind === 'linked'
                  ? 'KYUUCON is connected'
                  : 'Signing you in'}
            </h1>
          </div>
        </div>

        {stage.kind === 'loading' && (
          <p role="status" className="mt-6 flex items-center gap-2 text-sm text-ink-muted">
            <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
            Connecting your KYUUCON account...
          </p>
        )}

        {stage.kind === 'error' && (
          <div className="mt-5 space-y-4">
            <div
              role="alert"
              className="flex items-start gap-2 rounded-xl border border-danger/40 bg-danger/10 px-3.5 py-2.5 text-xs font-medium text-ink"
            >
              <AlertCircle className="mt-px h-4 w-4 shrink-0 text-danger" aria-hidden="true" />
              <span>{stage.message}</span>
            </div>
            <Link to="/auth" className="tm-btn-primary min-h-[44px] w-full gap-2 px-4 py-2.5 text-sm">
              Back to Sign In
            </Link>
          </div>
        )}

        {stage.kind === 'linked' && (
          <div className="mt-5 space-y-4">
            <p role="status" className="text-sm text-ink-muted">
              This KYUUCON account now signs you in to your existing RallyPOS account. To keep it safe, the old
              RallyPOS password no longer works and your other devices were signed out.
            </p>
            <button
              type="button"
              onClick={() => navigate(nextPath, { replace: true })}
              className="tm-btn-primary min-h-[44px] w-full gap-2 px-4 py-2.5 text-sm"
            >
              <span>Continue to RallyPOS</span>
              <ArrowRight className="h-4 w-4" aria-hidden="true" />
            </button>
          </div>
        )}

        {stage.kind === 'onboarding' && (
          <form onSubmit={handleSubmit} noValidate className="mt-5 space-y-4">
            <div className="flex flex-wrap items-center gap-2 rounded-xl border border-line bg-raised px-3 py-2.5">
              <span
                data-testid="kyuucon-verified-badge"
                className="inline-flex items-center gap-1 rounded-full bg-accent-soft px-2 py-0.5 text-[11px] font-bold text-accent-strong"
              >
                <BadgeCheck className="h-3.5 w-3.5" aria-hidden="true" />
                KYUUCON verified
              </span>
              {showEmail ? (
                <span className="flex min-w-0 items-center gap-1.5 text-xs text-ink">
                  <Mail className="h-3.5 w-3.5 shrink-0 text-ink-muted" aria-hidden="true" />
                  <span className="truncate" aria-label="KYUUCON email (read-only)">
                    {kyuuconEmail}
                  </span>
                  {stage.claims && !stage.claims.email_verified && (
                    <span className="text-[11px] text-ink-muted">(unverified)</span>
                  )}
                </span>
              ) : (
                <span className="text-xs text-ink-muted">Signed in with KYUUCON</span>
              )}
            </div>

            <div>
              <label htmlFor="kyuucon-display-name" className="mb-1.5 block text-xs font-semibold text-ink-muted">
                Display Name / Username
              </label>
              <input
                id="kyuucon-display-name"
                type="text"
                value={displayName}
                maxLength={64}
                autoComplete="nickname"
                autoFocus
                onChange={(e) => {
                  setDisplayName(e.target.value);
                  if (submitError) setSubmitError(null);
                }}
                placeholder="e.g. AkiraCosplay"
                aria-invalid={nameBlocked || undefined}
                aria-describedby="kyuucon-display-name-help"
                className={`tm-input min-h-[44px] w-full px-3.5 py-2.5 text-sm ${
                  nameBlocked ? '!border-danger focus:!border-danger' : ''
                }`}
              />
              <div id="kyuucon-display-name-help">
                {nameNotice ? (
                  <p
                    role="status"
                    aria-live="polite"
                    data-state={nameCheck.status}
                    className={`mt-1.5 flex items-start gap-1.5 text-xs ${
                      nameBlocked
                        ? 'font-semibold text-danger-300'
                        : nameCheck.status === 'available'
                          ? 'font-medium text-success-300'
                          : 'text-ink-dim'
                    }`}
                  >
                    {nameBlocked ? (
                      <AlertCircle className="mt-px h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                    ) : nameCheck.status === 'available' ? (
                      <CheckCircle2 className="mt-px h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                    ) : (
                      <Loader2 className="mt-px h-3.5 w-3.5 shrink-0 animate-spin" aria-hidden="true" />
                    )}
                    <span>{nameNotice}</span>
                  </p>
                ) : (
                  <p className="mt-1.5 text-xs text-ink-dim">
                    Shown on event leaderboards and the meetup board. 2–32 characters.
                  </p>
                )}
              </div>
            </div>

            {askEmail && (
              <div>
                <label htmlFor="kyuucon-email" className="mb-1.5 block text-xs font-semibold text-ink-muted">
                  Email Address
                </label>
                <input
                  id="kyuucon-email"
                  type="email"
                  autoComplete="email"
                  value={email}
                  onChange={(e) => {
                    setEmail(e.target.value);
                    if (submitError) setSubmitError(null);
                  }}
                  placeholder="you@example.com"
                  aria-describedby="kyuucon-email-help"
                  className="tm-input min-h-[44px] w-full px-3.5 py-2.5 text-sm"
                />
                <p id="kyuucon-email-help" className="mt-1.5 text-xs text-ink-dim">
                  We&rsquo;ll send a 6-digit code to confirm it.
                </p>
              </div>
            )}

            {submitError && (
              <div
                role="alert"
                className="rounded-xl border border-danger/40 bg-danger/10 px-3.5 py-2.5 text-xs font-medium text-ink"
              >
                {submitError}
              </div>
            )}

            <button
              type="submit"
              disabled={submitting || nameBlocked}
              className="tm-disabled tm-btn-primary min-h-[44px] w-full gap-2 px-4 py-2.5 text-sm"
            >
              <span>{submitting ? 'Please wait...' : 'Continue to RallyPOS'}</span>
              <ArrowRight className="h-4 w-4" aria-hidden="true" />
            </button>
            <p className="text-center text-[11px] text-ink-dim">
              Your account starts as a Visitor Pass. No RallyPOS password needed: sign in with KYUUCON anytime.
            </p>
          </form>
        )}
      </div>
    </div>
  );
};
