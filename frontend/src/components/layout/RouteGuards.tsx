import React, { useEffect } from 'react';
import { Navigate, useLocation, useParams, useSearchParams } from 'react-router-dom';
import { useApp, useSession } from '../../context/AppContext';
import { isOrganizer } from '../../features/identity/roles';
import { LANDING_PATH, publicLeaderboardPath } from '../../features/landing/landingRoutes';
import { authPathFor } from '../../features/sales/walkUp';

const LoadingNote: React.FC<{ children: string }> = ({ children }) => (
  <div className="flex min-h-[60vh] items-center justify-center text-sm text-ink-muted">{children}</div>
);

/** The hub needs an account; its leaderboard does not. */
export const EventHubRoute: React.FC<{ children: React.ReactElement }> = ({ children }) => {
  const { currentUser, isLoading } = useSession();
  const { eventId = '' } = useParams<{ eventId: string }>();
  const [params] = useSearchParams();
  if (!isLoading && !currentUser && params.get('tab') === 'leaderboard') {
    return <Navigate to={publicLeaderboardPath(eventId)} replace />;
  }
  return <RequireAuth>{children}</RequireAuth>;
};

export const LeaderboardShortcutRedirect: React.FC = () => {
  const { activeEventId, currentUser, dataset, isLoading } = useApp();
  const targetEventId =
    activeEventId ??
    dataset.events.find((e) => e.status === 'active')?.id ??
    dataset.events[0]?.id;

  if (isLoading) return <LoadingNote>Loading leaderboard...</LoadingNote>;
  if (!targetEventId) return <Navigate to={currentUser ? '/events' : LANDING_PATH} replace />;
  if (!currentUser) return <Navigate to={publicLeaderboardPath(targetEventId)} replace />;
  return <Navigate to={`/event/${targetEventId}?tab=leaderboard`} replace />;
};

export const RequireAuth: React.FC<{
  children: React.ReactElement;
  requireAdmin?: boolean;
}> = ({ children, requireAdmin = false }) => {
  const { currentUser, isLoading } = useSession();
  const location = useLocation();

  if (isLoading) {
    return <LoadingNote>Loading your pass...</LoadingNote>;
  }
  if (!currentUser) {
    const target = `${location.pathname}${location.search}`;
    return <Navigate to={target === '/' ? '/auth' : authPathFor(target)} replace />;
  }
  if (requireAdmin && !isOrganizer(currentUser)) {
    return <Navigate to="/events" replace />;
  }
  return children;
};

/**
 * Scroll to top on route transitions while leaving hash links untouched so the
 * landing page can scroll to anchor sections.
 */
export const ScrollToTop: React.FC = () => {
  const { pathname, hash } = useLocation();
  useEffect(() => {
    if (!hash) window.scrollTo(0, 0);
  }, [pathname, hash]);
  return null;
};

/** The locked workspace's address once the device is unlocked: back to the booth. */
export const UnlockedRedirect: React.FC = () => {
  const { activeEventId, currentUser, isLoading } = useSession();
  if (isLoading) return <LoadingNote>Loading RallyPOS...</LoadingNote>;
  return <Navigate to={currentUser && activeEventId ? `/event/${activeEventId}` : '/'} replace />;
};

export const RootRedirect: React.FC = () => {
  const { currentUser, isLoading } = useSession();
  if (isLoading) {
    return <LoadingNote>Loading RallyPOS...</LoadingNote>;
  }
  return <Navigate to={currentUser ? '/events' : LANDING_PATH} replace />;
};