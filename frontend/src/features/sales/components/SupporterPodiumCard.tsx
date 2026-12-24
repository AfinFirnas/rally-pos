import React, { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { ArrowRight, HeartHandshake } from 'lucide-react';
import { UserAvatar } from '../../../components/UserAvatar';
import { getPodiumStyles } from '../../../components/event/leaderboardUtils';
import { fanmeetPath } from '../../fanmeet/fanmeetContracts';
import { formatIdr } from '../ledgerEngine';
import type { PublicSupportersResponse } from '../supporterContracts';
import { supportersApi } from '../supportersApi';

/** The fanmeet page has the rest. */
const CARD_ROWS = 10;

/**
 * The first few of a booth's public supporters, with a link to its fanmeet
 * page. Names and totals only: nothing about what anyone bought or what the
 * booth sells.
 */
export const SupporterPodiumCard: React.FC<{ board: PublicSupportersResponse; fanmeetTo?: string }> = ({
  board,
  fanmeetTo,
}) => {
  if (board.visibility === 'private') return null;
  return (
    <section
      aria-label="Top Supporters"
      className="mt-4 rounded-2xl border border-line bg-recess/70 p-3.5"
    >
      <div className="flex items-center justify-between gap-2">
        <h4 className="flex items-center gap-1.5 text-sm font-semibold text-ink">
          <HeartHandshake className="h-4 w-4 text-gold-ink" aria-hidden="true" />
          Top Supporters
        </h4>
        <span className="text-[11px] text-ink-muted">This event</span>
      </div>

      {board.supporters.length === 0 ? (
        <p className="mt-2 text-xs text-ink-muted">
          No supporters yet. The first purchase here takes the #1 spot.
        </p>
      ) : (
        <ol className="mt-2.5 space-y-1">
          {board.supporters.slice(0, CARD_ROWS).map((s) => (
            <li
              key={s.rank}
              aria-current={s.is_current_user ? 'true' : undefined}
              className={`flex items-center gap-2.5 rounded-xl px-2 py-1.5 ${
                s.is_current_user ? 'bg-brand/10 ring-1 ring-brand/50' : ''
              }`}
            >
              <span
                className={`flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-[11px] font-semibold tabular-nums ${
                  s.rank <= 3 ? getPodiumStyles(s.rank).medal : 'border border-line bg-raised text-ink-muted'
                }`}
              >
                {s.rank}
              </span>
              <UserAvatar
                name={s.display_name}
                src={s.avatar_url}
                className="h-7 w-7 rounded-full border border-line"
                initialClassName="text-[11px]"
              />
              <span className="min-w-0 flex-1 truncate text-xs font-semibold text-ink">
                {s.display_name}
                {s.is_current_user && (
                  <span className="ml-1 font-semibold text-brand-highlight">&middot; You</span>
                )}
              </span>
              <span className="shrink-0 text-xs font-semibold tabular-nums text-ink">
                {formatIdr(s.total_spend_idr)}
              </span>
            </li>
          ))}
        </ol>
      )}
      {fanmeetTo && (
        <Link
          to={fanmeetTo}
          className="tm-btn-ghost mt-3 min-h-[44px] w-full px-4 text-xs"
        >
          Open fanmeet page
          <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
        </Link>
      )}
    </section>
  );
};

/** Loads the card for one booth. Shows nothing while loading, when private, or on error. */
export const BoothTopSupporters: React.FC<{ eventId: string; boothId: string }> = ({ eventId, boothId }) => {
  const [board, setBoard] = useState<PublicSupportersResponse | null>(null);

  useEffect(() => {
    let active = true;
    setBoard(null);
    supportersApi
      .getPublicSupporters(boothId)
      .then((res) => {
        if (active) setBoard(res);
      })
      .catch(() => {
        // An optional extra on this card: the booth details work without it.
      });
    return () => {
      active = false;
    };
  }, [boothId]);

  return board ? <SupporterPodiumCard board={board} fanmeetTo={fanmeetPath(eventId, boothId)} /> : null;
};
