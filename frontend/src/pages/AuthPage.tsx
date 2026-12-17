import React, { useEffect, useState } from 'react';
import { Navigate, useNavigate, useSearchParams } from 'react-router-dom';
import {
  ArrowRight,
  AlertCircle,
  CheckCircle2,
  ChevronDown,
  Eye,
  EyeOff,
  Loader2,
  QrCode,
  Shield,
  ShoppingBag,
  Sparkles,
  Store,
  Zap,
} from 'lucide-react';
import { type DemoPresetRole, useApp } from '../context/AppContext';
import { soundFeedback } from '../lib/soundFeedback';
import { safeRedirectPath } from '../lib/walkUp';
import { displayNameFormatError } from '../lib/accountSettings';
import {
  blocksSubmit,
  displayNameCheckMessage,
  useDisplayNameAvailability,
} from '../lib/useDisplayNameAvailability';
import { DemoKyuuconModal, KyuuconButton } from '../components/auth/KyuuconSignIn';
import { apiClient } from '../services/apiClient';
import {
  KYUUCON_COMPLETE_PATH,
  type DemoKyuuconAccount,
  type KyuuconSsoConfig,
} from '../lib/kyuuconSso';

export const AuthPage: React.FC = () => {
  const {
    currentUser,
    isDemoMode,
    registerWithEmail,
    loginWithEmail,
    loginWithGoogle,
    loginWithDemoAccount,
    beginKyuuconSignIn,
    demoKyuuconSignIn,
  } = useApp();
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  // Same-app deep link to return to after sign-in (e.g. /claim/<token>).
  const afterAuthPath = safeRedirectPath(searchParams.get('redirect')) ?? '/events';

  const [mode, setMode] = useState<'login' | 'register'>('login');
  const [email, setEmail] = useState('');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [demoPreset, setDemoPreset] = useState<DemoPresetRole>('fresh_buyer');
  // Below lg the demo preview sits behind a toggle so sign-in stays above the fold.
  const [demoOpen, setDemoOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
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
    void apiClient.getKyuuconSsoConfig().then((config) => {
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
    if (password.length < 6) {
      setError('Password must be at least 6 characters.');
      return;
    }

    setError(null);
    setSubmitting(true);
    try {
      await soundFeedback.unlockAudioContext();
      if (mode === 'register') {
        await registerWithEmail({ email, username, password });
      } else {
        await loginWithEmail({ email, password });
      }
      navigate(afterAuthPath, { replace: true });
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

  const handleKyuuconLogin = () => {
    setError(null);
    if (!kyuucon?.enabled) return;
    if (kyuucon.mode === 'demo' || isDemoMode) {
      setDemoKyuuconOpen(true);
      return;
    }
    setKyuuconBusy(true);
    beginKyuuconSignIn(afterAuthPath);
  };

  const handleDemoKyuuconChoice = async (account: DemoKyuuconAccount) => {
    setKyuuconBusy(true);
    try {
      const outcome = await demoKyuuconSignIn(account);
      setDemoKyuuconOpen(false);
      if (outcome.kind === 'session') {
        navigate(afterAuthPath, { replace: true });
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
    <div className="mx-auto flex min-h-[calc(100vh-4rem)] max-w-6xl items-start px-4 py-5 sm:py-8 lg:items-center lg:py-6">
      <div className="grid w-full gap-8 lg:grid-cols-12 lg:items-center">
        {/* Left Hero Column. Below lg it follows the auth card so sign-in is above the fold. */}
        <div className="order-2 space-y-5 lg:order-1 lg:col-span-6">
          <div className="sky-glass space-y-4 p-5">
            <div className="inline-flex items-center gap-2 text-xs font-semibold text-ink-muted">
              <Sparkles className="h-3.5 w-3.5" />
              <span>Convention Pass &amp; Digital Stamp Rally</span>
            </div>

            <h1 className="text-3xl font-semibold tracking-tight text-ink sm:text-4xl [text-wrap:balance]">
              Every Booth Visited.
              <span className="block text-brand-highlight">
                Every Stamp Collected.
              </span>
            </h1>

            <p className="text-sm leading-relaxed text-ink-muted sm:text-base">
              Check in with your Event Ticket Code, collect a custom stamp from every booth, trigger
              60-minute <strong className="font-semibold text-ink tabular-nums">1.25x</strong> leaderboard streaks, or
              unlock a booth terminal anytime.
            </p>
          </div>

          <div className="grid gap-3 sm:grid-cols-2">
            <div className="rounded-xl border border-line bg-surface p-4">
              <div className="flex items-center gap-2 text-sm font-semibold text-ink">
                <ShoppingBag className="h-4 w-4" />
                <span>Visitor Pass Ready</span>
              </div>
              <p className="mt-1 text-xs text-ink-muted">
                Get your personal Visitor Checkout QR, private spend summary, and digital stamp
                passport immediately.
              </p>
            </div>
            <div className="rounded-xl border border-line bg-surface p-4">
              <div className="flex items-center gap-2 text-sm font-semibold text-ink">
                <Store className="h-4 w-4" />
                <span>Optional Tenant Switch</span>
              </div>
              <p className="mt-1 text-xs text-ink-muted">
                Link a Booth Event Ticket Code anytime to switch seamlessly between{' '}
                <strong className="font-semibold text-ink">Visitor &hArr; Tenant</strong> views.
              </p>
            </div>
          </div>

          {/* Interactive Demo Preview Panel (collapsible below lg) */}
          {/* Deliberately quieter than the sign-in card (translucent surface,
              faint border, no shadow) so Sign In owns the focal point. */}
          <div className="rounded-2xl border border-line/60 bg-surface/70 p-4 backdrop-blur-sm lg:p-5">
            <button
              type="button"
              onClick={() => setDemoOpen((open) => !open)}
              aria-expanded={demoOpen}
              aria-controls="auth-demo-preview"
              className="flex min-h-[44px] w-full items-center justify-between gap-2 text-left lg:hidden"
            >
              <span className="flex items-center gap-2 text-sm font-semibold text-ink">
                <Zap className="h-4 w-4 text-ink-muted" />
                Try Interactive Demo
              </span>
              <ChevronDown
                className={`h-4 w-4 shrink-0 text-ink-muted transition ${demoOpen ? 'rotate-180' : ''}`}
              />
            </button>

            <div id="auth-demo-preview" className={demoOpen ? 'mt-2 lg:mt-0' : 'hidden lg:block'}>
              <div className="hidden items-center justify-between gap-2 lg:flex">
                <div className="flex items-center gap-2 text-sm font-semibold text-ink">
                  <Zap className="h-4 w-4 text-ink-muted" />
                  <span>Interactive Demo Preview</span>
                </div>
                <span className="text-[11px] font-medium text-ink-dim">
                  {isDemoMode ? 'Offline-Ready' : 'Quick Preview'}
                </span>
              </div>

              <p className="mt-1.5 text-xs text-ink-muted">
                Explore Comifuro Demo with sample booths, visitors, and Event Ticket Codes{' '}
                <code className="rounded border border-line bg-raised px-1.5 py-0.5 text-ink">
                  TKT-DEMO-BYR
                </code>{' '}
                &amp;{' '}
                <code className="rounded border border-line bg-raised px-1.5 py-0.5 text-ink">
                  TKT-DEMO-SLR
                </code>
                .
              </p>

              <div className="mt-3 grid grid-cols-2 gap-2">
                {(
                  [
                    { id: 'fresh_buyer', label: 'New Visitor (Code)', icon: QrCode },
                    { id: 'active_buyer', label: 'Rizky (#1 Patron)', icon: ShoppingBag },
                    { id: 'merchant', label: 'KitsuneInk (Tenant)', icon: Store },
                    { id: 'admin', label: 'Event Organizer', icon: Shield },
                  ] as const
                ).map((item) => {
                  const Icon = item.icon;
                  const selected = demoPreset === item.id;
                  return (
                    <button
                      key={item.id}
                      type="button"
                      onClick={() => setDemoPreset(item.id)}
                      className={`flex min-h-[44px] items-center gap-2 rounded-xl border px-3 py-2 text-left text-xs font-medium transition ${
                        selected
                          ? 'border-line-strong bg-raised text-ink'
                          : 'border-line bg-recess text-ink-muted hover:border-line-strong hover:text-ink'
                      }`}
                    >
                      <Icon className="h-3.5 w-3.5 shrink-0" />
                      <span className="truncate">{item.label}</span>
                    </button>
                  );
                })}
              </div>

              <button
                type="button"
                disabled={submitting}
                onClick={() => void handleDemoContinue(demoPreset)}
                className="tm-disabled tm-btn-ghost mt-3 min-h-[44px] w-full gap-2 px-4 py-2.5 text-sm"
              >
                <span>Launch Demo Preview</span>
                <ArrowRight className="h-4 w-4" />
              </button>
            </div>
          </div>
        </div>

        {/* Right Auth Form Column. First on mobile. */}
        <div className="order-1 lg:order-2 lg:col-span-6">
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
                }}
                className={`tm-seg-btn min-h-[40px] py-2 text-sm ${mode === 'register' ? 'tm-seg-btn-active' : ''}`}
              >
                Create Account
              </button>
            </div>

            <h2 className="mt-5 text-xl font-semibold text-ink">
              {mode === 'login' ? 'Welcome back' : 'Create your convention pass'}
            </h2>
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

              <div>
                <label
                  htmlFor="auth-password"
                  className="mb-1.5 block text-xs font-semibold text-ink-muted"
                >
                  Password
                </label>
                <div className="relative">
                  <input
                    id="auth-password"
                    type={showPassword ? 'text' : 'password'}
                    value={password}
                    onChange={(e) => {
                      setPassword(e.target.value);
                      if (error) setError(null);
                    }}
                    placeholder="Minimum 6 characters"
                    className="tm-input min-h-[44px] w-full px-3.5 py-2.5 pr-11 text-sm"
                  />
                  <button
                    type="button"
                    onClick={() => setShowPassword((p) => !p)}
                    className="absolute right-1.5 top-1/2 flex h-9 w-9 -translate-y-1/2 items-center justify-center rounded-lg text-ink-dim hover:text-ink"
                    aria-label={showPassword ? 'Hide password' : 'Show password'}
                  >
                    {showPassword ? (
                      <EyeOff className="h-4 w-4" />
                    ) : (
                      <Eye className="h-4 w-4" />
                    )}
                  </button>
                </div>
              </div>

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

            <div className="my-4 flex items-center gap-3">
              <div className="h-px flex-1 bg-line" />
              <span className="text-[11px] font-medium text-ink-dim">Or</span>
              <div className="h-px flex-1 bg-line" />
            </div>

            <button
              type="button"
              onClick={() => void handleGoogleLogin()}
              className="tm-btn-ghost min-h-[44px] w-full gap-2 px-4 py-2.5 text-xs"
            >
              <svg className="h-4 w-4" viewBox="0 0 24 24" aria-hidden="true">
                <path
                  fill="#EA4335"
                  d="M12 5c1.6 0 3 .6 4.1 1.6l3.1-3.1C17.3 1.7 14.8 1 12 1 7.4 1 3.5 3.6 1.6 7.4l3.7 2.8C6.2 7.2 8.9 5 12 5z"
                />
                <path
                  fill="#4285F4"
                  d="M23.5 12.3c0-.8-.1-1.6-.2-2.3H12v4.5h6.5c-.3 1.5-1.1 2.8-2.4 3.6l3.7 2.9c2.2-2 3.7-5 3.7-8.7z"
                />
                <path
                  fill="#FBBC05"
                  d="M5.3 14.8c-.2-.8-.4-1.6-.4-2.5s.2-1.7.4-2.5L1.6 7C.6 8.9 0 10.9 0 13s.6 4.1 1.6 6l3.7-2.9z"
                />
                <path
                  fill="#34A853"
                  d="M12 24c3.2 0 6-1.1 8-3l-3.7-2.9c-1.1.7-2.5 1.2-4.3 1.2-3.1 0-5.8-2.1-6.7-5l-3.7 2.9C3.5 21.4 7.4 24 12 24z"
                />
              </svg>
              <span>Continue with Google</span>
            </button>

            {kyuucon?.enabled && (
              <div className="mt-2.5">
                <KyuuconButton onClick={handleKyuuconLogin} busy={kyuuconBusy} />
              </div>
            )}
            <DemoKyuuconModal
              isOpen={demoKyuuconOpen}
              onClose={() => setDemoKyuuconOpen(false)}
              onChoose={(account) => void handleDemoKyuuconChoice(account)}
              busy={kyuuconBusy}
            />
          </div>
        </div>
      </div>
    </div>
  );
};