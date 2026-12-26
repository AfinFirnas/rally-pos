import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { DEMO_SEED_DATA, EVENT_IDS, USER_IDS, verifySeedIntegrity } from '../../db/seed';
import { registerVerified } from '../../testing/registerVerified';
import { apiClient, loadLocalDataset, toClientDataset } from '../../services/apiClient';
import {
  isPrePhase2DemoDataset,
  migratePhase2DemoDataset,
  normalizeTicketRole,
  type Phase1Dataset,
} from '../../lib/demoMigration';
import {
  grantRole,
  hasBoothAccess,
  hasRole,
  isMerchant,
  isOrganizer,
  sortRoles,
  toApiUser,
} from './roles';

test('booth access: merchant / organizer / staff roles or an owned brand; attendees excluded', () => {
  assert.equal(hasBoothAccess(null), false);
  assert.equal(hasBoothAccess({ roles: ['buyer'], event_roles: [] }), false);
  assert.equal(hasBoothAccess({ roles: ['buyer'], event_roles: [] }, true), true);
  assert.equal(hasBoothAccess({ roles: ['buyer', 'merchant'] }), true);
  assert.equal(hasBoothAccess({ roles: ['buyer', 'organizer'] }), true);
  assert.equal(hasBoothAccess({ roles: ['buyer', 'staff'] }), true);
  assert.equal(
    hasBoothAccess({ roles: ['buyer'], event_roles: [{ event_id: 'e1', role: 'staff' }] }),
    true
  );

  const ds = DEMO_SEED_DATA;
  const seeded = (id: string) =>
    toApiUser(ds.users.find((u) => u.id === id)!, ds.user_role_assignments);
  assert.equal(hasBoothAccess(seeded(USER_IDS.BUYER_01)), false);
  assert.equal(hasBoothAccess(seeded(USER_IDS.MERCHANT_01)), true);
  assert.equal(hasBoothAccess(seeded(USER_IDS.ADMIN)), true);
});

let idCounter = 0;
const nextId = () => `id-${++idCounter}`;

test('seed roles mirror seed.sql: organizer, merchants and buyers', () => {
  const ds = DEMO_SEED_DATA;
  const roles = (id: string) => toApiUser(ds.users.find((u) => u.id === id)!, ds.user_role_assignments).roles;
  assert.deepEqual(roles(USER_IDS.ADMIN), ['buyer', 'merchant', 'organizer']);
  assert.deepEqual(roles(USER_IDS.MERCHANT_01), ['buyer', 'merchant']);
  assert.deepEqual(roles(USER_IDS.BUYER_01), ['buyer']);
  assert.equal(ds.user_role_assignments.length, 34);
  assert.equal(ds.user_role_assignments[0].id, 'a0000000-0000-4000-8000-000000000001');
  assert.deepEqual(
    ds.user_types.map((t) => t.code),
    ['buyer', 'merchant', 'organizer', 'staff']
  );
  // Stored rows never carry derived role fields.
  assert.ok(ds.users.every((u) => !('roles' in u) && !('is_admin' in u) && !('is_merchant' in u)));
});

test('backend seed.sql role assignments match the Demo Mode seed exactly', () => {
  const seedSqlPath = path.resolve(process.cwd(), '..', 'backend', 'sql', 'seed.sql');
  const sql = readFileSync(seedSqlPath, 'utf8');
  const rows = [
    ...sql.matchAll(
      /INSERT INTO public\.user_role_assignments \([^)]*\) VALUES \('([^']+)', '([^']+)', '([^']+)', NULL, NULL, '([^']+)'\)/g
    ),
  ].map(([, id, userId, code, createdAt]) => ({ id, userId, code, createdAt }));
  assert.deepEqual(
    rows,
    DEMO_SEED_DATA.user_role_assignments.map((a) => ({
      id: a.id,
      userId: a.user_id,
      code: a.user_type_code,
      createdAt: a.created_at,
    }))
  );
  assert.doesNotMatch(sql, /is_merchant|is_admin/);
});

