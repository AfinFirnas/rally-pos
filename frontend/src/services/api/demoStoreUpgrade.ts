// ============================================================================
// Turns whatever an earlier visit left in this browser into today's Demo Mode
// dataset, or answers null when it has to be seeded afresh.
//
// Every stored total is recomputed from the sales, so a pass, the leaderboard
// and a receipt always add up. A store is given up when its sales are missing:
// before Phase 20 a dropped connection could save a live server's answer here,
// in which other people's totals are masked to 0 and their sales are left out.
// ============================================================================

import { DEMO_SEED_DATA } from '../../db/seed';
import { withDemoPhotoPacks } from '../../db/seedPhotoPacks';
import { withTotalBuyers } from '../../features/sales/ledgerEngine';
import {
  isLegacyDemoDataset,
  isPrePhase2DemoDataset,
  migrateLegacyDemoDataset,
  migratePhase2DemoDataset,
  type Phase1Dataset,
} from '../../lib/demoMigration';
import {
  DEFAULT_MEETUP_LOCATIONS,
  type DemoSeedDataset,
  type DigitalTableName,
  type Event,
  type EventParticipant,
  type Tenant,
  type Transaction,
} from '../../types/types';

const SCHEDULE_KEYS = ['start_date', 'end_date', 'event_time', 'venue_location'] as const;
const SEED_EVENT_BY_ID = new Map(DEMO_SEED_DATA.events.map((event) => [event.id, event]));
const SEED_TENANT_BY_ID = new Map(DEMO_SEED_DATA.tenants.map((tenant) => [tenant.id, tenant]));

/** Stores saved before Phase 17b have no photo pack tables. */
type StoredDataset = Omit<DemoSeedDataset, DigitalTableName> &
  Partial<Pick<DemoSeedDataset, DigitalTableName>>;

/** Columns only a server fills in; Demo Mode works them out from the sales. */
const SERVER_TOTALS = [
  'leaderboard_points',
  'total_spend_idr',
  'stamps_count',
  'rank_position',
  'gap_to_next_rank_idr',
] as const;

const REQUIRED_TABLES = [
  'users',
  'events',
  'tenants',
  'tenant_events',
  'tenant_items',
  'event_participants',
  'stamps',
  'transactions',
  'ticket_uids',
  'event_chat_messages',
  'user_types',
  'user_role_assignments',
] as const satisfies ReadonlyArray<keyof DemoSeedDataset>;

const hasPhotoPackTables = (ds: StoredDataset): ds is DemoSeedDataset => Array.isArray(ds.digital_albums);

/** False for a store whose passes cannot be explained by its own sales. */
function salesExplainPasses(ds: StoredDataset): boolean {
  const userIds = new Set(ds.users.map((u) => u.id));
  const bought = new Set(
    ds.transactions
      .filter((tx) => tx.status === 'completed')
      .map((tx) => `${tx.participant_id}|${tx.tenant_event_id}`)
  );
  return (
    ds.event_participants.every(
      (p) => userIds.has(p.user_id) && !SERVER_TOTALS.some((key) => typeof Reflect.get(p, key) === 'number')
    ) &&
    ds.stamps.every(
      (s) => s.stamp_type !== 'booth' || bought.has(`${s.participant_id}|${s.tenant_event_id}`)
    )
  );
}

function sumBy<T>(rows: readonly T[], keyOf: (row: T) => string | null, amountOf: (row: T) => number) {
  const sums = new Map<string, number>();
  for (const row of rows) {
    const key = keyOf(row);
    if (key !== null) sums.set(key, (sums.get(key) ?? 0) + amountOf(row));
  }
  return (key: string) => sums.get(key) ?? 0;
}

