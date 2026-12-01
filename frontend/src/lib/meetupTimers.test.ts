import test from 'node:test';
import assert from 'node:assert/strict';
import {
  canCloseMeetup,
  clampMeetupDuration,
  computeMeetupExpiresAt,
  countActiveMeetups,
  formatMeetupCountdown,
  getMeetupStatus,
  isCountdownUrgent,
  meetupMsLeft,
  partitionMeetups,
} from './meetupTimers';
import type { EventChatMessage } from '../types/types';

const NOW = Date.parse('2026-12-01T12:00:00.000Z');
const iso = (offsetMs: number) => new Date(NOW + offsetMs).toISOString();

function msg(overrides: Partial<EventChatMessage> = {}): EventChatMessage {
  return {
    id: 'm1',
    event_id: 'e1',
    sender_user_id: 'u1',
    sender_username: 'RallyRunner',
    sender_role: 'buyer',
    message_type: 'looking_for',
    announcement_text: null,
    target_character: 'Luffy',
    target_location: 'Main Stage',
    target_activity: 'Hangout',
    interested_user_ids: [],
    is_pinned: false,
    created_at: iso(-60_000),
    ...overrides,
  };
}

test('countdown: mm:ss under an hour, "1h 12m" from 60 minutes, seconds round up', () => {
  assert.equal(formatMeetupCountdown(30 * 60_000), '30:00 left');
  assert.equal(formatMeetupCountdown(30 * 60_000 - 1), '30:00 left');
  assert.equal(formatMeetupCountdown(4 * 60_000 + 59_000), '04:59 left');
  assert.equal(formatMeetupCountdown(1), '00:01 left');
  assert.equal(formatMeetupCountdown(0), '00:00 left');
  assert.equal(formatMeetupCountdown(59 * 60_000 + 59_000), '59:59 left');
  assert.equal(formatMeetupCountdown(60 * 60_000), '1h 0m left');
  assert.equal(formatMeetupCountdown(72 * 60_000), '1h 12m left');
  assert.equal(formatMeetupCountdown(180 * 60_000), '3h 0m left');
});

test('countdown turns urgent (gold) only under 2 minutes', () => {
  assert.equal(isCountdownUrgent(2 * 60_000), false);
  assert.equal(isCountdownUrgent(2 * 60_000 - 1), true);
  assert.equal(isCountdownUrgent(1_000), true);
  assert.equal(isCountdownUrgent(0), false);
});

test('duration input clamps to 5-180 whole minutes', () => {
  assert.equal(clampMeetupDuration(30), 30);
  assert.equal(clampMeetupDuration('45'), 45);
  assert.equal(clampMeetupDuration(' 12.6 '), 13);
  assert.equal(clampMeetupDuration(1), 5);
  assert.equal(clampMeetupDuration(999), 180);
  assert.equal(clampMeetupDuration(''), null);
  assert.equal(clampMeetupDuration('abc'), null);
  assert.equal(computeMeetupExpiresAt(NOW, 15), iso(15 * 60_000));
});

test('status: untimed is active, expiry boundary is ended, closed wins', () => {
  assert.equal(getMeetupStatus(msg(), NOW), 'active');
  assert.equal(getMeetupStatus(msg({ expires_at: null, closed_at: null }), NOW), 'active');
  assert.equal(getMeetupStatus(msg({ expires_at: iso(1) }), NOW), 'active');
  assert.equal(getMeetupStatus(msg({ expires_at: iso(0) }), NOW), 'expired');
  assert.equal(getMeetupStatus(msg({ expires_at: iso(-5), closed_at: iso(-1) }), NOW), 'closed');
  assert.equal(meetupMsLeft(msg({ expires_at: iso(90_000) }), NOW), 90_000);
  assert.equal(meetupMsLeft(msg(), NOW), null);
  assert.equal(meetupMsLeft(msg({ expires_at: iso(90_000), closed_at: iso(0) }), NOW), null);
});

test('partition and badge count only cover looking_for posts of the event', () => {
  const messages = [
    msg({ id: 'a', message_type: 'admin_announcement', target_character: null }),
    msg({ id: 'live', expires_at: iso(60_000) }),
    msg({ id: 'untimed' }),
    msg({ id: 'expired', expires_at: iso(-1) }),
    msg({ id: 'closed', closed_at: iso(-1) }),
    msg({ id: 'other-event', event_id: 'e2' }),
  ];
  const { active, ended } = partitionMeetups(
    messages.filter((m) => m.event_id === 'e1'),
    NOW
  );
  assert.deepEqual(active.map((m) => m.id), ['live', 'untimed']);
  assert.deepEqual(ended.map((m) => m.id), ['expired', 'closed']);
  assert.equal(countActiveMeetups(messages, 'e1', NOW), 2);
  // One minute later the live post has expired.
  assert.equal(countActiveMeetups(messages, 'e1', NOW + 60_000), 1);
});

test('only the poster or an organizer can close; announcements never', () => {
  assert.equal(canCloseMeetup(msg(), 'u1', false), true);
  assert.equal(canCloseMeetup(msg(), 'u2', false), false);
  assert.equal(canCloseMeetup(msg(), 'u2', true), true);
  assert.equal(canCloseMeetup(msg(), null, true), false);
  assert.equal(canCloseMeetup(msg({ message_type: 'admin_announcement' }), 'u1', true), false);
});
