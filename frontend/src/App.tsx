import React, { useMemo } from 'react';
import {
  BrowserRouter,
  Link,
  NavLink,
  Navigate,
  Route,
  Routes,
  useLocation,
  useNavigate,
  useParams,
} from 'react-router-dom';
import { QRCodeSVG } from 'qrcode.react';
import {
  AlertTriangle,
  ArrowRight,
  Calendar,
  LogOut,
  QrCode,
  RefreshCw,
  Shield,
  ShoppingBag,
  Store,
  User as UserIcon,
  WifiOff,
} from 'lucide-react';
import { AppProvider, useApp } from './context/AppContext';
import { InstallAppButton, InstallPwaBanner } from './components/InstallPwaBanner';
import { AuthPage } from './pages/AuthPage';
import { GlobalProfilePage } from './pages/GlobalProfilePage';
import { EventsDirectoryPage } from './pages/EventsDirectoryPage';
import { EventHubPage } from './pages/EventHubPage';
import { AdminCommandPage } from './pages/AdminCommandPage';
import { formatIdr } from './lib/ledgerEngine';
import { isMerchant, isOrganizer } from './lib/roles';

// ============================================================================
// OFFLINE SYNC STATUS INDICATOR
// ============================================================================

const OfflineSyncBadge: React.FC = () => {
  const { offlineStatus, triggerManualSync } = useApp();

  if (offlineStatus.badgeState === 'syncing') {
    return (
      <span className="inline-flex items-center gap-1.5 text-xs font-medium text-ink-muted whitespace-nowrap shrink-0">
        <RefreshCw className="h-3.5 w-3.5 animate-spin" />
        <span className="hidden sm:inline">Syncing</span>
      </span>
    );
  }

  if (offlineStatus.badgeState === 'error') {
    return (
      <button
        type="button"
        onClick={() => void triggerManualSync()}
        className="inline-flex min-h-[32px] items-center gap-1.5 rounded-lg border border-danger/40 bg-danger/10 px-2.5 py-1 text-xs font-medium text-ink transition hover:bg-danger/20 whitespace-nowrap shrink-0"
        title="Tap to retry offline sync"
      >
        <AlertTriangle className="h-3.5 w-3.5 text-danger" />
        <span className="tabular-nums">{offlineStatus.failedCount} Sync Error</span>
      </button>
    );
  }

  if (offlineStatus.badgeState === 'offline_queued') {
    return (
      <button
        type="button"
        onClick={() => void triggerManualSync()}
        className="inline-flex min-h-[32px] items-center gap-1.5 rounded-lg border border-line-strong bg-raised px-2.5 py-1 text-xs font-medium text-ink transition hover:border-ink-dim whitespace-nowrap shrink-0"
        title="Saved offline and waiting to sync"
      >
        <WifiOff className="h-3.5 w-3.5 text-ink-muted" />
        <span className="tabular-nums">Offline · {offlineStatus.pendingCount} queued</span>
      </button>
    );
  }

  return (
    <span
      className="inline-flex items-center gap-1.5 text-xs font-medium text-ink-muted whitespace-nowrap shrink-0"
      title="All sales are synced"
    >
      <span className="relative flex h-2 w-2" aria-hidden="true">
        <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-money/50 [animation-duration:2.5s]" />
        <span className="relative inline-flex h-2 w-2 rounded-full bg-money" />
      </span>
      <span className="hidden sm:inline">Synced</span>
    </span>
  );
};

// ============================================================================
// PERSISTENT TOP NAVIGATION BAR & APP SHELL
// ============================================================================