test('seed integrity flags role problems', () => {
  const broken = {
    ...DEMO_SEED_DATA,
    user_role_assignments: DEMO_SEED_DATA.user_role_assignments.filter(
      (a) => !(a.user_id === USER_IDS.MERCHANT_01 && a.user_type_code === 'merchant')
    ),
  };
  const report = verifySeedIntegrity(broken);
  assert.equal(report.valid, false);
  assert.ok(report.issues.some((i) => i.includes('merchant view mode without the merchant role')));
});

test('hasRole honours global and event-scoped roles', () => {
  const user = {
    roles: sortRoles(['merchant', 'buyer'] as const),
    event_roles: [{ event_id: 'ev-1', role: 'staff' as const }],
  };
  assert.deepEqual(user.roles, ['buyer', 'merchant']);
  assert.equal(isMerchant(user), true);
  assert.equal(isOrganizer(user), false);
  assert.equal(hasRole(user, 'staff', 'ev-1'), true);
  assert.equal(hasRole(user, 'staff', 'ev-2'), false);
  assert.equal(hasRole(user, 'staff'), false);
  assert.equal(isOrganizer(null), false);
});

test('grantRole is idempotent per (user, role, event)', () => {
  const base = grantRole([], { userId: 'u1', role: 'buyer', createdAt: 'now', createId: nextId });
  assert.equal(base.length, 1);
  assert.equal(grantRole(base, { userId: 'u1', role: 'buyer', createdAt: 'now', createId: nextId }), base);
  const scoped = grantRole(base, {
    userId: 'u1',
    role: 'staff',
    eventId: 'ev-1',
    createdAt: 'now',
    createId: nextId,
  });
  assert.equal(scoped.length, 2);
  assert.equal(
    grantRole(scoped, { userId: 'u1', role: 'staff', eventId: 'ev-2', createdAt: 'now', createId: nextId })
      .length,
    3
  );
});

test('demo migration 002 converts role booleans and legacy ticket roles', () => {
  const legacyUser = (id: string, extra: Record<string, unknown>) => ({
    id,
    email: `${id}@demo.id`,
    username: id,
    password_hash: 'DEMO_HASH_BUYER',
    active_view_mode: 'buyer' as const,
    lifetime_actual_spent_idr: 0,
    lifetime_sales_idr: 0,
    events_count: 0,
    earned_badges: [],
    created_at: '2025-01-01T00:00:00.000Z',
    updated_at: '2025-01-01T00:00:00.000Z',
    ...extra,
  });
  const ticket = (code: string, role: string) => ({
    id: code,
    event_id: EVENT_IDS.ACTIVE_COMIFURO,
    uid_code: code,
    role_type: role,
    claimed_by_user_id: null,
    claimed_at: null,
    created_at: '2025-01-01T00:00:00.000Z',
  });
  const { users: _u, user_types: _t, user_role_assignments: _a, ticket_uids: _k, ...rest } =
    DEMO_SEED_DATA;
  const phase1: Phase1Dataset = {
    ...rest,
    users: [
      legacyUser('org', { is_merchant: true, is_admin: true }),
      legacyUser('shop', { is_merchant: true, is_admin: false, active_view_mode: 'merchant' }),
      legacyUser('ghost', { is_merchant: false, is_admin: false, active_view_mode: 'merchant' }),
      legacyUser('fan', {}),
    ],
    ticket_uids: [ticket('T1', ' Seller'), ticket('T2', 'attendee'), ticket('T3', 'admin'), ticket('T4', 'wizard')],
  };

  assert.equal(isPrePhase2DemoDataset(phase1), true);
  const migrated = migratePhase2DemoDataset(phase1, nextId, '2025-02-02T00:00:00.000Z');
  assert.equal(isPrePhase2DemoDataset(migrated), false);

  const roles = (id: string) =>
    toApiUser(migrated.users.find((u) => u.id === id)!, migrated.user_role_assignments).roles;
  assert.deepEqual(roles('org'), ['buyer', 'merchant', 'organizer']);
  assert.deepEqual(roles('shop'), ['buyer', 'merchant']);
  assert.deepEqual(roles('ghost'), ['buyer']);
  assert.deepEqual(roles('fan'), ['buyer']);
  assert.equal(migrated.users.find((u) => u.id === 'shop')!.active_view_mode, 'merchant');
  // Merchant view without the merchant flag would violate the DB trigger.
  assert.equal(migrated.users.find((u) => u.id === 'ghost')!.active_view_mode, 'buyer');
  assert.ok(migrated.users.every((u) => !('is_merchant' in u) && !('is_admin' in u)));
  assert.deepEqual(
    migrated.ticket_uids.map((t) => t.role_type),
    ['merchant', 'buyer', 'organizer', 'buyer']
  );
  assert.equal(normalizeTicketRole('VENDOR'), 'merchant');
  assert.equal(normalizeTicketRole('wizard'), null);
});

