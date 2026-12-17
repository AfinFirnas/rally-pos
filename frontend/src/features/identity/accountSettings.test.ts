import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ANONYMOUS_HANDLE,
  leaderboardHandle,
  normalizeDisplayName,
  userHasPassword,
  validatePasswordChange,
} from './accountSettings';
import { EVENT_IDS, USER_IDS } from '../../db/seed';
import {
  ApiHttpError,
  DEMO_PASSWORD_CHANGE_MESSAGE,
  apiClient,
  loadClientDataset,
} from '../../services/apiClient';

test('display name: trimmed, whitespace collapsed, 2-32 chars, "Anonymous" reserved', () => {
  assert.equal(normalizeDisplayName('  Night   Owl '), 'Night Owl');
  assert.equal(normalizeDisplayName('ab'), 'ab');
  assert.equal(normalizeDisplayName('x'.repeat(32)), 'x'.repeat(32));
  assert.throws(() => normalizeDisplayName('a'), /2-32 characters/);
  assert.throws(() => normalizeDisplayName('x'.repeat(33)), /2-32 characters/);
  assert.throws(() => normalizeDisplayName('   '), /2-32 characters/);
  assert.throws(() => normalizeDisplayName(' anonymous '), /reserved/);
  assert.throws(() => normalizeDisplayName('Bad\u0000Name'), /control characters/);
});

test('leaderboard handle respects the privacy flag (missing flag = visible)', () => {
  assert.equal(leaderboardHandle({ username: 'Kitsune' }), 'Kitsune');
  assert.equal(leaderboardHandle({ username: 'Kitsune', anonymous_leaderboard: false }), 'Kitsune');
  assert.equal(
    leaderboardHandle({ username: 'Kitsune', anonymous_leaderboard: true }),
    ANONYMOUS_HANDLE
  );
  assert.equal(leaderboardHandle(undefined), 'Visitor');
});

test('has_password: only an explicit false hides Change Password', () => {
  assert.equal(userHasPassword({}), true);
  assert.equal(userHasPassword({ has_password: true }), true);
  assert.equal(userHasPassword({ has_password: false }), false);
});

test('password change form validation', () => {
  assert.equal(validatePasswordChange('old-pass', 'new-pass-1', 'new-pass-1'), null);
  assert.match(validatePasswordChange('', 'new-pass-1', 'new-pass-1') ?? '', /current password/);
  assert.match(validatePasswordChange('old-pass', 'short', 'short') ?? '', /at least 8/);
  assert.match(validatePasswordChange('same-pass-1', 'same-pass-1', 'same-pass-1') ?? '', /different/);
  assert.match(validatePasswordChange('old-pass', 'new-pass-1', 'new-pass-2') ?? '', /do not match/);
  assert.match(validatePasswordChange('old-pass', ' '.repeat(9), ' '.repeat(9)) ?? '', /only spaces/);
});

test('Demo Mode: rename + anonymous toggle persist locally and mask the leaderboard', async () => {
  apiClient.resetLocalState();
  const { user } = await apiClient.loginDemo('active_buyer');
  assert.equal(user.id, USER_IDS.BUYER_01);

  const before = await apiClient.getEventLeaderboard(EVENT_IDS.ACTIVE_COMIFURO);
  const mine = before.entries.find((e) => e.user_id === user.id);
  assert.ok(mine, 'seeded buyer is on the active leaderboard');
  assert.equal(mine.username, user.username);

  const renamed = await apiClient.updateProfile({ username: '  Rally  Runner ' }, user.id);
  assert.equal(renamed.user.username, 'Rally Runner');
  // Persisted in the Demo Mode store (what AppContext rehydrates from).
  assert.equal(
    loadClientDataset().users.find((u) => u.id === user.id)?.username,
    'Rally Runner'
  );

  const hidden = await apiClient.updateProfile({ anonymous_leaderboard: true }, user.id);
  assert.equal(hidden.user.anonymous_leaderboard, true);
  assert.equal(hidden.user.username, 'Rally Runner');
  const masked = await apiClient.getEventLeaderboard(EVENT_IDS.ACTIVE_COMIFURO);
  const maskedMine = masked.entries.find((e) => e.user_id === user.id);
  assert.equal(maskedMine?.username, ANONYMOUS_HANDLE);
  // Ranking is unchanged by anonymity.
  assert.equal(maskedMine?.rank_position, mine.rank_position);

  await apiClient.updateProfile({ anonymous_leaderboard: false }, user.id);
  const visible = await apiClient.getEventLeaderboard(EVENT_IDS.ACTIVE_COMIFURO);
  assert.equal(visible.entries.find((e) => e.user_id === user.id)?.username, 'Rally Runner');
  apiClient.resetLocalState();
});

test('Demo Mode: taken names are rejected case-insensitively', async () => {
  apiClient.resetLocalState();
  const merchant = await apiClient.loginDemo('merchant');
  const takenName = merchant.user.username;
  const { user } = await apiClient.loginDemo('active_buyer');
  await assert.rejects(
    apiClient.updateProfile({ username: takenName.toUpperCase() }, user.id),
    (err: unknown) => err instanceof ApiHttpError && err.status === 409
  );
  apiClient.resetLocalState();
});

test('Demo Mode: change password is refused with a clear message', async () => {
  apiClient.resetLocalState();
  await apiClient.loginDemo('active_buyer');
  await assert.rejects(
    apiClient.changePassword({ current_password: 'x', new_password: 'new-pass-123' }),
    (err: unknown) => err instanceof Error && err.message === DEMO_PASSWORD_CHANGE_MESSAGE
  );
  apiClient.resetLocalState();
});
