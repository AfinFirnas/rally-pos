import React from 'react';
import { Award, Clock, Flame, Lock, TrendingUp, Trophy } from 'lucide-react';
import { formatIdr } from '../../features/sales/ledgerEngine';
import type { EventParticipant } from '../../types/types';
import { formatCountdownMmSs, type LeaderboardStanding, type StreakInfo } from './buyerUtils';

interface BuyerMetricsGridProps {
  participant: EventParticipant;
  standing: LeaderboardStanding;
  stampsCount: number;
  totalStampSlots: number;
}

export const BuyerMetricsGrid: React.FC<BuyerMetricsGridProps> = ({
  participant,
  standing,
  stampsCount,
  totalStampSlots,
}) => {
  const boostDeltaIdr = Math.max(0, participant.leaderboard_idr - participant.actual_spent_idr);
  const stampProgressPct = Math.min(
    100,
    Math.round((stampsCount / Math.max(1, totalStampSlots)) * 100)
  );

  return (
    <section className="space-y-2.5">
      <div className="sky-glass flex items-center justify-between gap-2 rounded-xl px-3 py-2 text-xs text-ink-muted">
        <span className="inline-flex items-center gap-1.5 font-medium text-ink-soft">
          <Lock className="h-3.5 w-3.5 text-success-400" />
          Personal Spend Summary &middot; Private
        </span>
        <span className="hidden text-ink-muted sm:inline">Live standings &amp; stamp progress</span>
      </div>

      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <div className="rounded-2xl border border-line bg-surface/95 p-3.5 sm:p-4">
          <div className="flex items-center justify-between gap-1 text-[11px] font-semibold text-ink-muted">
            <span>Total Spent (Private)</span>
            <Lock className="h-3.5 w-3.5 shrink-0 text-success-400" />
          </div>
          <p className="mt-1.5 truncate font-mono text-lg font-extrabold text-ink tabular-nums sm:text-xl">
            {formatIdr(participant.actual_spent_idr)}
          </p>
          <p className="mt-1 truncate text-[11px] text-ink-muted">Only visible to you</p>
        </div>

        <div className="rounded-2xl border border-warning-500/30 bg-surface bg-gradient-to-br from-surface to-warning-950/20 p-3.5 sm:p-4">
          <div className="flex items-center justify-between gap-1 text-[11px] font-semibold text-warning-300">
            <span className="truncate">Leaderboard Score (IDR)</span>
            <TrendingUp className="h-3.5 w-3.5 shrink-0 text-warning-400" />
          </div>
          <p className="mt-1.5 truncate font-mono text-lg font-extrabold text-warning-300 tabular-nums sm:text-xl">
            {formatIdr(participant.leaderboard_idr)}
          </p>
          <p className="mt-1 truncate text-[11px] text-ink-soft tabular-nums">
            {boostDeltaIdr > 0 ? `+${formatIdr(boostDeltaIdr)} boost bonus` : 'Public rally ranking'}
          </p>
        </div>

        <div className="rounded-2xl border border-line bg-surface/95 p-3.5 sm:p-4">
          <div className="flex items-center justify-between gap-1 text-[11px] font-semibold text-ink-muted">
            <span>Event Rank</span>
            <Trophy className="h-3.5 w-3.5 shrink-0 text-brand-highlight" />
          </div>
          <p className="mt-1.5 font-mono text-lg font-extrabold text-brand-highlight tabular-nums sm:text-xl">
            #{standing.targetEntry?.rank_position ?? '-'}
            <span className="ml-1.5 font-sans text-[11px] font-medium text-ink-muted">
              / {standing.ranked.length}
            </span>
          </p>
          <p className="mt-1 truncate text-[11px] text-ink-soft tabular-nums">
            {standing.leaderAhead
              ? `${formatIdr(standing.gapToOvertakeIdr)} to pass #${standing.leaderAhead.rank_position}`
              : 'Leading the rally'}
          </p>
        </div>

        <div className="rounded-2xl border border-line bg-surface/95 p-3.5 sm:p-4">
          <div className="flex items-center justify-between gap-1 text-[11px] font-semibold text-ink-muted">
            <span>Booth Stamps</span>
            <Award className="h-3.5 w-3.5 shrink-0 text-success-400" />
          </div>
          <p className="mt-1.5 font-mono text-lg font-extrabold text-success-300 tabular-nums sm:text-xl">
            {stampsCount} / {totalStampSlots}
          </p>
          <div className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-raised">
            <div
              className="h-full rounded-full bg-gradient-to-r from-accent-500 to-success-400 transition-all duration-500"
              style={{ width: `${stampProgressPct}%` }}
            />
          </div>
        </div>
      </div>
    </section>
  );
};

interface StreakBannerProps {
  streakInfo: StreakInfo;
}

const STREAK_STEPS = [1, 2, 3] as const;

export const StreakBanner: React.FC<StreakBannerProps> = ({ streakInfo }) => (
  <div
    className={`rounded-2xl border p-4 transition ${
      streakInfo.isActive
        ? 'border-flame-400/50 bg-surface bg-gradient-to-r from-flame-950/55 via-surface to-warning-950/45'
        : 'border-line bg-surface/95'
    }`}
  >
    <div className="flex flex-wrap items-center justify-between gap-2">
      <div className="flex items-center gap-2.5">
        <div
          className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-xl ${
            streakInfo.isActive ? 'bg-flame-500/25 text-flame-300' : 'bg-raised text-ink-muted'
          }`}
        >
          <Flame className="h-5 w-5" />
        </div>
        <div>
          <p className="text-sm font-bold text-ink">
            {streakInfo.isActive
              ? '1.25x Speedrunner Streak Active'
              : '60-Minute Streak Bonus (1.25x)'}
          </p>
          <p className="text-xs text-ink-soft">
            {streakInfo.isActive
              ? 'Purchases earn 1.25x Leaderboard Score (stacks with Gold Boosts).'
              : `Shop at 3 distinct booths within 60 min (${Math.min(3, streakInfo.distinctLast60m)}/3 so far).`}
          </p>
        </div>
      </div>

      {streakInfo.isActive ? (
        <div className="flex items-center gap-1.5 rounded-xl border border-flame-400/40 bg-recess/80 px-3 py-1.5 font-mono text-sm font-extrabold text-flame-300 tabular-nums">
          <Clock className="h-4 w-4" />
          <span>{formatCountdownMmSs(streakInfo.remainingMs)}</span>
        </div>
      ) : (
        <div className="flex items-center gap-1.5">
          {STREAK_STEPS.map((step) => (
            <span
              key={step}
              className={`flex h-7 w-7 items-center justify-center rounded-lg text-xs font-bold tabular-nums ${
                streakInfo.distinctLast60m >= step
                  ? 'bg-flame-500 text-on-gold'
                  : 'border border-line-strong bg-recess text-ink-dim'
              }`}
            >
              {step}
            </span>
          ))}
        </div>
      )}
    </div>

    {streakInfo.isActive && (
      <div className="mt-3 h-1.5 w-full overflow-hidden rounded-full bg-recess/80">
        <div
          className="h-full rounded-full bg-gradient-to-r from-flame-500 to-warning-300 transition-all duration-1000"
          style={{ width: `${streakInfo.progressPct}%` }}
        />
      </div>
    )}
  </div>
);