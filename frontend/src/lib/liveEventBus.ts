/**
 * In-app fan-out for live notices.
 *
 * The Event Hub owns the one SSE connection and re-publishes every notice here
 * so other components (e.g. the POS Claim Receipt modal) can react without a
 * second stream. In Demo Mode there is no server: apiClient publishes the
 * notice itself, and a BroadcastChannel relays it to the other tabs of this
 * browser, so claiming a receipt in a second tab still fires "Claimed by @..."
 * on the POS tab.
 */
import type { LiveEvent } from './liveEvents';

type Listener = (event: LiveEvent) => void;

const CHANNEL_NAME = 'rallypos-live-v1';
const listeners = new Set<Listener>();
let channel: BroadcastChannel | null | undefined;

function deliver(event: LiveEvent): void {
  for (const listener of [...listeners]) {
    try {
      listener(event);
    } catch (err) {
      console.error('[RallyPOS live bus] listener failed', err);
    }
  }
}

function getChannel(): BroadcastChannel | null {
  if (channel !== undefined) return channel;
  if (typeof BroadcastChannel === 'undefined') {
    channel = null;
    return channel;
  }
  try {
    channel = new BroadcastChannel(CHANNEL_NAME);
    channel.onmessage = (msg: MessageEvent<LiveEvent>) => {
      const data = msg.data;
      if (data && typeof data === 'object' && typeof data.type === 'string') deliver(data);
    };
    // Node (tests, SSR) keeps the process alive while a channel is open;
    // browsers have no unref() and are unaffected.
    (channel as unknown as { unref?: () => void }).unref?.();
  } catch {
    channel = null;
  }
  return channel;
}

/**
 * Deliver a notice to this tab's subscribers; `crossTab` also relays it to the
 * other tabs (Demo Mode, where no server stream exists).
 */
export function publishLiveEvent(event: LiveEvent, options: { crossTab?: boolean } = {}): void {
  deliver(event);
  if (options.crossTab) {
    try {
      getChannel()?.postMessage(event);
    } catch {
      // Structured-clone / closed channel: this tab still got it.
    }
  }
}

export function subscribeLiveEvents(listener: Listener): () => void {
  getChannel(); // start listening for other tabs
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
