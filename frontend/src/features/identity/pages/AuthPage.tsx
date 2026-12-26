import React, { useEffect, useState } from 'react';
import { Link, Navigate, useNavigate, useSearchParams } from 'react-router-dom';
import {
  ArrowLeft,
  ArrowRight,
  AlertCircle,
  CheckCircle2,
  ChevronDown,
  Loader2,
  Zap,
} from 'lucide-react';
import { useAppActions, useSession, type DemoPresetRole } from '../../../context/AppContext';
import { soundFeedback } from '../../../lib/soundFeedback';
import { safeRedirectPath } from '../../sales/walkUp';
import { displayNameFormatError, NEW_PASSWORD_MIN_LENGTH } from '../accountSettings';
import {
  blocksSubmit,
  displayNameCheckMessage,
  useDisplayNameAvailability,
} from '../useDisplayNameAvailability';
import { AlternativeSignIns } from '../components/AlternativeSignIns';
import { DemoKyuuconModal } from '../components/KyuuconSignIn';
import { DemoPresetPicker, DemoTicketHint } from '../components/DemoPresetPicker';
import { SHOW_DEMO_PREVIEW } from '../demoPreview';
import { EmailOtpStep } from '../components/EmailOtpStep';
import { ForgotPasswordStep } from '../components/ForgotPasswordStep';
import { PasswordInput } from '../components/PasswordInput';
import {
  loadPendingVerification,
  savePendingVerification,
  type PendingVerification,
} from '../emailVerification';
import { isGoogleSsoEnabled } from '../googleSso';
import { authModeFromSearch, LANDING_PATH } from '../../landing/landingRoutes';
import { identityApi } from '../identityApi';
import {
  KYUUCON_COMPLETE_PATH,
  type DemoKyuuconAccount,
  type KyuuconSsoConfig,
} from '../kyuuconSso';

