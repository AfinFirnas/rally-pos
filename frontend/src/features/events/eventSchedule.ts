// ============================================================================
// EVENT SCHEDULE & VENUE (migration 008)
//
// events.start_date / end_date are ISO dates ("YYYY-MM-DD"); end_date is only
// set for multi-day conventions. event_time and venue_location are free text.
// Mirrors backend app/schemas.py (EventScheduleFields).
// ============================================================================

import type { Event } from '../../types/types';

export const EVENT_TIME_MAX_LENGTH = 60;
export const VENUE_LOCATION_MAX_LENGTH = 160;

export interface EventScheduleInput {
  start_date?: string | null;
  end_date?: string | null;
  event_time?: string | null;
  venue_location?: string | null;
}

export interface EventSchedule {
  start_date: string | null;
  end_date: string | null;
  event_time: string | null;
  venue_location: string | null;
}

const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** "2026-11-14" -> {y, m (1-12), d}, or null when not a real calendar date. */
export function parseIsoDate(raw: string | null | undefined): { y: number; m: number; d: number } | null {
  const match = ISO_DATE.exec((raw ?? '').trim());
  if (!match) return null;
  const [y, m, d] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const probe = new Date(Date.UTC(y, m - 1, d));
  if (probe.getUTCFullYear() !== y || probe.getUTCMonth() !== m - 1 || probe.getUTCDate() !== d) {
    return null;
  }
  return { y, m, d };
}

function cleanText(raw: string | null | undefined, max: number, label: string): string | null {
  const text = (raw ?? '').split(/\s+/).filter(Boolean).join(' ');
  if (!text) return null;
  if (text.length > max) throw new Error(`${label} must be at most ${max} characters.`);
  return text;
}

/**
 * Clean + validate schedule input exactly like the backend: blank means "not
 * set", end date needs a start date on or before it, and a same-day end date
 * is stored as a single-day event (end_date null). Throws a user-facing Error.
 */
export function normalizeEventSchedule(input: EventScheduleInput): EventSchedule {
  const startRaw = (input.start_date ?? '').trim();
  const endRaw = (input.end_date ?? '').trim();
  if (startRaw && !parseIsoDate(startRaw)) throw new Error('Start date is not a valid date.');
  if (endRaw && !parseIsoDate(endRaw)) throw new Error('End date is not a valid date.');
  if (endRaw && !startRaw) throw new Error('Add a start date before the end date.');
  if (startRaw && endRaw && endRaw < startRaw) throw new Error('End date cannot be before the start date.');
  return {
    start_date: startRaw || null,
    end_date: endRaw && endRaw !== startRaw ? endRaw : null,
    event_time: cleanText(input.event_time, EVENT_TIME_MAX_LENGTH, 'Event time'),
    venue_location: cleanText(input.venue_location, VENUE_LOCATION_MAX_LENGTH, 'Location / venue'),
  };
}

/**
 * Compact date label:
 *   "16 Nov 2024"               single day
 *   "14–15 Nov 2026"            same month
 *   "30 Nov – 1 Dec 2026"       same year
 *   "31 Dec 2026 – 1 Jan 2027"  across years
 * Returns null when no valid start date is set.
 */
export function formatEventDateRange(
  start: string | null | undefined,
  end?: string | null
): string | null {
  const a = parseIsoDate(start);
  if (!a) return null;
  const b = parseIsoDate(end);
  const day = (p: { d: number }) => String(p.d);
  const month = (p: { m: number }) => MONTHS[p.m - 1];
  if (!b || (b.y === a.y && b.m === a.m && b.d === a.d)) {
    return `${day(a)} ${month(a)} ${a.y}`;
  }
  if (a.y === b.y && a.m === b.m) return `${day(a)}–${day(b)} ${month(a)} ${a.y}`;
  if (a.y === b.y) return `${day(a)} ${month(a)} – ${day(b)} ${month(b)} ${b.y}`;
  return `${day(a)} ${month(a)} ${a.y} – ${day(b)} ${month(b)} ${b.y}`;
}

export interface EventScheduleParts {
  date: string | null;
  time: string | null;
  location: string | null;
}

/** Display strings for an event's metadata row; each part is null when unset. */
export function getEventScheduleParts(
  event: Pick<Event, 'start_date' | 'end_date' | 'event_time' | 'venue_location'>
): EventScheduleParts {
  return {
    date: formatEventDateRange(event.start_date, event.end_date),
    time: event.event_time?.trim() || null,
    location: event.venue_location?.trim() || null,
  };
}

export function hasEventSchedule(parts: EventScheduleParts): boolean {
  return Boolean(parts.date || parts.time || parts.location);
}
