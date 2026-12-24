import React from 'react';
import { BrowserRouter, Route, Routes } from 'react-router-dom';
import { AppShell } from './components/layout/AppShell';
import {
  LeaderboardShortcutRedirect,
  RequireAuth,
  RootRedirect,
  ScrollToTop,
} from './components/layout/RouteGuards';
import { AppProvider } from './context/AppContext';
import { AdminCommandPage } from './features/events/pages/AdminCommandPage';
import { EventHubPage } from './features/events/pages/EventHubPage';
import { EventsDirectoryPage } from './features/events/pages/EventsDirectoryPage';
import { MyCollectionPage } from './features/digital/pages/MyCollectionPage';
import { PhotoPackPage } from './features/digital/pages/PhotoPackPage';
import { BoothFanmeetPage } from './features/fanmeet/pages/BoothFanmeetPage';
import { AuthPage } from './features/identity/pages/AuthPage';
import { KyuuconCompletePage } from './features/identity/pages/KyuuconCompletePage';
import { LANDING_PATH } from './features/landing/landingRoutes';
import { LandingPage } from './features/landing/pages/LandingPage';
import { ClaimReceiptPage } from './features/sales/pages/ClaimReceiptPage';
import { GlobalProfilePage } from './pages/GlobalProfilePage';
import { QrPassShortcutPage } from './pages/QrPassShortcutPage';

export { ScrollToTop } from './components/layout/RouteGuards';

export const App: React.FC = () => (
  <AppProvider>
    <BrowserRouter>
      <ScrollToTop />
      <AppShell>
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
          {/* Public: opened from a booth's table QR, signed in or not. */}
          <Route path="/events/:eventId/booths/:boothId/fanmeet" element={<BoothFanmeetPage />} />
          <Route path="*" element={<RootRedirect />} />
        </Routes>
      </AppShell>
    </BrowserRouter>
  </AppProvider>
);

export default App;