export const AuthPage: React.FC = () => {
  const { currentUser, isDemoMode } = useSession();
  const {
    registerWithEmail,
    loginWithEmail,
    loginWithGoogle,
    loginWithDemoAccount,
    beginKyuuconSignIn,
    demoKyuuconSignIn,
  } = useAppActions();
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  // Same-app deep link to return to after sign-in (e.g. /claim/<token>).
  const afterAuthPath = safeRedirectPath(searchParams.get('redirect')) ?? '/events';

  // Phase 16: "Get Started" / "Set Up Your Booth" link to /auth?mode=register.
  const [mode, setMode] = useState<'login' | 'register'>(() => authModeFromSearch(searchParams));
  const modeParam = searchParams.get('mode');
  useEffect(() => {
    // Follow ?mode= when it changes while /auth stays mounted (e.g. back / forward).
    if (modeParam !== null) setMode(authModeFromSearch(`mode=${modeParam}`));
  }, [modeParam]);
  const [email, setEmail] = useState('');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  // Phase 23: "Forgot password?" replaces the card until the password is changed.
  const [forgot, setForgot] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [demoPreset, setDemoPreset] = useState<DemoPresetRole>('fresh_buyer');
  // Below lg the demo preview sits behind a toggle so sign-in stays above the fold.
  const [demoOpen, setDemoOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  // Phase 21: the account waits for its emailed code (kept across a reload).
  const [pending, setPendingState] = useState<PendingVerification | null>(loadPendingVerification);
  const setPending = (next: PendingVerification | null) => {
    savePendingVerification(next);
    setPendingState(next);
  };
  // Phase 14: live "already taken" check (Demo Mode checks the local users).
  const nameCheck = useDisplayNameAvailability(username, mode === 'register');
  const nameNotice = displayNameCheckMessage(nameCheck);
  const nameBlocked = mode === 'register' && blocksSubmit(nameCheck);
  // Phase 15: "Continue with KYUUCON" (hidden unless the server enables it;
  // Demo Mode opens the simulated KYUUCON account picker).
  const [kyuucon, setKyuucon] = useState<KyuuconSsoConfig | null>(null);
  const [kyuuconBusy, setKyuuconBusy] = useState(false);
  const [demoKyuuconOpen, setDemoKyuuconOpen] = useState(false);

  useEffect(() => {
    let cancelled = false;
    void identityApi.getKyuuconSsoConfig().then((config) => {
      if (!cancelled) setKyuucon(config);
    });
    // Back from KYUUCON via the browser's back button (bfcache): re-enable.
    const onPageShow = (e: PageTransitionEvent) => {
      if (e.persisted) setKyuuconBusy(false);
    };
    window.addEventListener('pageshow', onPageShow);
    return () => {
      cancelled = true;
      window.removeEventListener('pageshow', onPageShow);
    };
  }, []);

  if (currentUser) {
    return <Navigate to={afterAuthPath} replace />;
  }

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (mode === 'register') {
      const nameError = displayNameFormatError(username);
      if (nameError) {
        setError(nameError);
        return;
      }
      if (nameBlocked) return;
    }
    if (!email.trim() || !email.includes('@')) {
      setError('Please enter a valid email address.');
      return;
    }
    if (!password) {
      setError('Please enter your password.');
      return;
    }
    // Only for new passwords: an existing account may still have a shorter one.
    if (mode === 'register' && password.length < NEW_PASSWORD_MIN_LENGTH) {
      setError(`Password must be at least ${NEW_PASSWORD_MIN_LENGTH} characters.`);
      return;
    }

    setError(null);
    setNotice(null);
    setSubmitting(true);
    try {
      await soundFeedback.unlockAudioContext();
      const result =
        mode === 'register'
          ? await registerWithEmail({ email, username, password })
          : await loginWithEmail({ email, password });
      if (result.kind === 'verify') setPending(result.pending);
      else navigate(afterAuthPath, { replace: true });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Sign-in failed.');
    } finally {
      setSubmitting(false);
    }
  };

  const handleDemoContinue = async (chosenPreset: DemoPresetRole = demoPreset) => {
    setError(null);
    setSubmitting(true);
    try {
      await soundFeedback.unlockAudioContext();
      await loginWithDemoAccount(chosenPreset);
      navigate(afterAuthPath, { replace: true });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to launch Interactive Demo Preview.');
    } finally {
      setSubmitting(false);
    }
  };

  const handleKyuuconLogin = async () => {
    setError(null);
    if (!kyuucon?.enabled) return;
    if (kyuucon.mode === 'demo' || isDemoMode) {
      setDemoKyuuconOpen(true);
      return;
    }
    setKyuuconBusy(true);
    try {
      await beginKyuuconSignIn(afterAuthPath);
    } catch (err) {
      setKyuuconBusy(false);
      setError(err instanceof Error ? err.message : 'KYUUCON sign-in failed.');
    }
  };

  const handleDemoKyuuconChoice = async (account: DemoKyuuconAccount) => {
    setKyuuconBusy(true);
    try {
      const outcome = await demoKyuuconSignIn(account);
      setDemoKyuuconOpen(false);
      if (outcome.kind === 'session') {
        navigate(afterAuthPath, { replace: true });
      } else if (outcome.kind === 'verify') {
        setPending(outcome.pending);
      } else {
        const fragment = new URLSearchParams({ onboarding_token: outcome.onboardingToken, next: afterAuthPath });
        navigate(`${KYUUCON_COMPLETE_PATH}#${fragment.toString()}`);
      }
    } catch (err) {
      setDemoKyuuconOpen(false);
      setError(err instanceof Error ? err.message : 'KYUUCON sign-in failed.');
    } finally {
      setKyuuconBusy(false);
    }
  };

  const handleGoogleLogin = async () => {
    setError(null);
    try {
      await loginWithGoogle();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Google sign-in unavailable.');
    }
  };

  return (
    // Phase 16: / is the marketing landing page, so /auth is just the focused card.
    <div className="mx-auto flex min-h-[calc(100vh-4rem)] w-full max-w-md flex-col px-4 py-5 sm:py-10">
      <Link
        to={LANDING_PATH}
        className="mb-3 inline-flex min-h-[36px] w-fit items-center gap-1.5 rounded-lg px-1 text-xs font-semibold text-ink-muted transition hover:text-ink"
      >
        <ArrowLeft className="h-3.5 w-3.5" aria-hidden="true" />
        Back to Home
      </Link>

      {pending ? (
        <div className="rounded-2xl border border-line-strong bg-surface p-5 shadow-2xl shadow-black/20 sm:px-8 sm:py-6">
          <EmailOtpStep
            pending={pending}
            onPending={setPending}
            onVerified={() => {
              savePendingVerification(null);
              navigate(afterAuthPath, { replace: true });
            }}
            onBack={() => {
              setPending(null);
              setPassword('');
              setMode('login');
            }}
          />
        </div>
      ) : forgot ? (
        <div className="rounded-2xl border border-line-strong bg-surface p-5 shadow-2xl shadow-black/20 sm:px-8 sm:py-6">
          <ForgotPasswordStep
            initialEmail={email}
            onBack={() => setForgot(false)}
            onDone={(done) => {
              setForgot(false);
              setMode('login');
              setEmail(done.email);
              setPassword('');
              setNotice(done.message);
            }}
          />
        </div>
      ) : (
        <>
          <div className="rounded-2xl border border-line-strong bg-surface p-5 shadow-2xl shadow-black/20 sm:px-8 sm:py-6">
            <div className="tm-seg grid w-full grid-cols-2">
              <button
                type="button"
                onClick={() => {
                  setMode('login');
                  setError(null);
                }}
                className={`tm-seg-btn min-h-[40px] py-2 text-sm ${mode === 'login' ? 'tm-seg-btn-active' : ''}`}
              >
                Sign In
              </button>
              <button
                type="button"
                onClick={() => {
                  setMode('register');
                  setError(null);
                  setNotice(null);
                }}
                className={`tm-seg-btn min-h-[40px] py-2 text-sm ${mode === 'register' ? 'tm-seg-btn-active' : ''}`}
              >
                Create Account
              </button>
            </div>

            <h1 className="mt-5 text-xl font-semibold text-ink">
              {mode === 'login' ? 'Welcome back' : 'Create your convention pass'}
            </h1>
            <p className="mt-1 text-xs text-ink-muted">
              {mode === 'login'
                ? 'Sign in with your email and password to open your Event Hubs.'
                : 'Your Display Name appears on event leaderboards and the meetup board.'}
            </p>

            {afterAuthPath.startsWith('/claim/') && (
              <p className="mt-3 rounded-xl bg-accent-soft px-3.5 py-2 text-xs font-semibold text-accent-strong">
                Sign in or create an account to claim your receipt. You&apos;ll go straight back to it.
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
                className="mt-4 flex items-start gap-2 rounded-xl bg-accent-soft px-3.5 py-2.5 text-xs font-semibold text-accent-strong"
              >
                <CheckCircle2 className="mt-px h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                {notice}
              </p>
            )}

            <form onSubmit={handleSubmit} noValidate className="mt-4 space-y-3.5">
              {mode === 'register' && (
                <div>
                  <label
                    htmlFor="auth-username"
                    className="mb-1.5 block text-xs font-semibold text-ink-muted"
                  >
                    Display Name
                  </label>
                  <input
                    id="auth-username"
                    type="text"
                    value={username}
                    maxLength={64}
                    autoComplete="nickname"
                    onChange={(e) => {
                      setUsername(e.target.value);
                      if (error) setError(null);
                    }}
                    placeholder="e.g. AkiraCosplay"
                    aria-invalid={nameBlocked || undefined}
                    aria-describedby={nameNotice ? 'auth-username-status' : undefined}
                    className={`tm-input min-h-[44px] w-full px-3.5 py-2.5 text-sm ${
                      nameBlocked ? '!border-danger focus:!border-danger' : ''
                    }`}
                  />
                  {nameNotice && (
                    <p
                      id="auth-username-status"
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
                  )}
                </div>
              )}

              <div>
                <label
                  htmlFor="auth-email"
                  className="mb-1.5 block text-xs font-semibold text-ink-muted"
                >
                  Email Address
                </label>
                <input
                  id="auth-email"
                  type="email"
                  value={email}
                  onChange={(e) => {
                    setEmail(e.target.value);
                    if (error) setError(null);
                  }}
                  placeholder="you@example.com"
                  className="tm-input min-h-[44px] w-full px-3.5 py-2.5 text-sm"
                />
              </div>

              <PasswordInput
                id="auth-password"
                label="Password"
                value={password}
                onChange={(next) => {
                  setPassword(next);
                  if (error) setError(null);
                }}
                placeholder={mode === 'register' ? `Minimum ${NEW_PASSWORD_MIN_LENGTH} characters` : 'Your password'}
                autoComplete={mode === 'register' ? 'new-password' : 'current-password'}
              />
              {mode === 'login' && (
                <div className="!mt-1 text-right">
                  <button
                    type="button"
                    onClick={() => {
                      setForgot(true);
                      setError(null);
                      setNotice(null);
                    }}
                    className="inline-flex min-h-[36px] items-center text-xs font-semibold text-brand-highlight underline-offset-2 hover:underline"
                  >
                    Forgot password?
                  </button>
                </div>
              )}

              {mode === 'register' && (
                <div className="flex items-center gap-2 rounded-xl border border-line bg-raised px-3 py-2 text-xs text-ink-muted">
                  <CheckCircle2 className="h-4 w-4 shrink-0 text-ink-muted" />
                  <span>
                    Starts as a <strong>Visitor Pass</strong>. Register as a Tenant anytime from your account
                    menu, then join events as a booth.
                  </span>
                </div>
              )}

              <button
                type="submit"
                disabled={submitting || nameBlocked}
                className="tm-disabled tm-btn-primary min-h-[44px] w-full gap-2 px-4 py-2.5 text-sm"
              >
                <span>
                  {submitting
                    ? 'Please wait...'
                    : mode === 'login'
                      ? 'Sign In'
                      : 'Create Account'}
                </span>
                <ArrowRight className="h-4 w-4" />
              </button>
            </form>

            <AlternativeSignIns
              google={isGoogleSsoEnabled()}
              kyuucon={Boolean(kyuucon?.enabled)}
              kyuuconBusy={kyuuconBusy}
              onGoogle={() => void handleGoogleLogin()}
              onKyuucon={() => void handleKyuuconLogin()}
            />
            <DemoKyuuconModal
              isOpen={demoKyuuconOpen}
              onClose={() => setDemoKyuuconOpen(false)}
              onChoose={(account) => void handleDemoKyuuconChoice(account)}
              busy={kyuuconBusy}
            />
          </div>

          {/* Compact, collapsed demo entry under the card (quieter than Sign In). */}
          {SHOW_DEMO_PREVIEW && (
            <div className="mt-4 rounded-2xl border border-line/60 bg-surface/80 px-4 py-1">
              <button
                type="button"
                onClick={() => setDemoOpen((open) => !open)}
                aria-expanded={demoOpen}
                aria-controls="auth-demo-preview"
                className="flex min-h-[44px] w-full items-center justify-between gap-2 text-left"
              >
                <span className="flex items-center gap-2 text-sm font-semibold text-ink">
                  <Zap className="h-4 w-4 text-ink-muted" aria-hidden="true" />
                  Try Interactive Demo
                </span>
                <span className="flex items-center gap-2">
                  <span className="text-[11px] font-medium text-ink-muted">
                    {isDemoMode ? 'Offline-Ready' : 'Quick Preview'}
                  </span>
                  <ChevronDown
                    className={`h-4 w-4 shrink-0 text-ink-muted transition ${demoOpen ? 'rotate-180' : ''}`}
                    aria-hidden="true"
                  />
                </span>
              </button>
              {demoOpen && (
                <div id="auth-demo-preview" className="pb-4">
                  <p className="text-xs text-ink-muted">
                    <DemoTicketHint />
                  </p>
                  <DemoPresetPicker
                    value={demoPreset}
                    onChange={setDemoPreset}
                    onLaunch={() => void handleDemoContinue(demoPreset)}
                    busy={submitting}
                  />
                </div>
              )}
            </div>
          )}
        </>
      )}
    </div>
  );
};
