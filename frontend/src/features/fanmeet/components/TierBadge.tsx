import React from 'react';
import { Gem } from 'lucide-react';
import type { SupporterTier } from '../../../types/types';
import { tierLevel } from '../fanmeetRules';

const LEVEL_STYLES = {
  0: 'border-line bg-raised text-ink-muted',
  1: 'border-transparent bg-accent-soft text-accent-strong',
  2: 'border-line-strong bg-medal-silver-bg text-medal-silver-ink',
  3: 'border-gold/50 bg-medal-gold-bg text-medal-gold-ink',
} as const;

/** The supporter tier someone reached at this booth. Renders nothing below the first tier. */
export const TierBadge: React.FC<{
  tier: string | null | undefined;
  tiers: readonly SupporterTier[];
  /** For narrow cards: no icon on phones, and a long name wraps instead of being cut off. */
  compact?: boolean;
  className?: string;
}> = ({ tier, tiers, compact = false, className = '' }) =>
  tier ? (
    <span
      className={`inline-flex min-w-0 max-w-full items-center gap-1 border py-0.5 text-[10px] font-semibold sm:text-[11px] ${
        compact ? 'rounded-xl px-1.5 sm:px-2' : 'rounded-full px-2'
      } ${
        LEVEL_STYLES[tierLevel(tier, tiers)]
      } ${className}`}
    >
      <Gem className={`h-3 w-3 shrink-0 ${compact ? 'hidden sm:block' : ''}`} aria-hidden="true" />
      <span className={compact ? 'line-clamp-2 leading-tight [overflow-wrap:anywhere]' : 'truncate'}>{tier}</span>
    </span>
  ) : null;
