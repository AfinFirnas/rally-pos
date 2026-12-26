import test from 'node:test';
import assert from 'node:assert/strict';
import { EVENT_IDS } from '../db/seed';
import { isMerchant } from '../features/identity/roles';
import { registerVerified } from '../testing/registerVerified';
import { apiClient, ApiHttpError } from './apiClient';

const DEMO_QRIS =
  '00020101021126620016ID.RALLYPOS.DEMO01189360000000000000010209RPDEMOA010303UMI' +
  '51440014ID.CO.QRIS.WWW0215ID10250000000010303UMI5204594553033605802ID' +
  '5918KITSUNE INK STUDIO6007JAKARTA61051011062070703A0163047A2D';

async function expectHttp(status: number, fn: () => Promise<unknown>, pattern?: RegExp): Promise<void> {
  await assert.rejects(fn, (err: unknown) => {
    assert.ok(err instanceof ApiHttpError, `expected ApiHttpError, got ${String(err)}`);
    assert.equal(err.status, status, err.message);
    if (pattern) assert.match(err.message, pattern);
    return true;
  });
}

/** Organizer creates a second live event + booth codes for both events. */
async function setUpTwoLiveEvents() {
  const admin = await apiClient.loginDemo('admin');
  const { event: second } = await apiClient.createEvent(
    {
      name: 'Phase 11 Demo Fest',
      description: 'Second live event',
      min_stamp_spend_idr: 20_000,
      admin_void_pin: '4321',
    },
    admin.user.id
  );
  await apiClient.updateEventStatus(second.id, 'active', admin.user);
  await apiClient.createEventTickets(EVENT_IDS.ACTIVE_COMIFURO, {
    mode: 'import',
    tickets: [
      { uid_code: 'TKT-P11-A-01', role_type: 'merchant' },
      { uid_code: 'TKT-P11-A-02', role_type: 'merchant' },
      { uid_code: 'TKT-P11-A-03', role_type: 'merchant' },
    ],
  });
  await apiClient.createEventTickets(second.id, {
    mode: 'import',
    tickets: [{ uid_code: 'TKT-P11-B-01', role_type: 'merchant' }],
  });
  return { secondEventId: second.id };
}

async function freshUser(tag: string) {
  const auth = await registerVerified({
    email: `${tag}-${Date.now()}@demo.local`,
    username: `${tag}${Math.floor(Math.random() * 1e6)}`,
    password: 'demo-pass-123',
  });
  assert.equal(isMerchant(auth.user), false);
  return auth.user;
}

test('Demo Mode: reusable Tenant profile needs no event, ticket or QRIS', async () => {
  apiClient.resetLocalState();
  const user = await freshUser('plain');

  const res = await apiClient.createTenantProfile({ brand_name: '  Tsukimi   Doujin Circle ' }, user.id);
  assert.equal(res.tenant.brand_name, 'Tsukimi Doujin Circle');
  assert.equal(res.tenant.owner_user_id, user.id);
  assert.equal(res.tenant.qris_payload, null);
  assert.equal(res.tenant.social_handle, null);
  assert.equal(isMerchant(res.user), true, 'merchant role unlocks the Visitor / Tenant switcher');
  assert.equal(res.user.active_view_mode, 'merchant');

  const boot = await apiClient.getEvents();
  assert.equal(boot.tenant_events.filter((te) => te.tenant_id === res.tenant.id).length, 0);
  assert.equal(boot.ticket_uids.filter((t) => t.claimed_by_user_id === user.id).length, 0);

  await expectHttp(409, () => apiClient.createTenantProfile({ brand_name: 'tsukimi doujin circle' }, user.id));
  await expectHttp(422, () => apiClient.createTenantProfile({ brand_name: 'x' }, user.id));
});

test('Demo Mode: Tenant profile stores a validated QRIS string and social handle', async () => {
  apiClient.resetLocalState();
  const user = await freshUser('qris');

  await expectHttp(422, () =>
    apiClient.createTenantProfile(
      { brand_name: 'Bad QR', qris_payload: DEMO_QRIS.slice(0, -4) + '0000' },
      user.id
    )
  );
  const res = await apiClient.createTenantProfile(
    {
      brand_name: 'Moonlit Press',
      description: 'Zines and prints',
      qris_payload: ` ${DEMO_QRIS}\n`,
      social_handle: '  @moonlit.press ',
    },
    user.id
  );
  assert.equal(res.tenant.qris_payload, DEMO_QRIS);
  assert.equal(res.tenant.social_handle, '@moonlit.press');
  assert.equal(res.tenant.description, 'Zines and prints');
});

