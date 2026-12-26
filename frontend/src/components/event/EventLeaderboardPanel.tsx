import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Eye, EyeOff, Maximize2, Minimize2, Trophy } from 'lucide-react';
import { useSession } from '../../context/AppContext';
import {
  isAnonymousHandle,
  leaderboardAvatar,
  leaderboardHandle,
} from '../../features/identity/accountSettings';
import {
  buildLeaderboardEntries,
  canRankEvent,
  computeLeaderboardStanding,
} from '../../features/sales/eventStandings';
import { reuseUnchanged } from '../../lib/structuralShare';
import { apiClient } from '../../services/apiClient';
import type { ClientDataset, Event, LeaderboardEntry } from '../../types/types';
import { LeaderboardPodium, LeaderboardRankedList } from './LeaderboardPodium';
import { orderPodiumEntries } from './leaderboardUtils';

interface EventLeaderboardPanelProps {
  event: Event;
  dataset: ClientDataset;
  currentParticipantId?: string | null;
  /** Bumped by live updates to refetch standings without clearing them. */
  refreshToken?: number;
}

export const EventLeaderboardPanel: React.FC<EventLeaderboardPanelProps> = ({
  event,
  dataset,
  currentParticipantId,
  refreshToken = 0,
}) => {
  const { isDemoMode } = useSession();
  const [privacyMask, setPrivacyMask] = useState(false);
  const [tvMode, setTvMode] = useState(false);
  const [remoteEntries, setRemoteEntries] = useState<LeaderboardEntry[] | null>(null);
  /** The server has answered, or could not: until then nothing is missing yet. */
  const [asked, setAsked] = useState(false);
  const containerRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    setRemoteEntries(null);
    setAsked(false);
  }, [event.id]);

  useEffect(() => {
    let active = true;
    void apiClient
      .getEventLeaderboard(event.id)
      .then((res) => {
        if (active && apiClient.isRemoteConfigured() && !apiClient.isFallbackActive()) {
          setRemoteEntries((prev) => reuseUnchanged(prev, res.entries));
        }
      })
      .catch(() => {
        // Fallback seamlessly to local dataset standings
      })
      .finally(() => {
        if (active) setAsked(true);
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
    () => {
      const booths = dataset.tenant_events.filter((te) => te.event_id === event.id).length;
      return booths > 0 ? booths + 1 : 0;
    },
    [dataset.tenant_events, event.id]
  );

  // Until the server's board arrives (and in Demo Mode): the same board from the
  // data at hand. null = that data cannot rank anybody.
  const localEntries = useMemo(() => {
    const source = {
      event_participants: dataset.event_participants,
      stamps: dataset.stamps,
      transactions: dataset.transactions,
    };
    return canRankEvent(source, event.id, isDemoMode)
      ? buildLeaderboardEntries(source, event.id, (id) => userMap.get(id) ?? 'Visitor')
      : null;
  }, [dataset.event_participants, dataset.stamps, dataset.transactions, event.id, isDemoMode, userMap]);

  const entries = remoteEntries && remoteEntries.length > 0 ? remoteEntries : localEntries ?? remoteEntries;
  const standing = useMemo(
    () => computeLeaderboardStanding(entries ?? [], currentParticipantId ?? undefined),
    [entries, currentParticipantId]
  );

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
            Ranked by confirmed Rupiah spend across all booths.{' '}
            <span className="block">Ties go to more booth stamps, then earliest supporter.</span>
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

      {entries === null ? (
        <p role="status" className="rounded-2xl border border-line bg-surface p-8 text-center text-sm text-ink-muted">
          {asked
            ? 'The leaderboard isn\u2019t available right now. Please try again in a moment.'
            : 'Loading leaderboard...'}
        </p>
      ) : (
        <>
          <LeaderboardPodium
            podiumOrder={podiumOrder}
            totalBoothSlots={totalBoothSlots}
            currentParticipantId={currentParticipantId}
            privacyMask={privacyMask}
            tvMode={tvMode}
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
            resolveAvatar={resolveAvatar}
          />
        </>
      )}
    </div>
  );
};