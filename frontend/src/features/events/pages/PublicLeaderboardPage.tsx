import React, { useEffect } from 'react';
import { Link, useParams } from 'react-router-dom';
import { ArrowLeft, SearchX } from 'lucide-react';
import { EventLeaderboardPanel } from '../../../components/event/EventLeaderboardPanel';
import { useApp } from '../../../context/AppContext';
import { startVisibleInterval } from '../../../lib/pageVisibility';
import { LANDING_PATH } from '../../landing/landingRoutes';
import { authPathFor } from '../../sales/walkUp';
import { isOpenEvent } from '../attendance';

const POLL_MS = 15_000;

/** /events/:eventId/leaderboard: an event's ranking, signed in or not. */
export const PublicLeaderboardPage: React.FC = () => {
  const { eventId = '' } = useParams<{ eventId: string }>();
  const { currentUser, dataset, isLoading, getParticipantForEvent } = useApp();
  const [refreshToken, setRefreshToken] = React.useState(0);
  useEffect(() => startVisibleInterval(() => setRefreshToken((n) => n + 1), POLL_MS), []);

  const event = dataset.events.find((e) => e.id === eventId);
  if (!event) {
    return (
      <div className="mx-auto max-w-md px-4 py-14 text-center">
        {isLoading ? (
          <p role="status" className="text-sm text-ink-muted">
            Loading leaderboard...
          </p>
        ) : (
          <>
            <SearchX className="mx-auto h-8 w-8 text-ink-dim" aria-hidden="true" />
            <h1 className="mt-3 text-lg font-semibold text-ink">Leaderboard not found</h1>
            <p className="mt-1 text-sm text-ink-muted">This link is no longer valid.</p>
            <Link
              to={currentUser ? '/events' : LANDING_PATH}
              className="tm-btn-primary mt-5 min-h-[44px] px-5 text-sm"
            >
              Browse events
            </Link>
          </>
        )}
      </div>
    );
  }

  const hubPath = `/event/${encodeURIComponent(event.id)}`;
  return (
    <div className="mx-auto max-w-5xl space-y-4 px-4 py-4 sm:py-8">
      {currentUser && (
        <Link
          to={hubPath}
          className="sky-heading min-h-[40px] text-xs font-semibold text-ink-muted hover:text-ink"
        >
          <ArrowLeft className="h-4 w-4 shrink-0" aria-hidden="true" />
          <span className="truncate">{event.name}</span>
        </Link>
      )}
      <EventLeaderboardPanel
        event={event}
        dataset={dataset}
        currentParticipantId={getParticipantForEvent(event.id)?.id}
        refreshToken={refreshToken}
      />
      {!currentUser && !isLoading && (
        <p className="rounded-2xl border border-line bg-surface px-4 py-3 text-center text-sm text-ink-muted">
          {isOpenEvent(event) && event.status === 'active'
            ? 'No ticket code needed: show your RallyPOS QR when you buy at a booth to get on this board. '
            : ''}
          <Link
            to={authPathFor(hubPath)}
            className="font-semibold text-brand-highlight underline-offset-2 hover:underline"
          >
            Sign in
          </Link>{' '}
          to see your own rank.
        </p>
      )}
    </div>
  );
};
