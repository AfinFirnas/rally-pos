import test from 'node:test';
import assert from 'node:assert/strict';
import { BRAND_IDS, EVENT_IDS, USER_IDS } from '../db/seed';
import { apiClient } from '../services/apiClient';
import { leaderboardAvatar } from '../features/identity/accountSettings';
import {
  SERVER_MAX_IMAGE_URL_LENGTH,
  centerSquareCrop,
  dataUrlByteLength,
  isAcceptableSquareImageUrl,
} from './squareImage';
import {
  FEATURE_UNAVAILABLE_MESSAGE,
  isServerSetupMessage,
  toUserFacingMessage,
} from './userFacingError';
import type { User } from '../types/types';

const WEBP = 'data:image/webp;base64,UklGRhoAAABXRUJQVlA4TA0AAAAvAAAAEAcQERGIiP4HAA==';
const PNG =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

async function demoUser(id: string): Promise<User> {
  const { users } = await apiClient.getEvents();
  const user = users.find((u) => u.id === id);
  assert.ok(user, `seed user ${id}`);
  return user;
}

// ---------------------------------------------------------------------------
// Square image helper (pure parts)
// ---------------------------------------------------------------------------

test('center square crop takes the middle of landscape and portrait images', () => {
  assert.deepEqual(centerSquareCrop(400, 300), { sx: 50, sy: 0, side: 300 });
  assert.deepEqual(centerSquareCrop(300, 401), { sx: 0, sy: 50, side: 300 });
  assert.deepEqual(centerSquareCrop(256, 256), { sx: 0, sy: 0, side: 256 });
});

test('data URL byte length accounts for base64 padding', () => {
  assert.equal(dataUrlByteLength('data:image/webp;base64,QUJD'), 3); // "ABC"
  assert.equal(dataUrlByteLength('data:image/webp;base64,QUI='), 2);
  assert.equal(dataUrlByteLength('data:image/webp;base64,QQ=='), 1);
  assert.equal(dataUrlByteLength('https://example.com/a.png'), 0);
});

test('accepted images mirror the API rule (no SVG, no protocol-relative, size cap)', () => {
  assert.equal(isAcceptableSquareImageUrl(WEBP), true);
  assert.equal(isAcceptableSquareImageUrl(PNG), true);
  assert.equal(isAcceptableSquareImageUrl('https://cdn.example.com/a.webp'), false);
  assert.equal(isAcceptableSquareImageUrl('/\\evil.example.com/a.webp'), false);
  assert.equal(isAcceptableSquareImageUrl('/uploads/a.png'), true);
  assert.equal(isAcceptableSquareImageUrl('data:image/svg+xml;base64,PHN2Zz4='), false);
  assert.equal(isAcceptableSquareImageUrl('//evil.example.com/a.png'), false);
  assert.equal(isAcceptableSquareImageUrl('javascript:alert(1)'), false);
  assert.equal(
    isAcceptableSquareImageUrl('data:image/webp;base64,' + 'A'.repeat(SERVER_MAX_IMAGE_URL_LENGTH)),
    false
  );
});

// ---------------------------------------------------------------------------
// Demo Mode: avatar + catalog item images
// ---------------------------------------------------------------------------

test('Demo Mode avatar: set, show on leaderboard, hide when anonymous, remove', async () => {
  const { user } = await apiClient.updateProfile({ avatar_url: WEBP }, USER_IDS.BUYER_01);
  assert.equal(user.avatar_url, WEBP);
  assert.equal((await demoUser(USER_IDS.BUYER_01)).avatar_url, WEBP);

  const board = await apiClient.getEventLeaderboard(EVENT_IDS.ACTIVE_COMIFURO);
  assert.equal(board.entries.find((e) => e.user_id === USER_IDS.BUYER_01)?.avatar_url, WEBP);

  await apiClient.updateProfile({ anonymous_leaderboard: true }, USER_IDS.BUYER_01);
  const hidden = await apiClient.getEventLeaderboard(EVENT_IDS.ACTIVE_COMIFURO);
  assert.equal(hidden.entries.find((e) => e.user_id === USER_IDS.BUYER_01)?.avatar_url, null);
  assert.equal(leaderboardAvatar({ avatar_url: WEBP, anonymous_leaderboard: true }), null);
  await apiClient.updateProfile({ anonymous_leaderboard: false }, USER_IDS.BUYER_01);

  const { user: cleared } = await apiClient.updateProfile({ avatar_url: null }, USER_IDS.BUYER_01);
  assert.equal(cleared.avatar_url, null);
});

test('Demo Mode avatar rejects unsafe images', async () => {
  await assert.rejects(
    apiClient.updateProfile({ avatar_url: 'javascript:alert(1)' }, USER_IDS.BUYER_01),
    /PNG, JPEG or WebP/
  );
});

