// When does an event open? For the countdown on the spotlight card.
//
// events.start_date is a calendar date and event_time is free text such as
// "10:00 – 18:00 WIB", so the opening hour is read from the first time in it.

import { parseIsoDate } from './eventSchedule';
import { publicEventPhase, type PublicEvent } from '../landing/publicEvents';

const FIRST_TIME = /(\d{1,2})[:.](\d{2})(?:\s*([ap])\.?m\b)?/i;

/** Minutes after midnight of the first time in the text; 0 when there is none. */
function openingMinutes(eventTime: string | null | undefined): number {
  const match = FIRST_TIME.exec(eventTime ?? '');
  if (!match) return 0;
  const [hours, minutes] = [Number(match[1]), Number(match[2])];
  const half = match[3]?.toLowerCase();
  if (hours > 23 || minutes > 59 || (half && (hours < 1 || hours > 12))) return 0;
  const hour24 = half ? (hours % 12) + (half === 'p' ? 12 : 0) : hours;
  return hour24 * 60 + minutes;
}

/** The moment the event opens, on this device's clock; null without a start date. */
export function eventStartMs(event: Pick<PublicEvent, 'date' | 'time'>): number | null {
  const date = parseIsoDate(event.date);
  if (!date) return null;
  return new Date(date.y, date.m - 1, date.d, 0, openingMinutes(event.time)).getTime();
}

export type SpotlightStatus = 'countdown' | 'live' | 'open';

/** Counting down to the opening, live, or past its dates but not archived yet. */
export function spotlightStatus(
  event: Pick<PublicEvent, 'date' | 'end_date' | 'time'>,
  nowMs: number = Date.now()
): SpotlightStatus {
  const startMs = eventStartMs(event);
  if (startMs !== null && startMs > nowMs) return 'countdown';
  return publicEventPhase(event, new Date(nowMs)) === 'open' ? 'open' : 'live';
}

export interface CountdownParts {
  days: number;
  hours: number;
  minutes: number;
  seconds: number;
}

export function countdownParts(targetMs: number, nowMs: number): CountdownParts {
  const total = Math.max(0, Math.ceil((targetMs - nowMs) / 1000));
  return {
    days: Math.floor(total / 86_400),
    hours: Math.floor(total / 3_600) % 24,
    minutes: Math.floor(total / 60) % 60,
    seconds: total % 60,
  };
}
