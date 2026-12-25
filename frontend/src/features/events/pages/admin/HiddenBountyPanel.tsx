import React from 'react';
import { Gift, Shuffle } from 'lucide-react';
import type { BountyTools } from './useBounties';

/** Hourly Hidden Bounty Scheduler: 3-5 secret booths whose sales win a surprise prize. */
export const HiddenBountyPanel: React.FC<{ bounties: BountyTools }> = ({ bounties }) => {
  const { radarBooths, handleToggleHiddenBounty, handleRotateHourlyHiddenBounties } = bounties;
  return (
    <section className="rounded-2xl border border-line bg-surface p-6 shadow-md">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="flex items-center gap-2 text-lg font-bold text-ink">
            <Gift className="h-5 w-5 text-accent-400" />
            Hourly Hidden Bounty Scheduler (3–5 Secret Booths)
          </h2>
          <p className="mt-1 text-xs text-ink-muted">
            A sale at a secret booth tells the seller to hand over a surprise prize. It doesn&apos;t
            change the leaderboard, which counts exact Rupiah only.
          </p>
        </div>

        <button
          type="button"
          onClick={() => void handleRotateHourlyHiddenBounties()}
          className="inline-flex items-center gap-1.5 rounded-xl bg-accent-600 px-4 py-2 text-xs font-bold text-on-brand hover:bg-accent-500"
        >
          <Shuffle className="h-4 w-4" />
          Rotate 3–5 Secret Booths
        </button>
      </div>

      <div className="mt-4 grid gap-2.5 sm:grid-cols-2 lg:grid-cols-4">
        {radarBooths.map((booth) => (
          <button
            key={booth.id}
            type="button"
            onClick={() =>
              void handleToggleHiddenBounty(booth.id, !booth.is_hidden_bounty)
            }
            className={`flex items-center justify-between rounded-xl border p-3 text-left text-xs transition-colors ${
              booth.is_hidden_bounty
                ? 'border-accent-400/60 bg-accent-500/15 text-ink'
                : 'border-line bg-recess/60 text-ink-muted hover:border-line-strong'
            }`}
          >
            <div className="min-w-0 pr-2">
              <span className="font-mono text-[10px] font-bold text-brand-highlight">
                {booth.booth_number}
              </span>
              <p className="truncate font-semibold text-ink">{booth.brand_name}</p>
            </div>
            <span
              className={`shrink-0 rounded-full px-2 py-0.5 text-[10px] font-bold ${
                booth.is_hidden_bounty
                  ? 'bg-accent-500 text-on-brand'
                  : 'bg-raised text-ink-muted'
              }`}
            >
              {booth.is_hidden_bounty ? 'SECRET ON' : 'OFF'}
            </span>
          </button>
        ))}
      </div>
    </section>
  );
};
