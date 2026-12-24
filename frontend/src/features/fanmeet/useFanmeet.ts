import { useCallback, useEffect, useState } from 'react';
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
        setBoard(next);
        setError(null);
        if (!viewerId || next.visibility === 'private') {
          setStanding(null);
          return;
        }
      } catch (err) {
        if (!active) return;
        setError({
          notFound: err instanceof ApiHttpError && err.status === 404,
          message: err instanceof Error ? err.message : 'Could not load this board.',
        });
        return;
      }
      try {
        const value = await fanmeetApi.getFanmeetStanding(eventId, boothId, scope, viewerId);
        if (active) setStanding({ viewerId, value });
      } catch {
        // The public board stands on its own; keep the last known standing.
      }
    };

    void load();
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') void load();
    }, POLL_MS);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [eventId, boothId, scope, viewerId, reloads]);

  const reload = useCallback(() => setReloads((n) => n + 1), []);
  const sameBooth = board && board.booth_id === boothId && board.event_id === eventId ? board : null;
  // Never show one scope's numbers under the other scope's label.
  const current = sameBooth?.scope === scope ? sameBooth : null;
  return {
    board: current,
    booth: sameBooth,
    standing:
      current && standing && standing.viewerId === viewerId && standing.value.scope === scope ? standing.value : null,
    error,
    reload,
  };
}
