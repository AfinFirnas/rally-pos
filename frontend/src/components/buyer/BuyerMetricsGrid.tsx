import React, { memo } from 'react';
import { Award, Trophy, Wallet } from 'lucide-react';
import { formatIdr } from '../../features/sales/ledgerEngine';
import type { LeaderboardStanding } from '../../features/sales/eventStandings';

interface BuyerMetricsGridProps {
  /** null = the server sent no standings. */
  standing: LeaderboardStanding | null;
  /** What the visitor spent at the event: the figure the leaderboard ranks. */
  totalSpendIdr: number;
  stampsCount: number;
  totalStampSlots: number;
}

const CARD = 'rounded-2xl border border-line bg-surface p-3.5 sm:p-4';
const CARD_LABEL = 'flex items-center justify-between gap-1 text-[11px] font-semibold text-ink-muted';
const CARD_VALUE = 'mt-1.5 truncate font-mono text-lg font-extrabold tabular-nums sm:text-xl';
const CARD_CAPTION = 'mt-1 truncate text-[11px] text-ink-muted tabular-nums';

function rankCaption(standing: LeaderboardStanding | null, totalSpendIdr: number): string {
  if (!standing?.targetEntry) return 'Not available right now';
  const gap = standing.targetEntry.gap_to_next_rank_idr;
  if (standing.leaderAhead && gap !== null) {
    return `${formatIdr(gap)} to pass #${standing.leaderAhead.rank_position}`;
  }
  return totalSpendIdr > 0 ? 'Leading the rally' : 'No purchases yet';
}

export const BuyerMetricsGrid: React.FC<BuyerMetricsGridProps> = memo(
  ({ standing, totalSpendIdr, stampsCount, totalStampSlots }) => {
    const progress = Math.min(1, stampsCount / Math.max(1, totalStampSlots));

    return (
      <section className="grid grid-cols-2 gap-3 sm:grid-cols-3" aria-label="Your event standing">
        <div className={`${CARD} col-span-2 sm:col-span-1`}>
          <div className={CARD_LABEL}>
            <span>Total Event Spend</span>
            <Wallet className="h-3.5 w-3.5 shrink-0 text-gold-ink" aria-hidden="true" />
          </div>
          <p className={`${CARD_VALUE} text-ink`}>{formatIdr(totalSpendIdr)}</p>
          <p className={CARD_CAPTION}>Your leaderboard total</p>
        </div>

        <div className={CARD}>
          <div className={CARD_LABEL}>
            <span>Event Rank</span>
            <Trophy className="h-3.5 w-3.5 shrink-0 text-brand-highlight" aria-hidden="true" />
          </div>
          <p className={`${CARD_VALUE} text-brand-highlight`}>
            #{standing?.targetEntry?.rank_position ?? '-'}
            {standing && (
              <span className="ml-1.5 font-sans text-[11px] font-medium text-ink-muted">
                / {standing.ranked.length}
              </span>
            )}
          </p>
          <p className={CARD_CAPTION}>{rankCaption(standing, totalSpendIdr)}</p>
        </div>

        <div className={CARD}>
          <div className={CARD_LABEL}>
            <span>Booth Stamps</span>
            <Award className="h-3.5 w-3.5 shrink-0 text-success-400" aria-hidden="true" />
          </div>
          <p className={`${CARD_VALUE} text-success-300`}>
            {stampsCount} / {totalStampSlots}
          </p>
          <div className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-raised">
            <div
              className="h-full w-full origin-left rounded-full bg-gradient-to-r from-accent-500 to-success-400 transition-transform duration-500"
              style={{ transform: `scaleX(${progress})` }}
            />
          </div>
        </div>
      </section>
    );
  }
);
BuyerMetricsGrid.displayName = 'BuyerMetricsGrid';
