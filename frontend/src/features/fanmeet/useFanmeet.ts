import { useCallback, useEffect, useState } from 'react';
import { startVisibleInterval } from '../../lib/pageVisibility';
import { reuseUnchanged } from '../../lib/structuralShare';
import { ApiHttpError } from '../../services/api/http';
import type { SupporterScope } from '../sales/supporterContracts';
import { fanmeetApi } from './fanmeetApi';
import type { FanmeetBoard, FanmeetStanding } from './fanmeetContracts';

/** An unchanged board answers 304, so polling a table QR page stays cheap. */
const POLL_MS = 15_000;

export interface FanmeetState {
  /** The board of `scope`; null while it loads. */
  board: FanmeetBoard | null;
  /** Whichever board loaded last: the booth's name and photo do not depend on the scope. */
  booth: FanmeetBoard | null;
  /** null when signed out, while loading and when it could not be loaded. */
  standing: FanmeetStanding | null;
  error: { notFound: boolean; message: string } | null;
  reload: () => void;
}

/** The fanmeet page's data, refreshed while the tab is visible. */
export function useFanmeet(
  eventId: string,
  boothId: string,
  scope: SupporterScope,
  viewerId: string | null
): FanmeetState {
  const [board, setBoard] = useState<FanmeetBoard | null>(null);
  const [standing, setStanding] = useState<{ viewerId: string; value: FanmeetStanding } | null>(null);
  const [error, setError] = useState<FanmeetState['error']>(null);
  const [reloads, setReloads] = useState(0);

  useEffect(() => {
    let active = true;
    const load = async () => {
      try {
        const next = await fanmeetApi.getFanmeetBoard(eventId, boothId, scope);
        if (!active) return;
        // An unchanged board stays the same object, so nothing re-renders.
        setBoard((prev) => reuseUnchanged(prev, next));
        setError(null);
      } catch (err) {
        if (!active) return;
        setError({
          notFound: err instanceof ApiHttpError && err.status === 404,
          message: err instanceof Error ? err.message : 'Could not load this board.',
        });
      }
    };
    void load();
    const stopPolling = startVisibleInterval(() => void load(), POLL_MS);
    return () => {
      active = false;
      stopPolling();
    };
  }, [eventId, boothId, scope, reloads]);

  const reload = useCallback(() => setReloads((n) => n + 1), []);
  const sameBooth = board && board.booth_id === boothId && board.event_id === eventId ? board : null;
  // Never show one scope's numbers under the other scope's label.
  const current = sameBooth?.scope === scope ? sameBooth : null;

  // A private board has no standings to show, and answers 404 for them. The
  // viewer id often arrives after the board: that must not load the board again.
  const standingViewerId = current && current.visibility !== 'private' ? viewerId : null;
  useEffect(() => {
    if (!standingViewerId) return undefined;
    let active = true;
    const load = async () => {
      try {
        const value = await fanmeetApi.getFanmeetStanding(eventId, boothId, scope, standingViewerId);
        if (active) setStanding((prev) => reuseUnchanged(prev, { viewerId: standingViewerId, value }));
      } catch {
        // The public board stands on its own; keep the last known standing.
      }
    };
    void load();
    const stopPolling = startVisibleInterval(() => void load(), POLL_MS);
    return () => {
      active = false;
      stopPolling();
    };
  }, [eventId, boothId, scope, standingViewerId, reloads]);

  return {
    board: current,
    booth: sameBooth,
    standing:
      standing && standing.viewerId === standingViewerId && standing.value.scope === scope ? standing.value : null,
    error,
    reload,
  };
}
