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
  QrCode,
  RefreshCw,
  Shield,
  ShoppingBag,
  Store,
  WifiOff,
} from 'lucide-react';
import { AppProvider, useApp } from './context/AppContext';
import { InstallAppButton, InstallPwaBanner } from './components/InstallPwaBanner';
import { AccountMenu } from './features/identity/components/AccountMenu';
import { AuthPage } from './features/identity/pages/AuthPage';
import { KyuuconCompletePage } from './features/identity/pages/KyuuconCompletePage';
import { GlobalProfilePage } from './pages/GlobalProfilePage';
import { EventsDirectoryPage } from './features/events/pages/EventsDirectoryPage';
import { EventHubPage } from './features/events/pages/EventHubPage';
import { AdminCommandPage } from './features/events/pages/AdminCommandPage';
import { ClaimReceiptPage } from './features/sales/pages/ClaimReceiptPage';
import { authPathFor } from './features/sales/walkUp';
import { formatIdr } from './features/sales/ledgerEngine';
import { isMerchant, isOrganizer } from './features/identity/roles';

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
    isDemoMode,
  } = useApp();
  const location = useLocation();
  const navigate = useNavigate();

  const isOnAuthPage = location.pathname.startsWith('/auth');
  // The Organizer console is neither the Visitor nor the Tenant view: neither
  // pill is pressed there and an Organizer segment shows where you are.
  const isOnAdmin = location.pathname.startsWith('/admin');

  const handleModeToggle = async (targetMode: 'buyer' | 'merchant') => {
    try {
      await switchViewMode(targetMode);
      // Picking a view from the console leaves it for that view's home.
      if (isOnAdmin) navigate(activeEventId ? `/event/${activeEventId}` : '/events');
    } catch {
      // Only shown when user has unlocked a booth
    }
  };

  const organizerSegment = (
    <span
      className="tm-seg-btn tm-seg-btn-active min-h-[30px] cursor-default px-2 sm:px-2.5"
      aria-current="page"
      title="Organizer console"
    >
      <Shield className="h-3.5 w-3.5" aria-hidden="true" />
      <span className="hidden sm:inline">Organizer</span>
      <span className="sr-only sm:hidden">Organizer</span>
    </span>
  );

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
    <div className="min-h-screen text-ink flex flex-col">
      <InstallPwaBanner />

      {/* Bar 1: global nav (~52px) */}
      <header className="relative md:sticky md:top-0 z-40 border-b border-line sky-chrome">
        <div className="mx-auto flex h-[52px] max-w-7xl items-center justify-between gap-3 px-4">
          <div className="flex items-center gap-4 min-w-0">
            <Link
              to={currentUser ? '/events' : '/auth'}
              className="flex items-center gap-2 text-ink whitespace-nowrap shrink-0"
            >
              <div className="flex h-7 w-7 items-center justify-center rounded-lg bg-brand">
                <QrCode className="h-4 w-4 text-on-brand" />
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
              </nav>
            )}
          </div>

          <div className="flex items-center gap-2.5 shrink-0">
            <OfflineSyncBadge />
            {/* Signed-in users find Install App in the account menu. */}
            {!currentUser && <InstallAppButton />}

            {currentUser ? (
              <>
                {/* Only show Visitor | Tenant switcher after user has registered as a tenant.
                    Below sm the labels drop to icons so the bar never wraps. */}
                {isMerchant(currentUser) ? (
                  <div className="tm-seg shrink-0 whitespace-nowrap" role="group" aria-label="Visitor or Tenant mode">
                    <button
                      type="button"
                      aria-pressed={!isOnAdmin && activeViewMode === 'buyer'}
                      onClick={() => void handleModeToggle('buyer')}
                      aria-label="Visitor view"
                      title="Visitor view"
                      className={`tm-seg-btn min-h-[30px] px-2 sm:px-2.5 ${
                        !isOnAdmin && activeViewMode === 'buyer' ? 'tm-seg-btn-active' : ''
                      }`}
                    >
                      <ShoppingBag className="h-3.5 w-3.5" />
                      <span className="hidden sm:inline">Visitor</span>
                    </button>
                    <button
                      type="button"
                      aria-pressed={!isOnAdmin && activeViewMode === 'merchant'}
                      onClick={() => void handleModeToggle('merchant')}
                      aria-label="Tenant view"
                      title="Tenant view"
                      className={`tm-seg-btn min-h-[30px] px-2 sm:px-2.5 ${
                        !isOnAdmin && activeViewMode === 'merchant' ? 'tm-seg-btn-active' : ''
                      }`}
                    >
                      <Store className="h-3.5 w-3.5" />
                      <span className="hidden sm:inline">Tenant</span>
                    </button>
                    {isOnAdmin && organizerSegment}
                  </div>
                ) : (
                  isOnAdmin && (
                    <div className="tm-seg shrink-0 whitespace-nowrap">{organizerSegment}</div>
                  )
                )}

                <AccountMenu />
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
        <QrCode className="mx-auto h-10 w-10 text-ink-dim" />
        <h1 className="mt-3 text-xl font-bold text-ink">Event Pass Not Found</h1>
        <p className="mt-1 text-xs text-ink-muted">
          No pass matched ID <code className="text-brand-highlight">{normalizedCode}</code>.
        </p>
        <Link
          to="/events"
          className="mt-4 inline-flex min-h-[44px] items-center gap-1.5 rounded-xl bg-brand px-4 py-2 text-xs font-bold text-on-brand"
        >
          Browse Events
        </Link>
      </div>
    );
  }

  return (
    <div className="mx-auto max-w-md px-4 py-10">
      <div className="rounded-3xl border border-accent-500/35 bg-surface/95 p-6 text-center shadow-2xl">
        <p className="text-xs font-semibold text-brand-highlight">
          {match.event?.name ?? 'Visitor Checkout QR'}
        </p>
        <h1 className="mt-2 text-xl font-extrabold text-ink">
          {match.user?.username ?? 'Visitor'}
        </h1>
        <p className="mt-1 text-xs text-ink-muted tabular-nums">
          Leaderboard Score (IDR):{' '}
          <strong className="text-warning-300">
            {formatIdr(match.participant.leaderboard_idr)}
          </strong>{' '}
          &middot; {match.stampsCount} Stamps
        </p>
        <div className="mx-auto my-5 inline-block rounded-2xl bg-white p-4">
          <QRCodeSVG value={match.participant.qr_code} size={200} level="M" />
        </div>
        <p className="text-[11px] font-medium text-ink-muted">Your Event Pass ID</p>
        <p className="mt-0.5 font-mono text-2xl font-extrabold tracking-widest text-brand-highlight tabular-nums">
          {match.participant.qr_code}
        </p>
        {match.event && (
          <Link
            to={`/event/${match.event.id}`}
            className="mt-5 flex min-h-[44px] w-full items-center justify-center gap-2 rounded-xl bg-brand px-4 py-2.5 text-xs font-bold text-on-brand hover:bg-brand-hover"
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
  const location = useLocation();
  if (isLoading) {
    return (
      <div className="flex min-h-[60vh] items-center justify-center text-sm text-ink-muted">
        Loading your pass...
      </div>
    );
  }
  if (!currentUser) {
    // Keep deep links (e.g. /claim/<token>) through login / sign-up.
    const target = `${location.pathname}${location.search}`;
    return <Navigate to={target === '/' ? '/auth' : authPathFor(target)} replace />;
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
      <div className="flex min-h-[60vh] items-center justify-center text-sm text-ink-muted">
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
            <Route path="/auth/kyuucon/complete" element={<KyuuconCompletePage />} />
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
            <Route
              path="/claim/:token"
              element={
                <RequireAuth>
                  <ClaimReceiptPage />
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