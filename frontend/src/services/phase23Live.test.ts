// Phase 23 against a backend: addresses and bodies of the new endpoints, and
// that an unreachable server never "resets" a password on this device.
import { fakeBackend } from '../testing/liveApi';
import test from 'node:test';
import assert from 'node:assert/strict';
import { organizerApi } from '../features/events/organizerApi';
import { ticketingApi } from '../features/events/ticketingApi';
import { identityApi } from '../features/identity/identityApi';
import { installFakeBrowser } from '../testing/fakeBrowser';
import { ApiHttpError } from './api/http';

installFakeBrowser();

test('the new endpoints get what they expect', async () => {
  const calls = fakeBackend(({ path }) => {
    if (path.includes('floor-traffic')) return { body: { event_id: 'e 1', booths: [] } };
    if (path.includes('/search')) return { body: { results: [] } };
    return { body: { ok: true, message: 'Same for everybody.', expires_in_seconds: 600, resend_available_in_seconds: 60 } };
  });
  await organizerApi.getFloorTraffic('e 1');
  await ticketingApi.searchVisitorsForPos('e1', ' cla&y ');
  const sent = await identityApi.forgotPassword(' Fan@Demo.local ');
  await identityApi.resetPassword({ email: 'Fan@Demo.local', code: '012345', newPassword: 'new-pass-456' });

  assert.equal(sent.message, 'Same for everybody.');
  assert.equal('demoCode' in sent, false);
  assert.deepEqual(
    calls.map((c) => `${c.method} ${c.path}`),
    [
      'GET /api/organizer/events/e%201/floor-traffic',
      'GET /api/events/e1/participants/search?q=cla%26y',
      'POST /api/auth/forgot-password',
      'POST /api/auth/reset-password',
    ]
  );
  assert.deepEqual(calls[2].body, { email: 'fan@demo.local' });
  assert.deepEqual(calls[3].body, { email: 'fan@demo.local', code: '012345', new_password: 'new-pass-456' });
});

test('an unreachable server is an error, not a demo reset', async () => {
  globalThis.fetch = async () => {
    throw new TypeError('Failed to fetch');
  };
  for (const attempt of [
    () => identityApi.forgotPassword('sora.aoi@demo.id'),
    () => identityApi.resetPassword({ email: 'sora.aoi@demo.id', code: '012345', newPassword: 'new-pass-456' }),
  ]) {
    await assert.rejects(attempt(), (err) => err instanceof ApiHttpError && err.status === 503);
  }
});