test('Demo Mode: one Tenant brand checks into two events, reusing menu + QRIS', async () => {
  apiClient.resetLocalState();
  const { secondEventId } = await setUpTwoLiveEvents();
  const user = await freshUser('twin');
  const { tenant } = await apiClient.createTenantProfile(
    { brand_name: 'Twin Fest Circle', qris_payload: DEMO_QRIS },
    user.id
  );
  await apiClient.createBoothItem(tenant.id, { item_name: 'Acrylic Stand', price_idr: 45_000 });

  const first = await apiClient.linkBooth(
    EVENT_IDS.ACTIVE_COMIFURO,
    { uid_code: 'tkt-p11-a-01', booth_number: 'p11-01', tenant_id: tenant.id },
    user.id
  );
  const second = await apiClient.linkBooth(
    secondEventId,
    { uid_code: 'TKT-P11-B-01', booth_number: 'E-04' },
    user.id
  );

  assert.equal(first.tenant.id, tenant.id);
  assert.equal(second.tenant.id, tenant.id, 'second event reuses the same brand');
  assert.equal(first.is_new_brand, false);
  assert.equal(second.is_new_brand, false);
  assert.equal(first.tenant_event.booth_number, 'P11-01');
  assert.equal(second.tenant_event.booth_number, 'E-04');
  assert.equal(second.tenant.qris_payload, DEMO_QRIS);
  assert.notEqual(first.tenant_event.id, second.tenant_event.id);
  assert.equal(second.user.events_count, 2);

  const boot = await apiClient.getEvents();
  assert.equal(boot.tenants.filter((t) => t.owner_user_id === user.id).length, 1);
  assert.equal(boot.tenant_items.filter((i) => i.tenant_id === tenant.id).length, 1);
  assert.equal(boot.tenant_events.filter((te) => te.tenant_id === tenant.id).length, 2);

  // Same code again is idempotent: same booth, nothing duplicated.
  const again = await apiClient.linkBooth(
    EVENT_IDS.ACTIVE_COMIFURO,
    { uid_code: 'TKT-P11-A-01', booth_number: 'P11-99' },
    user.id
  );
  assert.equal(again.tenant_event.id, first.tenant_event.id);
  assert.equal(again.tenant_event.booth_number, 'P11-01');
});

test('Demo Mode: booth check-in errors match the backend', async () => {
  apiClient.resetLocalState();
  await setUpTwoLiveEvents();
  const user = await freshUser('errs');
  await apiClient.createTenantProfile({ brand_name: 'Error Case Studio' }, user.id);
  const ev = EVENT_IDS.ACTIVE_COMIFURO;

  await assert.rejects(
    () => apiClient.linkBooth(ev, { uid_code: 'TKT-NOPE-0000', booth_number: 'Z-01' }, user.id),
    /not found/i
  );
  await assert.rejects(
    () => apiClient.linkBooth(ev, { uid_code: 'TKT-DEMO-BYR', booth_number: 'Z-01' }, user.id),
    /Attendee ticket/
  );
  await expectHttp(
    409,
    () => apiClient.linkBooth(ev, { uid_code: 'TKT-CF20-SLR-01', booth_number: 'Z-01' }, user.id),
    /already been claimed/
  );
  await expectHttp(
    409,
    () => apiClient.linkBooth(ev, { uid_code: 'TKT-P11-A-02', booth_number: 'a-01' }, user.id),
    /already taken/
  );

  await apiClient.linkBooth(ev, { uid_code: 'TKT-P11-A-02', booth_number: 'Z-01' }, user.id);
  await expectHttp(
    409,
    () => apiClient.linkBooth(ev, { uid_code: 'TKT-P11-A-03', booth_number: 'Z-02' }, user.id),
    /already have booth Z-01/
  );
  const boot = await apiClient.getEvents();
  const spare = boot.ticket_uids.find((t) => t.uid_code === 'TKT-P11-A-03');
  assert.ok(!spare || spare.claimed_by_user_id === null, 'refused code stays unclaimed');
});
