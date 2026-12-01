// ============================================================================
// LIVE MEETUP TIMERS (Phase 6)
//
// Client mirror of backend app/meetup_timers.py. A meetup is ACTIVE while
//   closed_at IS NULL AND (expires_at IS NULL OR expires_at > now)
// Official announcements and posts from before migration 004 carry no timer
// and are always active.
// ============================================================================

import type { EventChatMessage } from '../types/types';

export const MEETUP_DURATION_MIN_MINUTES = 5;
export const MEETUP_DURATION_MAX_MINUTES = 180;
export const MEETUP_DURATION_DEFAULT_MINUTES = 30;
export const MEETUP_DURATION_PRESETS = [5, 15, 30, 60] as const;
/** Countdown badge turns gold below this. */
export const MEETUP_URGENT_THRESHOLD_MS = 2 * 60 * 1000;

export type MeetupStatus = 'active' | 'expired' | 'closed';

type TimerFields = Pick<EventChatMessage, 'expires_at' | 'closed_at'>;

function parseTime(value: string | null | undefined): number | null {
  if (!value) return null;
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? null : ms;
}

/** Whole minutes clamped to 5-180, or null when the input is not a number. */
export function clampMeetupDuration(raw: number | string): number | null {
  const n = typeof raw === 'number' ? raw : Number.parseFloat(String(raw).trim());
  if (!Number.isFinite(n)) return null;
  return Math.min(
    MEETUP_DURATION_MAX_MINUTES,
    Math.max(MEETUP_DURATION_MIN_MINUTES, Math.round(n))
  );
}

export function computeMeetupExpiresAt(nowMs: number, durationMinutes: number): string {
  return new Date(nowMs + durationMinutes * 60_000).toISOString();
}

/** 'closed' wins over 'expired' so a closed card reads Closed, not Ended. */
export function getMeetupStatus(msg: TimerFields, nowMs: number): MeetupStatus {
  if (parseTime(msg.closed_at) !== null) return 'closed';
  const expires = parseTime(msg.expires_at);
  if (expires !== null && expires <= nowMs) return 'expired';
  return 'active';
}

export function isMeetupActive(msg: TimerFields, nowMs: number): boolean {
  return getMeetupStatus(msg, nowMs) === 'active';
}

/** Milliseconds left on an active timed meetup, else null (no timer / ended). */
export function meetupMsLeft(msg: TimerFields, nowMs: number): number | null {
  if (parseTime(msg.closed_at) !== null) return null;
  const expires = parseTime(msg.expires_at);
  if (expires === null || expires <= nowMs) return null;
  return expires - nowMs;
}

/**
 * "mm:ss left" under an hour, "1h 12m left" from 60 minutes up. Seconds round
 * up, so a fresh 30-minute post reads "30:00 left" and the last second "00:01".
 */
export function formatMeetupCountdown(msLeft: number): string {
  const total = Math.max(0, Math.ceil(msLeft / 1000));
  if (total >= 3600) {
    const hours = Math.floor(total / 3600);
    const minutes = Math.floor((total % 3600) / 60);
    return `${hours}h ${minutes}m left`;
  }
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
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

/** Number of active looking_for posts of one event (the "Meetups (N)" badge). */
export function countActiveMeetups(
  messages: EventChatMessage[],
  eventId: string,
  nowMs: number
): number {
  return messages.filter(
    (m) => m.event_id === eventId && m.message_type === 'looking_for' && isMeetupActive(m, nowMs)
  ).length;
}

/** The poster or an organizer may close; announcements never close. */
export function canCloseMeetup(
  msg: Pick<EventChatMessage, 'message_type' | 'sender_user_id'>,
  userId: string | null | undefined,
  userIsOrganizer: boolean
): boolean {
  if (msg.message_type !== 'looking_for' || !userId) return false;
  return userIsOrganizer || msg.sender_user_id === userId;
}
