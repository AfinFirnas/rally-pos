import test from 'node:test';
import assert from 'node:assert/strict';
import {
  POS_PREFERENCE_DEFAULTS,
  parsePreference,
  readPreference,
  serializePreference,
  writePreference,
} from './posPreferences';

test('preferences: stored strings round-trip and junk falls back to defaults', () => {
  assert.equal(parsePreference('soundMuted', serializePreference('soundMuted', true)), true);
  assert.equal(parsePreference('soundMuted', serializePreference('soundMuted', false)), false);
  assert.equal(parsePreference('soundMuted', 'yes'), POS_PREFERENCE_DEFAULTS.soundMuted);
  assert.equal(parsePreference('defaultPaymentMethod', 'cash'), 'cash');
  assert.equal(parsePreference('defaultPaymentMethod', 'card'), 'qris');
  assert.equal(parsePreference('catalogDensity', 'compact'), 'compact');
  assert.equal(parsePreference('catalogDensity', null), 'comfortable');
});

test('preferences: without window storage, writes still apply in memory', () => {
  assert.equal(readPreference('defaultPaymentMethod'), 'qris');
  writePreference('defaultPaymentMethod', 'cash');
  assert.equal(readPreference('defaultPaymentMethod'), 'cash');
  writePreference('defaultPaymentMethod', 'qris');
});
