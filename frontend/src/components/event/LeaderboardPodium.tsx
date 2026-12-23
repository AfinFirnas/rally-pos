import React from 'react';
import { Award, Crown, Flame, Sparkles } from 'lucide-react';
import { formatIdr } from '../../features/sales/ledgerEngine';
import type { LeaderboardEntry } from '../../types/types';
import { UserAvatar } from '../UserAvatar';
import { formatMaskedDisplayName, getPodiumStyles } from './leaderboardUtils';

interface LeaderboardPodiumProps {
  podiumOrder: readonly LeaderboardEntry[];
  totalBoothSlots: number;
  currentParticipantId?: string | null;
  privacyMask: boolean;
  tvMode: boolean;
  nowMs: number;
  resolveAvatar: (entry: LeaderboardEntry) => string | null;
}

export const LeaderboardPodium: React.FC<LeaderboardPodiumProps> = ({
  podiumOrder,
  totalBoothSlots,
  currentParticipantId,
  privacyMask,
  tvMode,
  nowMs,
  resolveAvatar,
}) => {
  if (podiumOrder.length === 0) return null;

  return (
    <div className="grid grid-cols-2 items-end gap-2 sm:grid-cols-3 sm:gap-4 sm:pt-3">
      {podiumOrder.map((entry) => {
        const style = getPodiumStyles(entry.rank_position);
        const displayName = privacyMask
          ? formatMaskedDisplayName(entry.username)
          : entry.username;
        const hasActiveStreak =
          entry.streak_expires_at !== null && Date.parse(entry.streak_expires_at) > nowMs;
        const isYou = entry.participant_id === currentParticipantId;

        return (
          <div
            key={entry.participant_id}
            className={`flex min-w-0 flex-col justify-between rounded-2xl border p-3 text-center transition-all duration-500 sm:p-4 ${
              style.card
            } ${isYou ? 'ring-2 ring-brand' : style.ring}`}
          >
            <div className="flex flex-col items-center">
              <div className="flex items-center gap-1">
                {entry.rank_position === 1 && (
                  <Crown className="h-4 w-4 text-gold-ink sm:h-5 sm:w-5" />
                )}
                <span
                  className={`inline-flex h-7 w-7 items-center justify-center rounded-lg text-xs font-semibold tabular-nums sm:h-8 sm:w-8 sm:text-sm ${style.medal}`}
                >
                  #{entry.rank_position}
                </span>
              </div>

              <UserAvatar
                name={displayName}
                src={resolveAvatar(entry)}
                className={`mt-2 rounded-full border border-line-strong ${
                  tvMode ? 'h-12 w-12 sm:h-14 sm:w-14' : 'h-8 w-8 sm:h-10 sm:w-10'
                }`}
                initialClassName={tvMode ? 'text-base' : 'text-xs sm:text-sm'}
              />
              <p
                className={`mt-1.5 w-full truncate font-semibold text-ink ${
                  tvMode ? 'text-lg sm:text-xl' : 'text-sm sm:text-base'
                }`}
              >
                {displayName}
              </p>
              {isYou && (
                <span className="mt-0.5 text-[10px] font-semibold text-brand-highlight">You</span>
              )}
            </div>

            <div className="mt-2.5 space-y-1">
              <p
                className={`truncate whitespace-nowrap font-semibold tabular-nums ${style.amount} ${
                  tvMode ? 'text-lg sm:text-2xl' : 'text-sm sm:text-lg'
                }`}
              >
                {formatIdr(entry.leaderboard_idr)}
              </p>
              <div className="flex items-center justify-center gap-1 text-[10px] text-ink-muted tabular-nums sm:text-xs">
                <Award className="h-3 w-3 shrink-0 text-ink-dim" />
                <span>
                  {entry.stamps_count}/{totalBoothSlots}
                </span>
                {hasActiveStreak && (
                  <Flame
                    className="h-3 w-3 shrink-0 text-gold-ink"
                    aria-label="1.25x streak active"
                  />
                )}
              </div>
            </div>
          </div>
        );
      })}
    </div>
  );
};

