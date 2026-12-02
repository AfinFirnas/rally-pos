import test from 'node:test';
import assert from 'node:assert/strict';
import {
  authPathFor,
  checkInRequiredMessage,
  CHECK_IN_REQUIRED_PREFIX,
  CLAIM_TTL_SECONDS,
  claimUrl,
  formatCountdown,
  isWalkUpUnclaimed,
  safeRedirectPath,
  secondsUntil,
  stripCheckInPrefix,
} from './walkUp';

test('claim URL is origin + /claim/<token>, token URL-encoded', () => {
  assert.equal(claimUrl('abc_DEF-123', 'https://pos.example'), 'https://pos.example/claim/abc_DEF-123');
  assert.equal(claimUrl('a/b', 'http://localhost:5173'), 'http://localhost:5173/claim/a%2Fb');
});

test('countdown starts at 3:00 and never goes negative', () => {
  assert.equal(CLAIM_TTL_SECONDS, 180);
  assert.equal(formatCountdown(CLAIM_TTL_SECONDS), '3:00');
  assert.equal(formatCountdown(9), '0:09');
  assert.equal(formatCountdown(-4), '0:00');
  const now = Date.parse('2026-12-03T10:00:00Z');
  assert.equal(secondsUntil('2026-12-03T10:03:00Z', now), 180);
  assert.equal(secondsUntil('2026-12-03T09:59:00Z', now), 0);
  assert.equal(secondsUntil(null, now), 0);
  assert.equal(secondsUntil('not a date', now), 0);
});

test('walk-up detection is participant_id === null', () => {
  assert.equal(isWalkUpUnclaimed({ participant_id: null }), true);
  assert.equal(isWalkUpUnclaimed({ participant_id: 'p1' }), false);
});

test('safeRedirectPath only allows same-app absolute paths', () => {
  assert.equal(safeRedirectPath('/claim/abc'), '/claim/abc');
  assert.equal(safeRedirectPath(encodeURIComponent('/claim/abc')), '/claim/abc');
  assert.equal(safeRedirectPath('//evil.example/x'), null);
  assert.equal(safeRedirectPath('/\\evil.example'), null);
  assert.equal(safeRedirectPath('https://evil.example'), null);
  assert.equal(safeRedirectPath('javascript:alert(1)'), null);
  assert.equal(safeRedirectPath('/claim/a\nb'), null);
  assert.equal(safeRedirectPath('%E0%A4%A'), null);
  assert.equal(safeRedirectPath(null), null);
  assert.equal(safeRedirectPath(''), null);
});

test('authPathFor round-trips through safeRedirectPath', () => {
  const path = authPathFor('/claim/tok_123');
  assert.equal(path, '/auth?redirect=%2Fclaim%2Ftok_123');
  const redirect = new URLSearchParams(path.split('?')[1]).get('redirect');
  assert.equal(safeRedirectPath(redirect), '/claim/tok_123');
});

test('check-in-required message carries a machine prefix the UI strips', () => {
  const msg = checkInRequiredMessage('Comic Frontier 20');
  assert.ok(msg.startsWith(CHECK_IN_REQUIRED_PREFIX));
  assert.ok(stripCheckInPrefix(msg).startsWith('Check in to Comic Frontier 20 with your Event Ticket Code'));
  assert.equal(stripCheckInPrefix('plain'), 'plain');
});
