/**
 * Live Event Hub notices streamed from GET /api/events/{event_id}/stream
 * (Server-Sent Events). Payloads only carry ids; clients refetch the data they
 * are allowed to see through the normal endpoints.
 */

export type LiveEventType =
  | 'order.created'
  | 'order.voided'
  | 'order.claimed'
  | 'order.claim_revoked'
  | 'bounty.triggered'
  | 'bounty.updated'
  | 'meetup.created'
  | 'meetup.closed'
  | 'meetup.updated'
  /** Phase 14: a closed or expired meetup was permanently deleted. */
  | 'meetup.deleted';

export interface LiveEvent {
  id: string;
  type: LiveEventType;
  event_id: string;
  at: string;
  transaction_id?: string;
  tenant_event_id?: string;
  tenant_event_ids?: string[];
  message_id?: string;
  message_type?: string;
  /** order.claimed / order.claim_revoked (Phase 10). */
  order_id?: string;
  booth_id?: string;
  /** Public leaderboard handle of the claimer ("Anonymous" if opted out). */
  visitor_username?: string;
  claimed_at?: string;
}

const KNOWN_TYPES: ReadonlySet<string> = new Set<LiveEventType>([
  'order.created',
  'order.voided',
  'order.claimed',
  'order.claim_revoked',
  'bounty.triggered',
  'bounty.updated',
  'meetup.created',
  'meetup.closed',
  'meetup.updated',
  'meetup.deleted',
]);

export function isLiveEventType(value: string): value is LiveEventType {
  return KNOWN_TYPES.has(value);
}

/** What a live notice should refresh in the Event Hub. */
export interface LiveRefreshPlan {
  /** Booth Live Order Feed, balances, stamps, Hidden Bounty banner. */
  eventData: boolean;
  /** Meetups list + "Meetups (N)" counters. */
  meetups: boolean;
  /** Leaderboard standings. */
  leaderboard: boolean;
}

export function refreshPlanFor(type: LiveEventType): LiveRefreshPlan {
  switch (type) {
    case 'order.created':
    case 'order.voided':
    case 'order.claimed':
    case 'order.claim_revoked':
    case 'bounty.triggered':
      return { eventData: true, meetups: false, leaderboard: true };
    case 'bounty.updated':
      // Cold-booth bounties also post an announcement into the meetup feed.
      return { eventData: true, meetups: true, leaderboard: false };
    case 'meetup.created':
    case 'meetup.closed':
    case 'meetup.updated':
    case 'meetup.deleted':
      return { eventData: false, meetups: true, leaderboard: false };
  }
}

export function mergeRefreshPlans(a: LiveRefreshPlan, b: LiveRefreshPlan): LiveRefreshPlan {
  return {
    eventData: a.eventData || b.eventData,
    meetups: a.meetups || b.meetups,
    leaderboard: a.leaderboard || b.leaderboard,
  };
}

export const EMPTY_REFRESH_PLAN: LiveRefreshPlan = {
  eventData: false,
  meetups: false,
  leaderboard: false,
};

/**
 * Incremental text/event-stream parser (WHATWG SSE rules for the fields we
 * use). Feed it decoded chunks as they arrive; it returns complete events and
 * keeps any partial frame for the next chunk. Comment lines (": keep-alive")
 * and `retry:` are consumed silently.
 */
export class SseParser {
  private buffer = '';

  feed(chunk: string): Array<{ event: string; data: string; id: string | null }> {
    this.buffer += chunk.replace(/\r\n?/g, '\n');
    const out: Array<{ event: string; data: string; id: string | null }> = [];
    let boundary = this.buffer.indexOf('\n\n');
    while (boundary !== -1) {
      const frame = this.buffer.slice(0, boundary);
      this.buffer = this.buffer.slice(boundary + 2);
      let event = 'message';
      let id: string | null = null;
      const dataLines: string[] = [];
      for (const line of frame.split('\n')) {
        if (line === '' || line.startsWith(':')) continue;
        const colon = line.indexOf(':');
        const field = colon === -1 ? line : line.slice(0, colon);
        let value = colon === -1 ? '' : line.slice(colon + 1);
        if (value.startsWith(' ')) value = value.slice(1);
        if (field === 'event') event = value;
        else if (field === 'data') dataLines.push(value);
        else if (field === 'id') id = value;
      }
      if (dataLines.length > 0) {
        out.push({ event, data: dataLines.join('\n'), id });
      }
      boundary = this.buffer.indexOf('\n\n');
    }
    return out;
  }
}

/** Parse one SSE frame into a typed LiveEvent, or null for anything unexpected. */
export function toLiveEvent(frame: { event: string; data: string }): LiveEvent | null {
  if (!isLiveEventType(frame.event)) return null;
  try {
    const payload = JSON.parse(frame.data) as Partial<LiveEvent>;
    if (!payload || typeof payload !== 'object' || payload.type !== frame.event) return null;
    return payload as LiveEvent;
  } catch {
    return null;
  }
}

/** Reconnect delay: 1s, 2s, 4s ... capped at 30s, with +/-20% jitter. */
export function reconnectDelayMs(attempt: number, random: () => number = Math.random): number {
  const base = Math.min(30_000, 1_000 * 2 ** Math.max(0, attempt));
  const jitter = 0.8 + random() * 0.4;
  return Math.round(base * jitter);
}