const AppShell: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const {
    currentUser,
    activeViewMode,
    activeEventId,
    switchViewMode,
    logout,
    isDemoMode,
  } = useApp();
  const navigate = useNavigate();
  const location = useLocation();

  const handleModeToggle = async (targetMode: 'buyer' | 'merchant') => {
    try {
      await switchViewMode(targetMode);
    } catch {
      // Only shown when user has unlocked a booth
    }
  };

  const handleSignOut = async () => {
    await logout();
    navigate('/auth');
  };

  const isOnAuthPage = location.pathname.startsWith('/auth');

  const navLinkClass = ({ isActive }: { isActive: boolean }) =>
    `relative inline-flex h-[52px] items-center gap-1.5 px-3 text-sm font-medium transition whitespace-nowrap shrink-0 ${
      isActive
        ? "text-ink after:absolute after:inset-x-2 after:bottom-0 after:h-0.5 after:rounded-full after:bg-brand after:content-['']"
        : 'text-ink-muted hover:text-ink'
    }`;

  const mobileNavLinkClass = ({ isActive }: { isActive: boolean }) =>
    `relative flex-1 min-h-[40px] flex items-center justify-center text-xs font-semibold transition whitespace-nowrap ${
      isActive
        ? "text-ink after:absolute after:inset-x-3 after:bottom-0 after:h-0.5 after:rounded-full after:bg-brand after:content-['']"
        : 'text-ink-muted hover:text-ink'
    }`;

  return (
    <div className="min-h-screen bg-canvas text-ink flex flex-col">
      <InstallPwaBanner />

      {/* Bar 1: global nav (~52px) */}
      <header className="relative md:sticky md:top-0 z-40 border-b border-line bg-canvas/95 backdrop-blur-md">
        <div className="mx-auto flex h-[52px] max-w-7xl items-center justify-between gap-3 px-4">
          <div className="flex items-center gap-4 min-w-0">
            <Link
              to={currentUser ? '/events' : '/auth'}
              className="flex items-center gap-2 text-ink whitespace-nowrap shrink-0"
            >
              <div className="flex h-7 w-7 items-center justify-center rounded-lg bg-brand">
                <QrCode className="h-4 w-4 text-white" />
              </div>
              <span className="text-base font-semibold tracking-tight">RallyPOS</span>
              {isDemoMode && (
                <span className="rounded-md border border-line bg-raised px-1.5 py-0.5 text-[10px] font-medium text-ink-muted">
                  Demo
                </span>
              )}
            </Link>

            {currentUser && (
              <nav className="hidden md:flex items-center" aria-label="Main">
                <NavLink to="/events" className={navLinkClass}>
                  <Calendar className="h-4 w-4" />
                  Events
                </NavLink>
                {activeEventId && (
                  <NavLink to={`/event/${activeEventId}`} className={navLinkClass}>
                    <QrCode className="h-4 w-4" />
                    Event Hub
                  </NavLink>
                )}
                <NavLink to="/profile" className={navLinkClass}>
                  <UserIcon className="h-4 w-4" />
                  Profile
                </NavLink>
                {isOrganizer(currentUser) && (
                  <NavLink to="/admin" className={navLinkClass}>
                    <Shield className="h-4 w-4" />
                    Organizer
                  </NavLink>
                )}
              </nav>
            )}
          </div>

          <div className="flex items-center gap-2.5 shrink-0">
            <OfflineSyncBadge />
            <InstallAppButton />

            {currentUser ? (
              <>
                {/* Only show Buyer | Booth switcher after user has unlocked a booth */}
                {isMerchant(currentUser) && (
                  <div className="tm-seg" role="group" aria-label="Pass or Booth mode">
                    <button
                      type="button"
                      aria-pressed={activeViewMode === 'buyer'}
                      onClick={() => void handleModeToggle('buyer')}
                      className={`tm-seg-btn min-h-[30px] ${
                        activeViewMode === 'buyer' ? 'tm-seg-btn-active' : ''
                      }`}
                    >
                      <ShoppingBag className="h-3.5 w-3.5" />
                      <span>Buyer</span>
                    </button>
                    <button
                      type="button"
                      aria-pressed={activeViewMode === 'merchant'}
                      onClick={() => void handleModeToggle('merchant')}
                      className={`tm-seg-btn min-h-[30px] ${
                        activeViewMode === 'merchant' ? 'tm-seg-btn-active' : ''
                      }`}
                    >
                      <Store className="h-3.5 w-3.5" />
                      <span>Booth</span>
                    </button>
                  </div>
                )}

                <Link
                  to="/profile"
                  className="hidden sm:flex h-8 w-8 items-center justify-center rounded-full border border-line bg-raised text-xs font-semibold text-ink transition hover:border-line-strong"
                  title={currentUser.username}
                  aria-label={`Profile: ${currentUser.username}`}
                >
                  {currentUser.username.slice(0, 1).toUpperCase()}
                </Link>

                <button
                  type="button"
                  onClick={() => void handleSignOut()}
                  className="flex min-h-[36px] min-w-[36px] items-center justify-center rounded-lg text-ink-dim transition hover:bg-raised hover:text-ink"
                  title="Sign Out"
                  aria-label="Sign Out"
                >
                  <LogOut className="h-4 w-4" />
                </button>
              </>
            ) : (
              !isOnAuthPage && (
                <Link
                  to="/auth"
                  className="tm-btn-primary min-h-[34px] px-3.5 py-1.5 text-xs whitespace-nowrap shrink-0"
                >
                  Sign In
                </Link>
              )
            )}
          </div>
        </div>

        {/* Mobile navigation strip */}
        {currentUser && (
          <nav className="flex items-center border-t border-line px-3 md:hidden" aria-label="Main">
            <NavLink to="/events" className={mobileNavLinkClass}>
              Events
            </NavLink>
            {activeEventId && (
              <NavLink to={`/event/${activeEventId}`} className={mobileNavLinkClass}>
                Event Hub
              </NavLink>
            )}
            <NavLink to="/profile" className={mobileNavLinkClass}>
              Profile
            </NavLink>
            {isOrganizer(currentUser) && (
              <NavLink to="/admin" className={mobileNavLinkClass}>
                Organizer
              </NavLink>
            )}
          </nav>
        )}
      </header>

      <main className="flex-1">{children}</main>
    </div>
  );
};

