import React from 'react';
import { Crown } from 'lucide-react';
import { getPodiumStyles, getPodiumTint } from '../../../components/event/leaderboardUtils';
import { UserAvatar } from '../../../components/UserAvatar';
import type { SupporterTier } from '../../../types/types';
import type { FanmeetSupporter } from '../fanmeetContracts';
import { formatRupiah } from '../fanmeetRules';
import { TierBadge } from './TierBadge';

/** Seen as #2 | #1 | #3, read out as #1, #2, #3. */
const PLACES: Record<number, { cell: string; crown: string; avatar: string }> = {
  1: { cell: 'col-start-2 pb-5 pt-3 sm:pb-8 sm:pt-5', crown: 'text-gold-ink', avatar: 'h-14 w-14 sm:h-20 sm:w-20' },
  2: { cell: 'col-start-1 pb-3 pt-2 sm:pb-5 sm:pt-4', crown: 'text-ink-muted', avatar: 'h-11 w-11 sm:h-16 sm:w-16' },
  3: { cell: 'col-start-3 py-2 sm:py-3', crown: 'text-flame-300', avatar: 'h-11 w-11 sm:h-16 sm:w-16' },
};

/** The first three supporters of a booth on gold, silver and bronze cards. */
export const FanmeetPodium: React.FC<{
  supporters: readonly FanmeetSupporter[];
  tiers: readonly SupporterTier[];
}> = ({ supporters, tiers }) => (
  <ol aria-label="Top 3 supporters" className="grid grid-cols-3 items-end gap-2 sm:gap-4">
    {supporters
      .filter((s) => s.rank <= 3)
      .map((s) => {
        const style = getPodiumStyles(s.rank);
        const place = PLACES[s.rank];
        return (
          <li
            key={s.rank}
            className={`row-start-1 flex min-w-0 flex-col items-center rounded-2xl border bg-surface px-1.5 text-center sm:px-4 ${getPodiumTint(
              s.rank
            )} ${place.cell}`}
          >
            <Crown className={`h-4 w-4 sm:h-6 sm:w-6 ${place.crown}`} aria-hidden="true" />
            <div className="relative mt-1">
              <UserAvatar
                name={s.display_name}
                src={s.avatar_url}
                className={`rounded-full border-2 border-line-strong ${place.avatar}`}
                initialClassName="text-base sm:text-xl"
              />
              <span
                className={`absolute -bottom-2 left-1/2 inline-flex h-5 min-w-[24px] -translate-x-1/2 items-center justify-center rounded-md px-1 text-[11px] font-semibold tabular-nums sm:h-6 sm:text-xs ${style.medal}`}
              >
                #{s.rank}
              </span>
            </div>
            <p className="mt-3.5 line-clamp-2 w-full text-xs font-semibold leading-tight text-ink [overflow-wrap:anywhere] sm:text-base">
              {s.display_name}
            </p>
            <TierBadge tier={s.tier} tiers={tiers} compact className="mt-1.5" />
            <p
              className={`mt-1.5 w-full text-xs font-semibold leading-tight tabular-nums [overflow-wrap:anywhere] sm:text-lg ${style.amount}`}
            >
              {formatRupiah(s.total_spend_idr)}
            </p>
          </li>
        );
      })}
  </ol>
);
