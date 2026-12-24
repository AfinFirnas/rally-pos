import React from 'react';
import type { SupporterTier } from '../../../types/types';
import type { FanmeetStanding } from '../fanmeetContracts';
import { formatRupiah, standingMessage } from '../fanmeetRules';
import { TierBadge } from './TierBadge';

/**
 * The signed-in visitor's own place, pinned to the bottom of the screen. Only
 * they see it, so it shows their total even when they are anonymous on the board.
 */
export const YourStandingBar: React.FC<{
  standing: FanmeetStanding;
  tiers: readonly SupporterTier[];
  /** The board is final: its event is over. */
  ended?: boolean;
}> = ({ standing, tiers, ended = false }) => {
  const message = standingMessage(standing, ended);
  if (!message) return null;
  return (
    <section
      aria-label="Your standing"
      className="sticky bottom-0 z-30 -mx-4 border-t border-line-strong bg-overlay px-4 pb-[max(0.75rem,env(safe-area-inset-bottom))] pt-3 shadow-[0_-8px_24px_rgba(0,0,0,0.18)] sm:bottom-4 sm:mx-0 sm:rounded-2xl sm:border sm:py-3.5"
    >
      <div className="flex items-center gap-3">
        <span className="flex h-10 min-w-[40px] shrink-0 items-center justify-center rounded-xl bg-brand px-1.5 text-sm font-semibold tabular-nums text-on-brand">
          {standing.rank === null ? '–' : `#${standing.rank}`}
        </span>
        <div className="min-w-0 flex-1" role="status">
          <p className="text-sm font-semibold leading-snug tabular-nums text-ink">{message.headline}</p>
          {message.detail && <p className="text-xs tabular-nums text-ink-muted">{message.detail}</p>}
          <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-ink-muted">
            <span className="tabular-nums">
              Your total:{' '}
              <strong className="font-semibold text-ink">{formatRupiah(standing.total_spend_idr ?? 0)}</strong>
            </span>
            <TierBadge tier={standing.tier} tiers={tiers} />
          </div>
        </div>
      </div>
    </section>
  );
};
