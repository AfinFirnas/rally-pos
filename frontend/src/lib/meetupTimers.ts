// ============================================================================
// LIVE MEETUP TIMERS (Phase 6)
//
// Client mirror of backend app/meetup_timers.py. A meetup is ACTIVE while:
//   closed_at IS NULL AND (expires_at IS NULL OR expires_at > now)
// Official announcements and pre-migration-004 posts carry no timer and stay active.
// ============================================================================

import type { EventChatMessage } from '../types/types';

export const MEETUP_DURATION_MIN_MINUTES = 5;
export const MEETUP_DURATION_MAX_MINUTES = 180;
export const MEETUP_DURATION_DEFAULT_MINUTES = 30;
export const MEETUP_DURATION_PRESETS = [5, 15, 30, 60] as const;
/** Countdown badge turns gold below this threshold. */
export const MEETUP_URGENT_THRESHOLD_MS = 2 * 60 * 1000;

export type MeetupStatus = 'active' | 'expired' | 'closed';

type TimerFields = Pick<EventChatMessage, 'expires_at' | 'closed_at'>;

const MS_PER_SECOND = 1000;
const MS_PER_MINUTE = 60_000;
const SECONDS_PER_MINUTE = 60;
const SECONDS_PER_HOUR = 3600;

function parseTime(value: string | null | undefined): number | null {
  if (!value) return null;
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? null : ms;
}

/** Whole minutes clamped to 5-180, or null when the input is not a finite number. */
export function clampMeetupDuration(raw: number | string): number | null {
  const n = typeof raw === 'number' ? raw : Number.parseFloat(String(raw).trim());
  if (!Number.isFinite(n)) return null;
  return Math.min(
    MEETUP_DURATION_MAX_MINUTES,
    Math.max(MEETUP_DURATION_MIN_MINUTES, Math.round(n))
  );
}

export function computeMeetupExpiresAt(nowMs: number, durationMinutes: number): string {
  return new Date(nowMs + durationMinutes * MS_PER_MINUTE).toISOString();
}

/** 'closed' wins over 'expired' so closed cards read Closed, not Ended. */
export function getMeetupStatus(msg: TimerFields, nowMs: number): MeetupStatus {
  if (parseTime(msg.closed_at) !== null) return 'closed';
  const expires = parseTime(msg.expires_at);
  if (expires !== null && expires <= nowMs) return 'expired';
  return 'active';
}

export function isMeetupActive(msg: TimerFields, nowMs: number): boolean {
  return getMeetupStatus(msg, nowMs) === 'active';
}

/** Milliseconds remaining on an active timed meetup, else null (untimed or ended). */
export function meetupMsLeft(msg: TimerFields, nowMs: number): number | null {
  if (parseTime(msg.closed_at) !== null) return null;
  const expires = parseTime(msg.expires_at);
  if (expires === null || expires <= nowMs) return null;
  return expires - nowMs;
}

/**
 * Formats remaining time as "mm:ss left" under 1 hour, or "Xh Ym left" from 60m up.
 * Seconds round up so a fresh 30m post reads "30:00 left" and the last second "00:01 left".
 */
export function formatMeetupCountdown(msLeft: number): string {
  const totalSeconds = Math.max(0, Math.ceil(msLeft / MS_PER_SECOND));
  if (totalSeconds >= SECONDS_PER_HOUR) {
    const hours = Math.floor(totalSeconds / SECONDS_PER_HOUR);
    const minutes = Math.floor((totalSeconds % SECONDS_PER_HOUR) / SECONDS_PER_MINUTE);
    return `${hours}h ${minutes}m left`;
  }
  const minutes = Math.floor(totalSeconds / SECONDS_PER_MINUTE);
  const seconds = totalSeconds % SECONDS_PER_MINUTE;
  return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')} left`;
}

export function isCountdownUrgent(msLeft: number): boolean {
  return msLeft > 0 && msLeft < MEETUP_URGENT_THRESHOLD_MS;
}

/** Splits an event's looking_for posts into active and ended (closed or expired). */
export function partitionMeetups<T extends EventChatMessage>(
  messages: T[],
  nowMs: number
): { active: T[]; ended: T[] } {
  const active: T[] = [];
  const ended: T[] = [];
  for (const msg of messages) {
    if (msg.message_type !== 'looking_for') continue;
    (isMeetupActive(msg, nowMs) ? active : ended).push(msg);
  }
  return { active, ended };
}

/** Counts active looking_for posts for a given event. */
export function countActiveMeetups(
  messages: EventChatMessage[],
  eventId: string,
  nowMs: number
): number {
  return messages.filter(
    (m) => m.event_id === eventId && m.message_type === 'looking_for' && isMeetupActive(m, nowMs)
  ).length;
}

/** Only the original poster or an organizer may close a meetup; announcements never close. */
export function canCloseMeetup(
  msg: Pick<EventChatMessage, 'message_type' | 'sender_user_id'>,
  userId: string | null | undefined,
  userIsOrganizer: boolean
): boolean {
  if (msg.message_type !== 'looking_for' || !userId) return false;
  return userIsOrganizer || msg.sender_user_id === userId;
}