test('Demo Mode auth and check-in grant roles like the backend', async () => {
  apiClient.resetLocalState();

  const organizer = await apiClient.loginDemo('admin');
  assert.deepEqual(organizer.user.roles, ['buyer', 'merchant', 'organizer']);

  const buyer = await registerVerified({
    email: 'phase2.buyer@demo.id',
    username: 'PhaseTwoBuyer',
    password: 'secret1',
  });
  assert.deepEqual(buyer.user.roles, ['buyer']);
  assert.deepEqual(buyer.user.event_roles, []);

  await assert.rejects(
    apiClient.switchViewMode('merchant', buyer.user.id),
    /Unlock a Tenant booth first/
  );

  const joined = await apiClient.checkInEvent(
    EVENT_IDS.ACTIVE_COMIFURO,
    { uid_code: 'TKT-DEMO-SLR', brand_name: 'Phase Two Prints' },
    buyer.user.id
  );
  assert.equal(joined.role_type, 'merchant');
  assert.deepEqual(joined.user?.roles, ['buyer', 'merchant']);
  assert.equal(joined.user?.active_view_mode, 'merchant');

  const switched = await apiClient.switchViewMode('buyer', buyer.user.id);
  assert.deepEqual(switched.user.roles, ['buyer', 'merchant']);

  // Stored dataset keeps roles only in user_role_assignments ...
  const stored = loadLocalDataset();
  assert.ok(stored.users.every((u) => !('roles' in u)));
  assert.equal(
    stored.user_role_assignments.filter((a) => a.user_id === buyer.user.id).length,
    2
  );
  // ... while the UI view and the bootstrap response carry them on each user.
  const client = toClientDataset(stored);
  assert.deepEqual(client.users.find((u) => u.id === buyer.user.id)?.roles, ['buyer', 'merchant']);
  const bootstrap = await apiClient.getEvents();
  assert.deepEqual(
    bootstrap.users.find((u) => u.id === USER_IDS.ADMIN)?.roles,
    ['buyer', 'merchant', 'organizer']
  );
});

test('Demo Mode rejects ticket codes for non-claimable roles', async () => {
  apiClient.resetLocalState();
  const fan = await apiClient.loginDemo('fresh_buyer');
  const stored = loadLocalDataset();
  stored.ticket_uids.push({
    id: 'org-ticket',
    event_id: EVENT_IDS.ACTIVE_COMIFURO,
    uid_code: 'TKT-ORG-TEST',
    role_type: 'organizer',
    claimed_by_user_id: null,
    claimed_at: null,
    created_at: new Date().toISOString(),
  });
  await assert.rejects(
    apiClient.checkInEvent(EVENT_IDS.ACTIVE_COMIFURO, { uid_code: 'TKT-ORG-TEST' }, fan.user.id),
    /cannot be claimed at check-in/
  );
  assert.deepEqual(
    toApiUser(
      loadLocalDataset().users.find((u) => u.id === fan.user.id)!,
      loadLocalDataset().user_role_assignments
    ).roles,
    ['buyer']
  );
  assert.equal(verifySeedIntegrity().valid, true);
});
