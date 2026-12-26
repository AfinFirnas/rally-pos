import React, { useMemo, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { ArrowLeft, Calendar, HeartHandshake, Loader2, Lock, SearchX, Trophy, Users } from 'lucide-react';
import { useApp } from '../../../context/AppContext';
import { resolveBoothStampImage } from '../../../lib/stampBadge';
import { publicLeaderboardPath } from '../../landing/landingRoutes';
import type { SupporterScope } from '../../sales/supporterContracts';
import { authPathFor } from '../../sales/walkUp';
import { FanmeetPodium } from '../components/FanmeetPodium';
import { FanmeetRankList } from '../components/FanmeetRankList';
import { MilestoneGoalBar } from '../components/MilestoneGoalBar';
import { YourStandingBar } from '../components/YourStandingBar';
import { fanmeetPath, type FanmeetBoard, type FanmeetStanding } from '../fanmeetContracts';
import { useFanmeet } from '../useFanmeet';

const SCOPES: ReadonlyArray<{ value: SupporterScope; label: string }> = [
  { value: 'event', label: 'This Event' },
  { value: 'all_time', label: 'All-Time Hall of Fame' },
];

/**
 * /events/:eventId/booths/:boothId/fanmeet: a booth's public supporter board,
 * opened from the QR on its table. Works signed out and without a ticket.
 */
export const BoothFanmeetPage: React.FC = () => {
  const { eventId = '', boothId = '' } = useParams<{ eventId: string; boothId: string }>();
  const { currentUser, dataset, isLoading } = useApp();
  const [scope, setScope] = useState<SupporterScope>('event');
  const { board, booth, standing, error, reload } = useFanmeet(eventId, boothId, scope, currentUser?.id ?? null);

  const ownsBooth = useMemo(() => {
    const brandId = dataset.tenant_events.find((te) => te.id === boothId)?.tenant_id;
    return Boolean(
      currentUser && dataset.tenants.some((t) => t.id === brandId && t.owner_user_id === currentUser.id)
    );
  }, [boothId, currentUser, dataset.tenant_events, dataset.tenants]);

  if (!booth) {
    return (
      <div className="mx-auto max-w-md px-4 py-14">
        <div className="rounded-2xl border border-line bg-surface px-5 py-10 text-center">
          {error ? (
            <div role="alert">
              <SearchX className="mx-auto h-8 w-8 text-ink-dim" aria-hidden="true" />
              <h1 className="mt-3 text-lg font-semibold text-ink">
                {error.notFound ? 'Fanmeet page not found' : 'Could not load this page'}
              </h1>
              <p className="mt-1 text-sm text-ink-muted">{error.message}</p>
              {!error.notFound && (
                <button type="button" onClick={reload} className="tm-btn-primary mt-5 min-h-[44px] px-5 text-sm">
                  Try again
                </button>
              )}
            </div>
          ) : (
            <p role="status" className="flex items-center justify-center gap-2 text-sm text-ink-muted">
              <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
              Loading fanmeet page...
            </p>
          )}
        </div>
      </div>
    );
  }

  return (
    <FanmeetView
      booth={booth}
      board={board}
      scope={scope}
      // Sellers do not compete on their own board.
      standing={ownsBooth ? null : standing}
      signInPath={!currentUser && !isLoading ? authPathFor(fanmeetPath(eventId, boothId)) : null}
      eventPath={currentUser ? `/event/${encodeURIComponent(eventId)}` : null}
      onScopeChange={setScope}
    />
  );
};

export interface FanmeetViewProps {
  /** Booth and event facts for the header. */
  booth: FanmeetBoard;
  /** The chosen scope's board; null while it loads. */
  board: FanmeetBoard | null;
  scope: SupporterScope;
  standing: FanmeetStanding | null;
  /** Set for signed-out visitors. */
  signInPath: string | null;
  /** Set for signed-in visitors. */
  eventPath: string | null;
  onScopeChange: (scope: SupporterScope) => void;
}

export const FanmeetView: React.FC<FanmeetViewProps> = ({
  booth,
  board,
  scope,
  standing,
  signInPath,
  eventPath,
  onScopeChange,
}) => {
  const isPrivate = booth.visibility === 'private';
  const live = booth.event_status === 'active';
  return (
    <div className="mx-auto max-w-3xl space-y-4 px-4 py-4 sm:space-y-5 sm:py-8">
      {eventPath && (
        <Link
          to={eventPath}
          className="sky-heading min-h-[40px] text-xs font-semibold text-ink-muted hover:text-ink"
        >
          <ArrowLeft className="h-4 w-4 shrink-0" aria-hidden="true" />
          <span className="truncate">{booth.event_name}</span>
        </Link>
      )}

      <header className="relative overflow-hidden rounded-2xl border border-line bg-surface p-4 sm:p-6">
        <div className="sky-strip" aria-hidden="true" />
        <div className="flex items-center gap-4 sm:gap-5">
          <img
            src={resolveBoothStampImage(booth.image_url, booth.booth_number, booth.brand_name)}
            alt=""
            className="h-20 w-20 shrink-0 rounded-2xl border border-line-strong object-cover sm:h-28 sm:w-28"
          />
          <div className="min-w-0 flex-1">
            <p className="text-xs font-semibold text-brand-highlight">Booth {booth.booth_number}</p>
            <h1 className="mt-0.5 text-xl font-semibold leading-tight text-ink [overflow-wrap:anywhere] sm:text-3xl">
              {booth.brand_name}
            </h1>
            <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1.5 text-xs text-ink-muted">
              <span className="inline-flex min-w-0 items-center gap-1.5 rounded-full border border-line bg-raised px-2.5 py-1">
                <Calendar className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                <span className="min-w-0 [overflow-wrap:anywhere]">{booth.event_name}</span>
                <span className={`shrink-0 font-semibold ${live ? 'text-money' : ''}`}>{live ? 'Live' : 'Ended'}</span>
              </span>
              {board && board.supporter_count !== null && (
                <span className="inline-flex items-center gap-1.5 tabular-nums">
                  <Users className="h-3.5 w-3.5" aria-hidden="true" />
                  {board.supporter_count.toLocaleString('id-ID')}{' '}
                  {board.supporter_count === 1 ? 'supporter' : 'supporters'}
                </span>
              )}
            </div>
          </div>
        </div>

        {!isPrivate && (
          <div className="tm-seg mt-4 w-full" role="group" aria-label="Ranking period">
            {SCOPES.map((option) => (
              <button
                key={option.value}
                type="button"
                aria-pressed={scope === option.value}
                onClick={() => onScopeChange(option.value)}
                className={`tm-seg-btn min-h-[44px] flex-1 whitespace-nowrap ${
                  scope === option.value ? 'tm-seg-btn-active' : ''
                }`}
              >
                {option.label}
              </button>
            ))}
          </div>
        )}
      </header>

      {isPrivate ? (
        <div className="rounded-2xl border border-line bg-surface px-5 py-12 text-center">
          <Lock className="mx-auto h-8 w-8 text-ink-dim" aria-hidden="true" />
          <p className="mt-3 text-base font-semibold text-ink">This booth&rsquo;s supporter ranking is private</p>
          <p className="mx-auto mt-1 max-w-sm text-sm text-ink-muted">
            You can still visit booth {booth.booth_number} and support {booth.brand_name} in person.
          </p>
        </div>
      ) : board ? (
        <PublicBoard board={board} />
      ) : (
        <p
          role="status"
          className="flex items-center justify-center gap-2 rounded-2xl border border-line bg-surface py-14 text-sm text-ink-muted"
        >
          <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
          Loading supporters...
        </p>
      )}

      {!isPrivate && signInPath && (
        <p className="rounded-2xl border border-line bg-surface px-4 py-3 text-center text-sm text-ink-muted">
          <Link to={signInPath} className="font-semibold text-brand-highlight underline-offset-2 hover:underline">
            Sign in
          </Link>{' '}
          to see your own standing.
        </p>
      )}

      <Link
        to={publicLeaderboardPath(booth.event_id)}
        className="tm-btn-ghost min-h-[44px] w-full gap-2 px-4 text-xs"
      >
        <Trophy className="h-4 w-4" aria-hidden="true" />
        Event leaderboard, all booths
      </Link>

      {board && standing && (
        <YourStandingBar standing={standing} tiers={board.tiers} ended={!live && scope === 'event'} />
      )}
    </div>
  );
};

const PublicBoard: React.FC<{ board: FanmeetBoard }> = ({ board }) => (
  <>
    {board.goal && <MilestoneGoalBar goal={board.goal} />}
    <section aria-label={`Top ${board.board_size} supporters`} className="space-y-3 sm:space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="sky-heading text-sm font-semibold text-ink sm:text-base">
          <HeartHandshake className="h-4 w-4 shrink-0 text-gold-ink" aria-hidden="true" />
          Top {board.board_size} Supporters
        </h2>
      </div>
      {board.supporters.length === 0 ? (
        <div className="rounded-2xl border border-line bg-surface px-5 py-12 text-center">
          <p className="text-base font-semibold text-ink">No supporters yet</p>
          <p className="mx-auto mt-1 max-w-sm text-sm text-ink-muted">
            Show your RallyPOS QR when you buy at booth {board.booth_number}. The first purchase takes the #1 spot.
          </p>
        </div>
      ) : (
        <>
          <FanmeetPodium supporters={board.supporters} tiers={board.tiers} />
          <FanmeetRankList supporters={board.supporters} tiers={board.tiers} />
          <p className="rounded-2xl border border-line bg-surface px-4 py-3 text-xs text-ink-muted">
            Ranked by confirmed purchases at this booth. Show your RallyPOS QR when you pay to be counted.
          </p>
        </>
      )}
    </section>
  </>
);
