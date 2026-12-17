import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Award,
  Crown,
  Eye,
  EyeOff,
  Flame,
  Maximize2,
  Minimize2,
  Sparkles,
  Trophy,
} from 'lucide-react';
import {
  isAnonymousHandle,
  leaderboardAvatar,
  leaderboardHandle,
} from '../../features/identity/accountSettings';
import { UserAvatar } from '../UserAvatar';
import { computeLeaderboardStanding, formatIdr } from '../../features/sales/ledgerEngine';
import { apiClient } from '../../services/apiClient';
import type { ClientDataset, Event, LeaderboardEntry } from '../../types/types';

interface EventLeaderboardPanelProps {
  event: Event;
  dataset: ClientDataset;
  currentParticipantId?: string | null;
  /** Bumped by live updates to refetch standings without clearing them. */
  refreshToken?: number;
}

function formatMaskedDisplayName(username: string): string {
  const trimmed = username.trim();
  if (!trimmed) return 'Visitor';
  // Already anonymous by the attendee's own choice; "Anony***" reads like a leak.
  if (isAnonymousHandle(trimmed)) return trimmed;

  const spaceParts = trimmed.split(/\s+/);
  if (spaceParts.length >= 2) {
    return `${spaceParts[0]} ${spaceParts[1][0].toUpperCase()}.`;
  }

  const camelParts = trimmed.split(/(?=[A-Z])/).filter(Boolean);
  if (camelParts.length >= 2 && camelParts[0].length >= 2) {
    return `${camelParts[0]} ${camelParts[1][0].toUpperCase()}.`;
  }

  if (trimmed.length <= 3) return `${trimmed[0]}***`;
  return `${trimmed.slice(0, Math.min(5, trimmed.length - 1))}***`;
}

