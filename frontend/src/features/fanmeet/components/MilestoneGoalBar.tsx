import React from 'react';
import { PartyPopper, Target } from 'lucide-react';
import type { FanmeetBoard } from '../fanmeetContracts';
import { formatRupiah, goalProgress } from '../fanmeetRules';

/** "Rp 1.850.000 / Rp 3.000.000 — Special Group Pose Session", with a progress bar. */
export const MilestoneGoalBar: React.FC<{ goal: NonNullable<FanmeetBoard['goal']> }> = ({ goal }) => {
  const { percent, reached, remainingIdr } = goalProgress(goal.raised_idr, goal.target_idr);
  const Icon = reached ? PartyPopper : Target;
  return (
    <section aria-label="Milestone goal" className="rounded-2xl border border-line bg-surface p-4 sm:p-5">
      <div className="flex items-start justify-between gap-3">
        <h2 className="flex min-w-0 items-start gap-2 text-sm font-semibold text-ink sm:text-base">
          <Icon className="mt-0.5 h-4 w-4 shrink-0 text-gold-ink" aria-hidden="true" />
          <span className="min-w-0 [overflow-wrap:anywhere]">{goal.label}</span>
        </h2>
        <span className="shrink-0 text-sm font-semibold tabular-nums text-ink">{percent}%</span>
      </div>
      <div
        role="progressbar"
        aria-label={goal.label}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={percent}
        aria-valuetext={`${formatRupiah(goal.raised_idr)} of ${formatRupiah(goal.target_idr)}`}
        className="mt-3 h-3 overflow-hidden rounded-full border border-line bg-recess"
      >
        <div
          className="h-full rounded-full bg-brand transition-[width] duration-700"
          style={{ width: `${percent}%` }}
        />
      </div>
      <p className="mt-2 flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5 text-xs tabular-nums text-ink-muted">
        <span>
          <strong className="font-semibold text-ink">{formatRupiah(goal.raised_idr)}</strong> /{' '}
          {formatRupiah(goal.target_idr)}
        </span>
        <span>{reached ? 'Goal reached!' : `${formatRupiah(remainingIdr)} to go`}</span>
      </p>
    </section>
  );
};