// ============================================================================
// SHORTCUT ROUTES (/pass/:code & /leaderboard) & GUARDS
// ============================================================================

const QrPassShortcutPage: React.FC = () => {
  const { code } = useParams<{ code: string }>();
  const { dataset } = useApp();
  const normalizedCode = (code ?? '').trim().toUpperCase();

  const match = useMemo(() => {
    const participant = dataset.event_participants.find(
      (p) => p.qr_code.toUpperCase() === normalizedCode
    );
    if (!participant) return null;
    const event = dataset.events.find((e) => e.id === participant.event_id);
    const user = dataset.users.find((u) => u.id === participant.user_id);
    const stampsCount = dataset.stamps.filter(
      (s) => s.event_id === participant.event_id && s.participant_id === participant.id
    ).length;
    return { participant, event, user, stampsCount };
  }, [dataset, normalizedCode]);

  if (!match) {
    return (
      <div className="mx-auto max-w-md px-4 py-14 text-center">
        <QrCode className="mx-auto h-10 w-10 text-slate-500" />
        <h1 className="mt-3 text-xl font-bold text-white">Event Pass Not Found</h1>
        <p className="mt-1 text-xs text-slate-400">
          No pass matched ID <code className="text-indigo-300">{normalizedCode}</code>.
        </p>
        <Link
          to="/events"
          className="mt-4 inline-flex min-h-[44px] items-center gap-1.5 rounded-xl bg-indigo-600 px-4 py-2 text-xs font-bold text-white"
        >
          Browse Events
        </Link>
      </div>
    );
  }

  return (
    <div className="mx-auto max-w-md px-4 py-10">
      <div className="rounded-3xl border border-indigo-500/35 bg-slate-900/90 p-6 text-center shadow-2xl">
        <p className="text-xs font-semibold text-indigo-300">
          {match.event?.name ?? 'Attendee Checkout QR'}
        </p>
        <h1 className="mt-2 text-xl font-extrabold text-white">
          {match.user?.username ?? 'Attendee'}
        </h1>
        <p className="mt-1 text-xs text-slate-400 tabular-nums">
          Leaderboard Score (IDR):{' '}
          <strong className="text-amber-300">
            {formatIdr(match.participant.leaderboard_idr)}
          </strong>{' '}
          &middot; {match.stampsCount} Stamps
        </p>
        <div className="mx-auto my-5 inline-block rounded-2xl bg-white p-4">
          <QRCodeSVG value={match.participant.qr_code} size={200} level="M" />
        </div>
        <p className="text-[11px] font-medium text-slate-400">Your Event Pass ID</p>
        <p className="mt-0.5 font-mono text-2xl font-extrabold tracking-widest text-indigo-300 tabular-nums">
          {match.participant.qr_code}
        </p>
        {match.event && (
          <Link
            to={`/event/${match.event.id}`}
            className="mt-5 flex min-h-[44px] w-full items-center justify-center gap-2 rounded-xl bg-indigo-600 px-4 py-2.5 text-xs font-bold text-white hover:bg-indigo-500"
          >
            <span>Open {match.event.name}</span>
            <ArrowRight className="h-4 w-4" />
          </Link>
        )}
      </div>
    </div>
  );
};

