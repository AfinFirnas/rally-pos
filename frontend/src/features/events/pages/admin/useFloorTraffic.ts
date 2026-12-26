import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useApp } from '../../../../context/AppContext';
import { buildEventBooths } from '../../../../lib/booths';
import { startVisibleInterval } from '../../../../lib/pageVisibility';
import { isFallbackActive, isRemoteApiConfigured } from '../../../../services/api/http';
import type { FloorTrafficBooth } from '../../eventContracts';
import { computeFloorTraffic, radarRows, type RadarRow } from '../../floorTraffic';
import { organizerApi } from '../../organizerApi';

/** The console has no live stream, so the radar asks again while it is open. */
const REFRESH_MS = 30_000;

/**
 * Every registered booth of the event with its confirmed sales, coldest first.
 * Starts from the rows on this device; the server's answer replaces them.
 */
export function useFloorTraffic(eventId: string): { rows: RadarRow[]; stale: boolean } {
  const { dataset, refreshEventScope } = useApp();
  const [answer, setAnswer] = useState<{ eventId: string; booths: FloorTrafficBooth[] } | null>(null);
  const [stale, setStale] = useState(false);
  const latest = useRef(0);

  const load = useCallback(async () => {
    const request = (latest.current += 1);
    try {
      const res = await organizerApi.getFloorTraffic(eventId);
      if (request !== latest.current) return;
      // An unreachable server is answered from Demo Mode's own events: not these booths.
      const offline = isRemoteApiConfigured && isFallbackActive();
      setStale(offline);
      if (!offline) setAnswer({ eventId, booths: res.booths });
    } catch {
      if (request === latest.current) setStale(true);
    }
  }, [eventId]);

  // Again after a change on this device (a bounty, a sale, a new booth).
  useEffect(() => {
    void load();
    return () => {
      latest.current += 1;
    };
  }, [load, dataset.tenant_events]);
  useEffect(() => startVisibleInterval(() => void load(), REFRESH_MS), [load]);

  const usersById = useMemo(() => new Map(dataset.users.map((u) => [u.id, u])), [dataset.users]);
  const booths = useMemo(() => buildEventBooths(dataset, eventId), [dataset, eventId]);
  const traffic = useMemo(
    () => (answer?.eventId === eventId ? answer.booths : computeFloorTraffic(dataset, eventId, usersById)),
    [answer, dataset, eventId, usersById]
  );
  const rows = useMemo(() => radarRows(traffic, booths), [traffic, booths]);

  // A booth registered since this page loaded: fetch its row once, for the bounty switches.
  const missing = rows.filter((r) => !r.booth).map((r) => r.tenant_event_id).join();
  useEffect(() => {
    if (missing) void refreshEventScope(eventId).catch(() => undefined);
  }, [missing, eventId, refreshEventScope]);

  return { rows, stale };
}
