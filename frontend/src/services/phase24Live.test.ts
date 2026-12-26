// Phase 24 against a backend: what Edit Event sends and how refusals read.
import { fakeBackend } from '../testing/liveApi';
import test from 'node:test';
import assert from 'node:assert/strict';
import { DEMO_SEED_DATA } from '../db/seed';
import { eventChanges, eventDraft, hasVoidPin } from '../features/events/eventEdit';
import { organizerApi } from '../features/events/organizerApi';
import { installFakeBrowser } from '../testing/fakeBrowser';
import { setAuthToken } from './api/authStorage';

installFakeBrowser();
setAuthToken('live-token');

const EVENT = DEMO_SEED_DATA.events[0];

test('Edit Event sends one PATCH with the changed fields only', async () => {
  const answer = { ...EVENT, name: 'New Title', has_void_pin: true };
  const calls = fakeBackend(() => ({ body: { event: answer } }));
  const changes = eventChanges(EVENT, { ...eventDraft(EVENT), name: 'New Title', newVoidPin: '4826' });
  const { event } = await organizerApi.updateEventDetails(EVENT.id, changes);
  assert.equal(event.name, 'New Title');
  assert.deepEqual(
    calls.map(({ method, path, body }) => ({ method, path, body })),
    [
      {
        method: 'PATCH',
        path: `/api/organizer/events/${EVENT.id}`,
        body: { name: 'New Title', admin_void_pin: '4826' },
      },
    ]
  );
});

test("the server's word on the PIN wins, and its refusal is shown", async () => {
  assert.equal(hasVoidPin({ admin_void_pin: '', has_void_pin: true }), true);
  assert.equal(hasVoidPin({ admin_void_pin: '', has_void_pin: false }), false);

  fakeBackend(() => ({ status: 403, body: { error: 'Organizer role required.', message: 'Organizer role required.' } }));
  await assert.rejects(organizerApi.updateEventDetails(EVENT.id, { name: 'Mine now' }), {
    status: 403,
    message: 'Organizer role required.',
  });
});