const LeaderboardShortcutRedirect: React.FC = () => {
  const { activeEventId, dataset } = useApp();
  const targetEventId =
    activeEventId ??
    dataset.events.find((e) => e.status === 'active')?.id ??
    dataset.events[0]?.id;

  if (!targetEventId) {
    return <Navigate to="/events" replace />;
  }
  return <Navigate to={`/event/${targetEventId}?tab=leaderboard`} replace />;
};

const RequireAuth: React.FC<{
  children: React.ReactElement;
  requireAdmin?: boolean;
}> = ({ children, requireAdmin = false }) => {
  const { currentUser, isLoading } = useApp();
  if (isLoading) {
    return (
      <div className="flex min-h-[60vh] items-center justify-center text-sm text-slate-400">
        Loading your pass...
      </div>
    );
  }
  if (!currentUser) {
    return <Navigate to="/auth" replace />;
  }
  if (requireAdmin && !isOrganizer(currentUser)) {
    return <Navigate to="/events" replace />;
  }
  return children;
};

const RootRedirect: React.FC = () => {
  const { currentUser, isLoading } = useApp();
  if (isLoading) {
    return (
      <div className="flex min-h-[60vh] items-center justify-center text-sm text-slate-400">
        Loading RallyPOS...
      </div>
    );
  }
  return <Navigate to={currentUser ? '/events' : '/auth'} replace />;
};

export const App: React.FC = () => {
  return (
    <AppProvider>
      <BrowserRouter>
        <AppShell>
          <Routes>
            <Route path="/" element={<RootRedirect />} />
            <Route path="/auth" element={<AuthPage />} />
            <Route
              path="/profile"
              element={
                <RequireAuth>
                  <GlobalProfilePage />
                </RequireAuth>
              }
            />
            <Route
              path="/events"
              element={
                <RequireAuth>
                  <EventsDirectoryPage />
                </RequireAuth>
              }
            />
            <Route
              path="/event/:eventId"
              element={
                <RequireAuth>
                  <EventHubPage />
                </RequireAuth>
              }
            />
            <Route
              path="/admin"
              element={
                <RequireAuth requireAdmin>
                  <AdminCommandPage />
                </RequireAuth>
              }
            />
            <Route
              path="/leaderboard"
              element={
                <RequireAuth>
                  <LeaderboardShortcutRedirect />
                </RequireAuth>
              }
            />
            <Route path="/pass/:code" element={<QrPassShortcutPage />} />
            <Route path="*" element={<RootRedirect />} />
          </Routes>
        </AppShell>
      </BrowserRouter>
    </AppProvider>
  );
};

export default App;