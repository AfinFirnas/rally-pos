import { useEffect, useRef, useState } from 'react';
import { ApiHttpError, apiClient } from '../services/apiClient';
import { reconnectDelayMs, type LiveEvent } from './liveEvents';

export type LiveStreamStatus = 'off' | 'connecting' | 'live' | 'reconnecting';

interface Options {
  /** Called for every live notice. */
  onEvent: (event: LiveEvent) => void;
  /** Called after a dropped stream reconnects (notices may have been missed). */
  onResync?: () => void;
}

/**
 * Subscribes to GET /api/events/{eventId}/stream while `enabled` (an active
 * Event Hub with a real backend session; never in Demo Mode). Reconnects with
 * capped exponential backoff, immediately when the browser comes back online,
 * and stops for good on 401/403/404.
 */
export function useEventLiveStream(
  eventId: string | null | undefined,
  enabled: boolean,
  { onEvent, onResync }: Options
): LiveStreamStatus {
  const [status, setStatus] = useState<LiveStreamStatus>('off');
  const handlers = useRef({ onEvent, onResync });
  handlers.current = { onEvent, onResync };

  useEffect(() => {
    if (!eventId || !enabled) {
      setStatus('off');
      return undefined;
    }
    const controller = new AbortController();
    let attempt = 0;
    let hasConnected = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let running = false;

    const scheduleReconnect = () => {
      if (controller.signal.aborted) return;
      setStatus('reconnecting');
      timer = setTimeout(connect, reconnectDelayMs(attempt));
      attempt += 1;
    };

    async function connect(): Promise<void> {
      timer = null;
      if (running || controller.signal.aborted) return;
      running = true;
      setStatus(hasConnected ? 'reconnecting' : 'connecting');
      try {
        const streamed = await apiClient.streamEventUpdates(eventId!, (e) => handlers.current.onEvent(e), {
          signal: controller.signal,
          onOpen: () => {
            attempt = 0;
            setStatus('live');
            if (hasConnected) handlers.current.onResync?.();
            hasConnected = true;
          },
        });
        running = false;
        if (!streamed) {
          setStatus('off'); // Demo Mode / signed out: nothing to stream
          return;
        }
      } catch (err) {
        running = false;
        if (controller.signal.aborted) return;
        if (err instanceof ApiHttpError && [401, 403, 404].includes(err.status)) {
          setStatus('off');
          return;
        }
      }
      scheduleReconnect(); // server closed the stream or the network dropped
    }

    const onOnline = () => {
      if (timer !== null) {
        clearTimeout(timer);
        attempt = 0;
        void connect();
      }
    };

    void connect();
    window.addEventListener('online', onOnline);
    return () => {
      controller.abort();
      if (timer !== null) clearTimeout(timer);
      window.removeEventListener('online', onOnline);
    };
  }, [eventId, enabled]);

  return status;
}
