// ============================================================================
// Phase 16: GET /api/events/public — the anonymous landing page's event list.
//
// Only poster-level fields: never menus, stock, Void PINs or ticket codes.
// Demo Mode (no backend / unreachable) builds the same shape from the local
// dataset's active events.
// ============================================================================

import { requestWithFallback } from '../../services/api/http';
import { loadLocalDataset } from '../../services/api/localStore';
import type { DemoSeedDataset, Event } from '../../types/types';

export interface PublicEvent {
  id: string;
  name: string;
  description: string;
  /** ISO start date "YYYY-MM-DD", or null when unscheduled. */
  date: string | null;
  end_date: string | null;
  time: string | null;
  location: string | null;
  status: 'active';
  booth_count: number;
  /** e.g. "KYUUCON 2026 Ticket Supported"; null for RallyPOS codes only. */
  ticketing_label: string | null;
  /** The uploaded banner; null (or missing on older APIs) = drawn artwork. */
  banner_url?: string | null;
}

export interface PublicEventsResponse {
  events: PublicEvent[];
}

/** Public provider names (the internal mock provider is never advertised). */
const PUBLIC_PROVIDER_LABELS: Record<string, string> = {
  kyuucon_2026: 'KYUUCON 2026',
  custom_rest: 'Custom REST API',
};

export function publicTicketingLabel(
  ev: Pick<Event, 'ticketing_provider_type' | 'ticketing_enabled'>
): string | null {
  const name = ev.ticketing_provider_type ? PUBLIC_PROVIDER_LABELS[ev.ticketing_provider_type] : undefined;
  return name && ev.ticketing_enabled !== false ? `${name} Ticket Supported` : null;
}

/** Copy only the public fields (whitelist, so new private Event fields never leak). */
export function toPublicEvent(ev: Event, boothCount: number): PublicEvent {
  return {
    id: ev.id,
    name: ev.name,
    description: ev.description ?? '',
    date: ev.start_date ?? null,
    end_date: ev.end_date ?? null,
    time: ev.event_time?.trim() || null,
    location: ev.venue_location?.trim() || null,
    status: 'active',
    booth_count: boothCount,
    ticketing_label: publicTicketingLabel(ev),
    banner_url: ev.banner_url ?? null,
  };
}

/** Demo Mode fallback: active events of the local dataset, soonest first. */
export function localPublicEvents(ds: Pick<DemoSeedDataset, 'events' | 'tenant_events'>): PublicEventsResponse {
  const events = ds.events
    .filter((e) => e.status === 'active')
    .map((e) => toPublicEvent(e, ds.tenant_events.filter((te) => te.event_id === e.id).length));
  return { events: sortPublicEvents(events) };
}

export function sortPublicEvents(events: PublicEvent[]): PublicEvent[] {
  return [...events].sort((a, b) => {
    if (a.date && b.date) return a.date.localeCompare(b.date);
    if (a.date) return -1;
    if (b.date) return 1;
    return a.name.localeCompare(b.name);
  });
}

export type PublicEventPhase = 'live' | 'upcoming' | 'open';

function localIsoDate(d: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/**
 * "upcoming" before its start date, "live" from start to end date (or with
 * no schedule), and "open" once the dates have passed but the organizer has
 * not archived it yet. Compares local calendar dates.
 */
export function publicEventPhase(
  ev: Pick<PublicEvent, 'date' | 'end_date'>,
  today: Date = new Date()
): PublicEventPhase {
  if (!ev.date) return 'live';
  const todayIso = localIsoDate(today);
  if (ev.date > todayIso) return 'upcoming';
  return (ev.end_date ?? ev.date) >= todayIso ? 'live' : 'open';
}

/**
 * Grid columns for the Live Events list, so a short list never leaves empty
 * columns: 1 event is a centered card, 2 sit side by side, 3+ use three columns.
 * Full class strings (not built) so Tailwind keeps them.
 */
export function eventGridClass(count: number): string {
  if (count <= 1) return 'mx-auto w-full max-w-xl grid-cols-1';
  if (count === 2) return 'md:grid-cols-2';
  return 'sm:grid-cols-2 lg:grid-cols-3';
}

/** Below this, "1 booth" makes a new event look empty: say nothing instead. */
export const MIN_BOOTHS_SHOWN = 3;

export function showsBoothCount(count: number): boolean {
  return count >= MIN_BOOTHS_SHOWN;
}

export const publicEventsApi = {
  async listPublicEvents(): Promise<PublicEvent[]> {
    const res = await requestWithFallback<PublicEventsResponse>('/api/events/public', { method: 'GET' }, () =>
      localPublicEvents(loadLocalDataset())
    );
    return sortPublicEvents(res.events ?? []);
  },
};