test('Demo Mode catalog item image: add, replace, keep on price edit, remove', async () => {
  const { item } = await apiClient.createBoothItem(BRAND_IDS.KITSUNE, {
    item_name: 'Photo Card',
    price_idr: 12_000,
    image_url: PNG,
  });
  assert.equal(item.image_url, PNG);

  const replaced = await apiClient.updateBoothItem(BRAND_IDS.KITSUNE, item.id, { image_url: WEBP });
  assert.equal(replaced.item.image_url, WEBP);
  const kept = await apiClient.updateBoothItem(BRAND_IDS.KITSUNE, item.id, { price_idr: 13_000 });
  assert.equal(kept.item.image_url, WEBP);
  assert.equal(kept.item.price_idr, 13_000);
  const removed = await apiClient.updateBoothItem(BRAND_IDS.KITSUNE, item.id, { image_url: null });
  assert.equal(removed.item.image_url, null);

  const plain = await apiClient.createBoothItem(BRAND_IDS.KITSUNE, {
    item_name: 'Plain Sticker',
    price_idr: 5_000,
  });
  assert.equal(plain.item.image_url ?? null, null);
});

// ---------------------------------------------------------------------------
// Demo Mode: live meetups
// ---------------------------------------------------------------------------

const meetupBody = {
  message_type: 'looking_for' as const,
  target_character: 'Gojo Satoru',
  target_location: 'Main Stage',
  target_activity: 'Photoshoot',
};

test('Demo Mode meetup gets expires_at from duration (default 30), announcements none', async () => {
  const buyer = await demoUser(USER_IDS.BUYER_01);
  const before = Date.now();
  const { message } = await apiClient.createMeetupMessage(
    EVENT_IDS.ACTIVE_COMIFURO,
    { ...meetupBody, duration_minutes: 15 },
    buyer
  );
  const span = Date.parse(message.expires_at ?? '') - Date.parse(message.created_at);
  assert.equal(span, 15 * 60_000);
  assert.ok(Date.parse(message.created_at) >= before);

  const { message: defaulted } = await apiClient.createMeetupMessage(
    EVENT_IDS.ACTIVE_COMIFURO,
    meetupBody,
    buyer
  );
  assert.equal(
    Date.parse(defaulted.expires_at ?? '') - Date.parse(defaulted.created_at),
    30 * 60_000
  );

  const admin = await demoUser(USER_IDS.ADMIN);
  const { message: ann } = await apiClient.createMeetupMessage(
    EVENT_IDS.ACTIVE_COMIFURO,
    { message_type: 'admin_announcement', announcement_text: 'Doors open', is_pinned: true, duration_minutes: 5 },
    admin
  );
  assert.equal(ann.expires_at, null);
});

test('Demo Mode close: poster and organizer may, others 403, announcements protected', async () => {
  const buyer = await demoUser(USER_IDS.BUYER_01);
  const other = await demoUser(USER_IDS.BUYER_02);
  const admin = await demoUser(USER_IDS.ADMIN);
  const { message } = await apiClient.createMeetupMessage(
    EVENT_IDS.ACTIVE_COMIFURO,
    { ...meetupBody, duration_minutes: 60 },
    buyer
  );

  await assert.rejects(
    apiClient.closeMeetup(EVENT_IDS.ACTIVE_COMIFURO, message.id, other),
    (err: Error & { status?: number }) => err.status === 403
  );

  // Phase 14: closing deletes the meetup outright.
  const closed = await apiClient.closeMeetup(EVENT_IDS.ACTIVE_COMIFURO, message.id, buyer);
  assert.equal(closed.deleted, true);
  // It is gone, so interest is refused.
  await assert.rejects(
    apiClient.toggleMeetupInterest(message.id, USER_IDS.BUYER_02),
    (err: Error & { status?: number }) => err.status === 404
  );

  const { message: second } = await apiClient.createMeetupMessage(
    EVENT_IDS.ACTIVE_COMIFURO,
    meetupBody,
    other
  );
  const byOrganizer = await apiClient.closeMeetup(EVENT_IDS.ACTIVE_COMIFURO, second.id, admin);
  assert.equal(byOrganizer.deleted, true);

  const { message: ann } = await apiClient.createMeetupMessage(
    EVENT_IDS.ACTIVE_COMIFURO,
    { message_type: 'admin_announcement', announcement_text: 'Lost & found at Info Desk' },
    admin
  );
  await assert.rejects(
    apiClient.closeMeetup(EVENT_IDS.ACTIVE_COMIFURO, ann.id, admin),
    (err: Error & { status?: number }) => err.status === 403
  );
});

// ---------------------------------------------------------------------------
// Server-setup errors never reach attendees verbatim
// ---------------------------------------------------------------------------

test('migration file names in API errors become a generic notice', () => {
  const raw =
    'Profile photos and item images are not available yet: apply sql/migrations/004_phase6_media_and_meetups.sql.';
  assert.equal(isServerSetupMessage(raw), true);
  assert.equal(toUserFacingMessage(raw), FEATURE_UNAVAILABLE_MESSAGE);
  assert.doesNotMatch(toUserFacingMessage(raw), /\.sql|migration/i);
  assert.equal(isServerSetupMessage('Leaderboard privacy: run 003_phase5_account_privacy.sql'), true);
  // Ordinary messages pass through untouched.
  assert.equal(toUserFacingMessage('This meetup has ended.'), 'This meetup has ended.');
  assert.equal(isServerSetupMessage('Only the poster or an organizer can close this meetup.'), false);
});
