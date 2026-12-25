import React, { useEffect } from 'react';
import { Navigate, useLocation } from 'react-router-dom';
import { useApp, useSession } from '../../context/AppContext';
import { isOrganizer } from '../../features/identity/roles';
import { LANDING_PATH } from '../../features/landing/landingRoutes';
import { authPathFor } from '../../features/sales/walkUp';

export const LeaderboardShortcutRedirect: React.FC = () => {
  const { activeEventId, dataset } = useApp();
  const targetEventId =
    activeEventId ??
    dataset.events.find((e) => e.status === 'active')?.id ??
    dataset.events[0]?.id;

  if (!targetEventId) return <Navigate to="/events" replace />;
  return <Navigate to={`/event/${targetEventId}?tab=leaderboard`} replace />;
};

export const RequireAuth: React.FC<{
  children: React.ReactElement;
  requireAdmin?: boolean;
}> = ({ children, requireAdmin = false }) => {
  const { currentUser, isLoading } = useSession();
  const location = useLocation();

  if (isLoading) {
    return (
      <div className="flex min-h-[60vh] items-center justify-center text-sm text-ink-muted">
        Loading your pass...
      </div>
    );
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

export const RootRedirect: React.FC = () => {
  const { currentUser, isLoading } = useSession();
  if (isLoading) {
    return (
      <div className="flex min-h-[60vh] items-center justify-center text-sm text-ink-muted">
        Loading RallyPOS...
      </div>
    );
  }
  return <Navigate to={currentUser ? '/events' : LANDING_PATH} replace />;
};