/** Every counter the store keeps next to the sales, worked out again from them. */
function recomputeTotals<T extends StoredDataset>(ds: T): T {
  const completed = ds.transactions.filter((tx) => tx.status === 'completed');
  const paidBy = sumBy(completed, (tx) => tx.participant_id, (tx) => tx.actual_amount_idr);
  const creditOf = sumBy(completed, (tx) => tx.participant_id, (tx) => tx.leaderboard_amount_idr);
  const salesAt = sumBy(completed, (tx) => tx.tenant_event_id, (tx) => tx.actual_amount_idr);
  const stampsAt = sumBy(
    ds.stamps,
    (s) => (s.stamp_type === 'booth' ? s.tenant_event_id : null),
    () => 1
  );
  const event_participants = ds.event_participants.map((p): EventParticipant => {
    const pass = { ...p, actual_spent_idr: paidBy(p.id), leaderboard_idr: creditOf(p.id) };
    for (const key of SERVER_TOTALS) Reflect.deleteProperty(pass, key);
    return pass;
  });
  const lifetimeOf = sumBy(event_participants, (p) => p.user_id, (p) => p.actual_spent_idr);
  return {
    ...ds,
    event_participants,
    tenant_events: withTotalBuyers(
      ds.tenant_events.map((te) => ({
        ...te,
        event_sales_idr: salesAt(te.id),
        unique_stamps_count: stampsAt(te.id),
      })),
      ds.transactions
    ),
    users: ds.users.map((u) => ({ ...u, lifetime_actual_spent_idr: lifetimeOf(u.id) })),
  };
}

/** `raw` = the parsed store. null = unusable: start from the seed. */
export function upgradeStoredDataset(raw: unknown, createId: () => string): DemoSeedDataset | null {
  let stored = raw as StoredDataset;
  if (isLegacyDemoDataset(stored)) {
    stored = migrateLegacyDemoDataset(stored, createId) as unknown as StoredDataset;
  }
  if (isPrePhase2DemoDataset(stored)) {
    stored = migratePhase2DemoDataset(stored as unknown as Phase1Dataset, createId);
  }
  if (!stored || REQUIRED_TABLES.some((table) => !Array.isArray(stored[table]))) return null;
  if (!salesExplainPasses(stored)) return null;

  const current = recomputeTotals({
    ...stored,
    events: stored.events.map((e) =>
      normalizeEventMeetupLocations(backfillDemoCheckInMode(backfillDemoEventSchedule(e)))
    ),
    transactions: stored.transactions.map(normalizeTransaction),
    tenants: stored.tenants.map(backfillDemoFanmeet),
    booth_supporter_perks: stored.booth_supporter_perks ?? structuredClone(DEMO_SEED_DATA.booth_supporter_perks),
  });
  // Stores saved before Phase 17b get the sample photo packs once.
  return hasPhotoPackTables(current) ? current : withDemoPhotoPacks(current);
}

function backfillDemoEventSchedule(event: Event): Event {
  const seedEvent = SEED_EVENT_BY_ID.get(event.id);
  if (!seedEvent) return event;
  const next = { ...event };
  for (const key of SCHEDULE_KEYS) {
    if (next[key] === undefined) next[key] = seedEvent[key] ?? null;
  }
  return next;
}

/** Demo stores saved before Phase 19: like migration 017, only verified events stay ticket-only. */
function backfillDemoCheckInMode(event: Event): Event {
  if (event.check_in_mode !== undefined) return event;
  return { ...event, check_in_mode: event.ticketing_enabled ? 'ticket_required' : 'open' };
}

/** Demo stores saved before Phase 17a / 19 get the seed brand's supporter board and fanmeet goal. */
function backfillDemoFanmeet(tenant: Tenant): Tenant {
  const seeded = SEED_TENANT_BY_ID.get(tenant.id);
  if (!seeded) return tenant;
  const next = { ...tenant };
  if (next.supporter_board_visibility === undefined) {
    next.supporter_board_visibility = seeded.supporter_board_visibility;
  }
  if (next.fanmeet_goal_target_idr === undefined) {
    next.fanmeet_goal_target_idr = seeded.fanmeet_goal_target_idr ?? null;
    next.fanmeet_goal_label = seeded.fanmeet_goal_label ?? null;
    next.supporter_tiers = seeded.supporter_tiers ?? null;
  }
  return next;
}

export function normalizeEventMeetupLocations(event: Event): Event {
  const schedule = Object.fromEntries(
    SCHEDULE_KEYS.map((key) => [key, event[key] ?? null])
  ) as Pick<Event, (typeof SCHEDULE_KEYS)[number]>;
  return {
    ...event,
    ...schedule,
    meetup_locations: Array.isArray(event.meetup_locations)
      ? event.meetup_locations
      : [...DEFAULT_MEETUP_LOCATIONS],
  };
}

export function normalizeTransaction(tx: Transaction): Transaction {
  return { ...tx, items: Array.isArray(tx.items) ? tx.items : [] };
}