interface LeaderboardRankedListProps {
  top10Count: number;
  restTop10: readonly LeaderboardEntry[];
  targetEntry: LeaderboardEntry | null;
  totalBoothSlots: number;
  currentParticipantId?: string | null;
  privacyMask: boolean;
  tvMode: boolean;
  nowMs: number;
  resolveAvatar: (entry: LeaderboardEntry) => string | null;
}

export const LeaderboardRankedList: React.FC<LeaderboardRankedListProps> = ({
  top10Count,
  restTop10,
  targetEntry,
  totalBoothSlots,
  currentParticipantId,
  privacyMask,
  tvMode,
  nowMs,
  resolveAvatar,
}) => (
  <div className="rounded-2xl border border-line bg-surface p-4 sm:p-5">
    {top10Count === 0 ? (
      <p className="py-8 text-center text-sm text-ink-muted">
        No visitors have checked out at booths yet.
      </p>
    ) : restTop10.length === 0 ? (
      <p className="py-4 text-center text-xs text-ink-muted">
        All ranked visitors are shown on the podium above.
      </p>
    ) : (
      <div className="divide-y divide-line">
        {restTop10.map((entry) => {
          const displayName = privacyMask
            ? formatMaskedDisplayName(entry.username)
            : entry.username;
          const isYou = entry.participant_id === currentParticipantId;
          const hasActiveStreak =
            entry.streak_expires_at !== null && Date.parse(entry.streak_expires_at) > nowMs;

          return (
            <div
              key={entry.participant_id}
              className={`flex items-center justify-between gap-3 py-3 first:pt-1 last:pb-1 ${
                isYou ? '-mx-2.5 rounded-xl bg-brand/10 px-2.5' : ''
              }`}
            >
              <div className="flex min-w-0 items-center gap-3">
                <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-line bg-raised text-xs font-semibold text-ink-muted tabular-nums">
                  #{entry.rank_position}
                </span>
                <UserAvatar
                  name={displayName}
                  src={resolveAvatar(entry)}
                  className={`rounded-full border border-line ${tvMode ? 'h-10 w-10' : 'h-8 w-8'}`}
                  initialClassName={tvMode ? 'text-sm' : 'text-xs'}
                />
                <div className="min-w-0">
                  <div className="flex items-center gap-2">
                    <span
                      className={`min-w-0 truncate font-semibold text-ink ${
                        tvMode ? 'text-lg' : 'text-sm'
                      }`}
                    >
                      {displayName}
                    </span>
                    {isYou && (
                      <span className="shrink-0 text-[11px] font-semibold text-brand-highlight">
                        &middot; You
                      </span>
                    )}
                    {hasActiveStreak && (
                      <span className="inline-flex shrink-0 items-center gap-0.5 text-[11px] font-semibold text-gold-ink tabular-nums">
                        <Flame className="h-3 w-3" />
                        1.25x
                      </span>
                    )}
                  </div>
                  <p className="text-[11px] text-ink-dim tabular-nums">
                    {entry.stamps_count}/{totalBoothSlots} stamps
                  </p>
                </div>
              </div>

              <span
                className={`shrink-0 whitespace-nowrap font-semibold text-ink tabular-nums ${
                  tvMode ? 'text-xl' : 'text-sm sm:text-base'
                }`}
              >
                {formatIdr(entry.leaderboard_idr)}
              </span>
            </div>
          );
        })}
      </div>
    )}

    {targetEntry && targetEntry.rank_position > 10 && (
      <div className="mt-4 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-brand/40 bg-brand/10 px-4 py-3 text-xs tabular-nums">
        <div className="flex items-center gap-2 text-ink">
          <Sparkles className="h-4 w-4 text-brand-highlight" />
          <span>
            Your Rank: <strong>#{targetEntry.rank_position}</strong> &middot;{' '}
            {targetEntry.stamps_count}/{totalBoothSlots} stamps
          </span>
        </div>
        <span className="font-semibold text-ink">{formatIdr(targetEntry.leaderboard_idr)}</span>
      </div>
    )}
  </div>
);