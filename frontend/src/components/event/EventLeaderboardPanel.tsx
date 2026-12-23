import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Eye, EyeOff, Maximize2, Minimize2, Trophy } from 'lucide-react';
import {
  isAnonymousHandle,
  leaderboardAvatar,
  leaderboardHandle,
} from '../../features/identity/accountSettings';
import { computeLeaderboardStanding } from '../../features/sales/ledgerEngine';
import { buildLeaderboardEntries, scoringRules } from '../../features/sales/scoring';
import { apiClient } from '../../services/apiClient';
import type { ClientDataset, Event, LeaderboardEntry } from '../../types/types';
import { LeaderboardPodium, LeaderboardRankedList } from './LeaderboardPodium';
import { HowPointsWork } from './HowPointsWork';
import { orderPodiumEntries } from './leaderboardUtils';

interface EventLeaderboardPanelProps {
  event: Event;
  dataset: ClientDataset;
  currentParticipantId?: string | null;
  /** Bumped by live updates to refetch standings without clearing them. */
  refreshToken?: number;
}

const STREAK_POLL_MS = 5000;

export const EventLeaderboardPanel: React.FC<EventLeaderboardPanelProps> = ({
  event,
  dataset,
  currentParticipantId,
  refreshToken = 0,
}) => {
  const [privacyMask, setPrivacyMask] = useState(false);
  const [tvMode, setTvMode] = useState(false);
  const [nowMs, setNowMs] = useState<number>(() => Date.now());
  const [remoteEntries, setRemoteEntries] = useState<LeaderboardEntry[] | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);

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

  useEffect(() => {
    if (!tvMode) return undefined;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setTvMode(false);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [tvMode]);

  const userMap = useMemo(
    () => new Map(dataset.users.map((u) => [u.id, leaderboardHandle(u)])),
    [dataset.users]
  );

  const avatarMap = useMemo(
    () => new Map(dataset.users.map((u) => [u.id, leaderboardAvatar(u)])),
    [dataset.users]
  );

  const totalBoothSlots = useMemo(
    () => dataset.tenant_events.filter((te) => te.event_id === event.id).length + 1,
    [dataset.tenant_events, event.id]
  );

  const standing = useMemo(() => {
    const entries =
      remoteEntries && remoteEntries.length > 0
        ? remoteEntries
        : buildLeaderboardEntries(dataset, event.id, (id) => userMap.get(id) ?? 'Visitor');
    return computeLeaderboardStanding(entries, currentParticipantId ?? undefined);
  }, [remoteEntries, dataset, event.id, currentParticipantId, userMap]);

  const hasAnyStreak = useMemo(
    () => standing.top10.some((entry) => entry.streak_expires_at !== null),
    [standing.top10]
  );

  useEffect(() => {
    if (!hasAnyStreak) return undefined;
    setNowMs(Date.now());
    const id = window.setInterval(() => setNowMs(Date.now()), STREAK_POLL_MS);
    return () => window.clearInterval(id);
  }, [hasAnyStreak]);

  const resolveAvatar = useCallback(
    (entry: LeaderboardEntry): string | null => {
      if (privacyMask || isAnonymousHandle(entry.username)) return null;
      return entry.avatar_url !== undefined
        ? entry.avatar_url ?? null
        : avatarMap.get(entry.user_id) ?? null;
    },
    [privacyMask, avatarMap]
  );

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

  const podiumOrder = useMemo(
    () => orderPodiumEntries(standing.top10.slice(0, 3)),
    [standing.top10]
  );
  const restTop10 = standing.top10.slice(3);

  return (
    <div
      ref={containerRef}
      className={
        tvMode
          ? 'fixed inset-0 z-50 flex flex-col space-y-5 overflow-y-auto bg-canvas [background-image:var(--sky-gradient)] p-6 sm:p-10'
          : 'space-y-5'
      }
    >
      <div className="relative z-20 flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-line bg-surface p-4 sm:p-5">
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
            Ranked by <strong className="font-semibold text-ink">points</strong>.
            {scoringRules(event).maxPointableSpendPerBooth !== null &&
              ' Exploring more booths beats one big purchase.'}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <HowPointsWork event={event} />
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

      <LeaderboardPodium
        podiumOrder={podiumOrder}
        totalBoothSlots={totalBoothSlots}
        currentParticipantId={currentParticipantId}
        privacyMask={privacyMask}
        tvMode={tvMode}
        nowMs={nowMs}
        resolveAvatar={resolveAvatar}
      />

      <LeaderboardRankedList
        top10Count={standing.top10.length}
        restTop10={restTop10}
        targetEntry={standing.targetEntry}
        totalBoothSlots={totalBoothSlots}
        currentParticipantId={currentParticipantId}
        privacyMask={privacyMask}
        tvMode={tvMode}
        nowMs={nowMs}
        resolveAvatar={resolveAvatar}
      />
    </div>
  );
};