export const EventLeaderboardPanel: React.FC<EventLeaderboardPanelProps> = ({
  event,
  dataset,
  currentParticipantId,
  refreshToken = 0,
}) => {
  const [privacyMask, setPrivacyMask] = useState(false);
  const [tvMode, setTvMode] = useState(false);
  const [nowMs, setNowMs] = useState<number>(() => Date.now());
  const containerRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const id = window.setInterval(() => setNowMs(Date.now()), 5000);
    return () => window.clearInterval(id);
  }, []);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && tvMode) {
        setTvMode(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [tvMode]);

  const [remoteEntries, setRemoteEntries] = useState<LeaderboardEntry[] | null>(null);

  // Only a different event clears the standings; live refreshes swap them in place.
  useEffect(() => {
    setRemoteEntries(null);
  }, [event.id]);

  useEffect(() => {
    let active = true;
    void apiClient
      .getEventLeaderboard(event.id)
      .then((res) => {
        if (active && apiClient.isRemoteConfigured() && !apiClient.isFallbackActive()) {
          setRemoteEntries(res.entries);
        }
      })
      .catch(() => {
        // Fallback seamlessly to local dataset standings
      });
    return () => {
      active = false;
    };
  }, [event.id, refreshToken]);

  const userMap = useMemo(
    () => new Map(dataset.users.map((u) => [u.id, leaderboardHandle(u)])),
    [dataset.users]
  );
  // Fallback photos for Demo Mode / local standings (null for anonymous users).
  const avatarMap = useMemo(
    () => new Map(dataset.users.map((u) => [u.id, leaderboardAvatar(u)])),
    [dataset.users]
  );
  /** "Hide Names" and anonymous users also hide the photo (it identifies them). */
  const rowAvatar = (entry: LeaderboardEntry): string | null => {
    if (privacyMask || isAnonymousHandle(entry.username)) return null;
    return entry.avatar_url !== undefined ? entry.avatar_url ?? null : avatarMap.get(entry.user_id) ?? null;
  };

  const totalBoothSlots = useMemo(
    () => dataset.tenant_events.filter((te) => te.event_id === event.id).length + 1,
    [dataset.tenant_events, event.id]
  );

  const standing = useMemo(() => {
    if (remoteEntries && remoteEntries.length > 0) {
      return computeLeaderboardStanding(remoteEntries, currentParticipantId ?? undefined);
    }

    const entries: LeaderboardEntry[] = dataset.event_participants
      .filter((p) => p.event_id === event.id)
      .map((p) => ({
        participant_id: p.id,
        event_id: p.event_id,
        user_id: p.user_id,
        username: userMap.get(p.user_id) ?? 'Visitor',
        leaderboard_idr: p.leaderboard_idr,
        streak_expires_at: p.streak_expires_at,
        stamps_count: dataset.stamps.filter(
          (s) => s.event_id === event.id && s.participant_id === p.id
        ).length,
        rank_position: 0,
      }));

    return computeLeaderboardStanding(entries, currentParticipantId ?? undefined);
  }, [
    remoteEntries,
    dataset.event_participants,
    dataset.stamps,
    event.id,
    currentParticipantId,
    userMap,
  ]);

  const launchTvMode = async () => {
    setTvMode(true);
    try {
      if (containerRef.current?.requestFullscreen) {
        await containerRef.current.requestFullscreen();
      }
    } catch {
      // Fixed fullscreen overlay fallback works seamlessly on all devices
    }
  };

  const exitTvMode = async () => {
    setTvMode(false);
    try {
      if (document.fullscreenElement) {
        await document.exitFullscreen();
      }
    } catch {
      // Ignore fullscreen exit errors
    }
  };

  const top3 = standing.top10.slice(0, 3);
  const restTop10 = standing.top10.slice(3);

  // Olympic Podium visual order on sm+: #2 (left) | #1 (center, tallest) | #3 (right).
  // Below sm it is a 1 + 2 pyramid: #1 full width on top, #2 and #3 side by side.
  const podiumOrder = useMemo(() => {
    const r1 = top3.find((e) => e.rank_position === 1);
    const r2 = top3.find((e) => e.rank_position === 2);
    const r3 = top3.find((e) => e.rank_position === 3);
    return [r2, r1, r3].filter((e): e is LeaderboardEntry => Boolean(e));
  }, [top3]);

  const getPodiumStyles = (rank: number) => {
    if (rank === 1) {
      return {
        // sm+: extra padding plus a -12px lift and a soft gold ring, so the
        // winner reads as the tallest step. Below sm it keeps the 1 + 2 pyramid.
        card: 'order-1 col-span-2 min-h-[140px] sm:order-2 sm:col-span-1 sm:-mt-3 sm:min-h-[188px] sm:py-6 border-gold/60 bg-surface tint-gold shadow-[0_0_24px_rgba(245,158,11,0.12)]',
        ring: 'sm:ring-2 sm:ring-gold/30',
        medal: 'border border-gold/50 bg-medal-gold-bg text-medal-gold-ink',
        amount: 'text-gold-ink',
      };
    }
    if (rank === 2) {
      return {
        card: 'order-2 min-h-[132px] sm:order-1 sm:min-h-[160px] border-line-strong bg-surface tint-silver',
        ring: '',
        medal: 'border border-line-strong bg-medal-silver-bg text-medal-silver-ink',
        amount: 'text-ink',
      };
    }
    return {
      card: 'order-3 min-h-[132px] sm:min-h-[148px] border-flame-700/60 bg-surface tint-bronze',
      ring: '',
      medal: 'border border-flame-700/50 bg-medal-bronze-bg text-medal-bronze-ink',
      amount: 'text-flame-300',
    };
  };

  return (
    <div
      ref={containerRef}
      className={
        tvMode
          ? 'fixed inset-0 z-50 flex flex-col space-y-5 overflow-y-auto bg-canvas [background-image:var(--sky-gradient)] p-6 sm:p-10'
          : 'space-y-5'
      }
    >
      {/* Header & Display Controls */}
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-line bg-surface p-4 sm:p-5">
        <div>
          <div className="flex items-center gap-2">
            <Trophy className="h-5 w-5 text-ink-muted" />
            <h2
              className={`font-semibold text-ink ${
                tvMode ? 'text-2xl sm:text-3xl' : 'text-lg sm:text-xl'
              }`}
            >
              {event.name} &mdash; Top 10
            </h2>
          </div>
          <p className="mt-1 text-xs text-ink-muted">
            Ranked by <strong className="font-semibold text-ink">Leaderboard Score (IDR)</strong>{' '}
            including streak and Gold Boost bonuses.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => setPrivacyMask((prev) => !prev)}
            aria-pressed={privacyMask}
            className={`inline-flex min-h-[40px] items-center gap-1.5 rounded-xl border px-3 py-1.5 text-xs font-semibold transition ${
              privacyMask
                ? 'border-line-strong bg-raised text-ink'
                : 'border-line bg-transparent text-ink-muted hover:border-line-strong hover:text-ink'
            }`}
          >
            {privacyMask ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
            <span>{privacyMask ? 'Names Hidden' : 'Hide Names'}</span>
          </button>

          {tvMode ? (
            <button
              type="button"
              onClick={() => void exitTvMode()}
              className="tm-btn-ghost min-h-[40px] px-3.5 py-1.5 text-xs"
            >
              <Minimize2 className="h-4 w-4" />
              <span>Exit TV</span>
            </button>
          ) : (
            <button
              type="button"
              onClick={() => void launchTvMode()}
              className="tm-btn-ghost min-h-[40px] px-3.5 py-1.5 text-xs"
            >
              <Maximize2 className="h-4 w-4" />
              <span>TV Display</span>
            </button>
          )}
        </div>
      </div>

      {/* Podium: 1 + 2 pyramid below sm, 3-column Olympic podium (#2 | #1 | #3) on sm+ */}
      {podiumOrder.length > 0 && (
        <div className="grid grid-cols-2 items-end gap-2 sm:grid-cols-3 sm:gap-4 sm:pt-3">
          {podiumOrder.map((entry) => {
            const style = getPodiumStyles(entry.rank_position);
            const displayName = privacyMask
              ? formatMaskedDisplayName(entry.username)
              : entry.username;
            const hasActiveStreak =
              entry.streak_expires_at !== null &&
              Date.parse(entry.streak_expires_at) > nowMs;
            const isYou = entry.participant_id === currentParticipantId;

            return (
              <div
                key={entry.participant_id}
                className={`flex min-w-0 flex-col justify-between rounded-2xl border p-3 sm:p-4 text-center transition-all duration-500 ${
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
                    src={rowAvatar(entry)}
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
                  <div className="flex items-center justify-center gap-1 text-[10px] text-ink-muted sm:text-xs tabular-nums">
                    <Award className="h-3 w-3 shrink-0 text-ink-dim" />
                    <span>
                      {entry.stamps_count}/{totalBoothSlots}
                    </span>
                    {hasActiveStreak && (
                      <Flame className="h-3 w-3 shrink-0 text-gold-ink" aria-label="1.25x streak active" />
                    )}
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {/* Ranked List #4 to #10 (Never duplicates #1–#3) */}
      <div className="rounded-2xl border border-line bg-surface p-4 sm:p-5">
        {standing.top10.length === 0 ? (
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
                entry.streak_expires_at !== null &&
                Date.parse(entry.streak_expires_at) > nowMs;

              return (
                <div
                  key={entry.participant_id}
                  className={`flex items-center justify-between gap-3 py-3 first:pt-1 last:pb-1 ${
                    isYou ? 'rounded-xl bg-brand/10 px-2.5 -mx-2.5' : ''
                  }`}
                >
                  <div className="flex items-center gap-3 min-w-0">
                    <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-line bg-raised text-xs font-semibold text-ink-muted tabular-nums">
                      #{entry.rank_position}
                    </span>
                    <UserAvatar
                      name={displayName}
                      src={rowAvatar(entry)}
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
                          <span className="inline-flex shrink-0 items-center gap-0.5 text-[11px] font-semibold tabular-nums text-gold-ink">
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

        {/* Outside Top 10 Personal Standing Banner */}
        {standing.targetEntry && standing.targetEntry.rank_position > 10 && (
          <div className="mt-4 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-brand/40 bg-brand/10 px-4 py-3 text-xs tabular-nums">
            <div className="flex items-center gap-2 text-ink">
              <Sparkles className="h-4 w-4 text-brand-highlight" />
              <span>
                Your Rank: <strong>#{standing.targetEntry.rank_position}</strong> &middot;{' '}
                {standing.targetEntry.stamps_count}/{totalBoothSlots} stamps
              </span>
            </div>
            <span className="font-semibold text-ink">
              {formatIdr(standing.targetEntry.leaderboard_idr)}
            </span>
          </div>
        )}
      </div>
    </div>
  );
};