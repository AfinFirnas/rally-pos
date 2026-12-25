import React from 'react';
import { UserAvatar } from '../../../components/UserAvatar';
import type { SupporterTier } from '../../../types/types';
import type { FanmeetSupporter } from '../fanmeetContracts';
import { formatRupiah } from '../fanmeetRules';
import { TierBadge } from './TierBadge';

/** Ranks #4 and below, up to the places the seller shows. */
export const FanmeetRankList: React.FC<{
  supporters: readonly FanmeetSupporter[];
  tiers: readonly SupporterTier[];
}> = ({ supporters, tiers }) => {
  const rows = supporters.filter((s) => s.rank > 3);
  if (rows.length === 0) return null;
  return (
    <ol
      start={4}
      aria-label={`Supporters from rank 4 to ${rows[rows.length - 1].rank}`}
      className="divide-y divide-line rounded-2xl border border-line bg-surface px-3 sm:px-5"
    >
      {rows.map((s) => (
        <li key={s.rank} className="contain-item flex items-center gap-2.5 py-2.5 sm:gap-3 sm:py-3">
          <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-line bg-raised text-xs font-semibold tabular-nums text-ink-muted">
            #{s.rank}
          </span>
          <UserAvatar
            name={s.display_name}
            src={s.avatar_url}
            className="h-9 w-9 rounded-full border border-line-strong"
            initialClassName="text-sm"
          />
          <div className="flex min-w-0 flex-1 flex-col items-start gap-1 sm:flex-row sm:items-center sm:gap-2">
            <span className="max-w-full truncate text-sm font-semibold text-ink">{s.display_name}</span>
            <TierBadge tier={s.tier} tiers={tiers} />
          </div>
          <span className="shrink-0 whitespace-nowrap text-sm font-semibold tabular-nums text-ink sm:text-base">
            {formatRupiah(s.total_spend_idr)}
          </span>
        </li>
      ))}
    </ol>
  );
};
