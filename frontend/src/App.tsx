import React, { useEffect } from 'react';
import { BrowserRouter, Navigate, Route, Routes, useLocation } from 'react-router-dom';
import { AppShell } from './components/layout/AppShell';
import {
  EventHubRoute,
  LeaderboardShortcutRedirect,
  RequireAuth,
  RootRedirect,
  ScrollToTop,
  UnlockedRedirect,
} from './components/layout/RouteGuards';
import { ViewBoundary } from './components/ViewBoundary';
import { AppProvider, useSession } from './context/AppContext';
import { CASHIER_PATH } from './features/cashier/cashierLock';
import { LANDING_PATH } from './features/landing/landingRoutes';
import { lazyView, preloadWhenIdle } from './lib/lazyView';

export { ScrollToTop } from './components/layout/RouteGuards';

// Every page is its own download, so the first visit only pays for the page it opens.
const LandingPage = lazyView(() =>
  import('./features/landing/pages/LandingPage').then((m) => m.LandingPage)
);
const AuthPage = lazyView(() => import('./features/identity/pages/AuthPage').then((m) => m.AuthPage));
const KyuuconCompletePage = lazyView(() =>
  import('./features/identity/pages/KyuuconCompletePage').then((m) => m.KyuuconCompletePage)
);
const GlobalProfilePage = lazyView(() =>
  import('./pages/GlobalProfilePage').then((m) => m.GlobalProfilePage)
);
const MyCollectionPage = lazyView(() =>
  import('./features/digital/pages/MyCollectionPage').then((m) => m.MyCollectionPage)
);
const PhotoPackPage = lazyView(() =>
  import('./features/digital/pages/PhotoPackPage').then((m) => m.PhotoPackPage)
);
const EventsDirectoryPage = lazyView(() =>
  import('./features/events/pages/EventsDirectoryPage').then((m) => m.EventsDirectoryPage)
);
const EventHubPage = lazyView(() =>
  import('./features/events/pages/EventHubPage').then((m) => m.EventHubPage)
);
const AdminCommandPage = lazyView(() =>
  import('./features/events/pages/AdminCommandPage').then((m) => m.AdminCommandPage)
);
const ClaimReceiptPage = lazyView(() =>
  import('./features/sales/pages/ClaimReceiptPage').then((m) => m.ClaimReceiptPage)
);
const QrPassShortcutPage = lazyView(() =>
  import('./pages/QrPassShortcutPage').then((m) => m.QrPassShortcutPage)
);
const PublicLeaderboardPage = lazyView(() =>
  import('./features/events/pages/PublicLeaderboardPage').then((m) => m.PublicLeaderboardPage)
);
const BoothFanmeetPage = lazyView(() =>
  import('./features/fanmeet/pages/BoothFanmeetPage').then((m) => m.BoothFanmeetPage)
);

const CashierWorkspacePage = lazyView(() =>
  import('./features/cashier/pages/CashierWorkspacePage').then((m) => m.CashierWorkspacePage)
);

const PAGE_BY_PATH: ReadonlyArray<[RegExp, { preload: () => Promise<unknown> }]> = [
  [new RegExp(`^${LANDING_PATH}/?$`), LandingPage],
  [/^\/events\/[^/]+\/booths\//, BoothFanmeetPage],
  [/^\/events\/[^/]+\/leaderboard/, PublicLeaderboardPage],
  [/^\/event\/|^\/leaderboard/, EventHubPage],
  [/^\/events\/?$/, EventsDirectoryPage],
  [/^\/auth\/?$/, AuthPage],
  [/^\/collection\/?$/, MyCollectionPage],
  [/^\/profile/, GlobalProfilePage],
  [/^\/admin/, AdminCommandPage],
  [new RegExp(`^${CASHIER_PATH}/?$`), CashierWorkspacePage],
];

/** Starts the first page's download while the session loads, not after it. */
export function preloadPageFor(pathname: string): void {
  const page = PAGE_BY_PATH.find(([pattern]) => pattern.test(pathname))?.[1];
  page?.preload().catch(() => undefined); // opening the page tries again and reports it
}

/** Signed in: the pages one tap away are ready before the tap. */
const PreloadNextPages: React.FC = () => {
  const { currentUser, cashierLock } = useSession();
  const wantsPages = currentUser !== null && cashierLock === null;
  useEffect(
    () =>
      wantsPages
        ? preloadWhenIdle([EventsDirectoryPage.preload, EventHubPage.preload, MyCollectionPage.preload])
        : undefined,
    [wantsPages]
  );
  return null;
};

const PageBoundary: React.FC<{ children: React.ReactNode }> = ({ children }) => (
  <ViewBoundary resetKey={useLocation().pathname}>{children}</ViewBoundary>
);

/**
 * Phase 25: a device in Cashier Mode has one page. Every other address, typed,
 * reloaded or reached with Back, leads there; the server refuses the rest anyway.
 */
export const CashierGate: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const { cashierLock } = useSession();
  const { pathname } = useLocation();
  if (!cashierLock) return <>{children}</>;
  if (pathname !== CASHIER_PATH) return <Navigate to={CASHIER_PATH} replace />;
  return (
    <PageBoundary>
      <CashierWorkspacePage lock={cashierLock} />
    </PageBoundary>
  );
};

export const App: React.FC = () => (
  <AppProvider>
    <BrowserRouter>
      <ScrollToTop />
      <PreloadNextPages />
      <CashierGate>
        <AppShell>
          <PageBoundary>
            <Routes>
              <Route path={LANDING_PATH} element={<LandingPage />} />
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
                path="/collection"
                element={
                  <RequireAuth>
                    <MyCollectionPage />
                  </RequireAuth>
                }
              />
              <Route
                path="/collection/packs/:albumId"
                element={
                  <RequireAuth>
                    <PhotoPackPage />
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
                  <EventHubRoute>
                    <EventHubPage />
                  </EventHubRoute>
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
              <Route path="/leaderboard" element={<LeaderboardShortcutRedirect />} />
              <Route
                path="/claim/:token"
                element={
                  <RequireAuth>
                    <ClaimReceiptPage />
                  </RequireAuth>
                }
              />
              <Route path="/pass/:code" element={<QrPassShortcutPage />} />
              {/* Public: a booth's table QR and the event ranking, signed in or not. */}
              <Route path="/events/:eventId/leaderboard" element={<PublicLeaderboardPage />} />
              <Route path="/events/:eventId/booths/:boothId/fanmeet" element={<BoothFanmeetPage />} />
              <Route path={CASHIER_PATH} element={<UnlockedRedirect />} />
              <Route path="*" element={<RootRedirect />} />
            </Routes>
          </PageBoundary>
        </AppShell>
      </CashierGate>
    </BrowserRouter>
  </AppProvider>
);

export default App;