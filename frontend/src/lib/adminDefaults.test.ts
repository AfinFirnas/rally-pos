import test from 'node:test';
import assert from 'node:assert/strict';
import { BRAND_IDS, DEMO_SEED_DATA, EVENT_IDS, USER_IDS } from '../db/seed';
import type { Event } from '../types/types';
import { pickDefaultAdminEventId } from './adminDefaults';

const seedEvent = DEMO_SEED_DATA.events.find((e) => e.id === EVENT_IDS.ACTIVE_COMIFURO)!;

function emptyEvent(id: string, status: Event['status'] = 'active'): Event {
  return { ...seedEvent, id, name: `Empty ${id}`, status };
}

function dataset(events: Event[]) {
  return {
    events,
    tenant_events: DEMO_SEED_DATA.tenant_events,
    transactions: DEMO_SEED_DATA.transactions,
    tenants: DEMO_SEED_DATA.tenants,
    users: DEMO_SEED_DATA.users,
  };
}

test('admin default event: seed opens on the live Comifuro Demo', () => {
  assert.equal(pickDefaultAdminEventId(DEMO_SEED_DATA), EVENT_IDS.ACTIVE_COMIFURO);
});

test('admin default event: skips an empty live event listed first', () => {
  const ds = dataset([emptyEvent('new-empty'), ...DEMO_SEED_DATA.events]);
  assert.equal(pickDefaultAdminEventId(ds), EVENT_IDS.ACTIVE_COMIFURO);
});

test('admin default event: an archived event with activity never beats a live one', () => {
  // The archived CSF event has booths and sales; the only live event is empty.
  const archived = DEMO_SEED_DATA.events.find((e) => e.id === EVENT_IDS.ARCHIVED_CSF)!;
  const ds = dataset([archived, emptyEvent('only-live')]);
  assert.equal(pickDefaultAdminEventId(ds), 'only-live');
});

test('admin default event: organizer-owned booths (Event HQ) are not activity', () => {
  const template = DEMO_SEED_DATA.tenant_events[0];
  const ds = {
    events: [emptyEvent('hq-only'), emptyEvent('busy')],
    tenant_events: [
      // The organizer's own Event HQ test booth: excluded, as on the radar.
      { ...template, id: 'te-hq', tenant_id: BRAND_IDS.EVENT_HQ, event_id: 'hq-only' },
      { ...template, id: 'te-busy', event_id: 'busy' },
    ],
    transactions: [],
    tenants: DEMO_SEED_DATA.tenants,
    // Seed records carry no roles until hydrated; give the HQ owner its organizer role.
    users: [{ id: USER_IDS.ADMIN, roles: ['buyer', 'organizer'], event_roles: [] }],
  };
  assert.equal(pickDefaultAdminEventId(ds as never), 'busy');
});

test('admin default event: falls back to first live, then first event, then empty', () => {
  const quiet = { tenant_events: [], transactions: [], tenants: [], users: [] };
  assert.equal(
    pickDefaultAdminEventId({ ...quiet, events: [emptyEvent('d', 'draft'), emptyEvent('a')] }),
    'a'
  );
  assert.equal(
    pickDefaultAdminEventId({ ...quiet, events: [emptyEvent('d1', 'draft'), emptyEvent('x', 'archived')] }),
    'd1'
  );
  assert.equal(pickDefaultAdminEventId({ ...quiet, events: [] }), '');
});
