import type { ClientDataset } from '../types/types';
import { isOrganizerOwnedBooth } from './booths';

type AdminDefaultsDataset = Pick<
  ClientDataset,
  'events' | 'tenant_events' | 'transactions' | 'tenants' | 'users'
>;

/**
 * Event the Organizer console opens on ("Managing Event").
 *
 * Prefers the first live event that already has activity (a tenant booth or
 * any sale), so the console opens on real floor traffic instead of an empty
 * event. Then the first live event with only organizer-owned booths (the Floor
 * Traffic Radar lists those too), the first live event, the first event of any
 * status, then ''. Order follows dataset.events.
 */
export function pickDefaultAdminEventId(dataset: AdminDefaultsDataset): string {
  const usersById = new Map(dataset.users.map((u) => [u.id, u]));
  const active = new Set<string>();
  for (const te of dataset.tenant_events) {
    if (!isOrganizerOwnedBooth(te, dataset.tenants, usersById)) active.add(te.event_id);
  }
  for (const tx of dataset.transactions) active.add(tx.event_id);

  const live = dataset.events.filter((e) => e.status === 'active');
  const busy =
    live.find((e) => active.has(e.id)) ??
    live.find((e) => dataset.tenant_events.some((te) => te.event_id === e.id));
  return busy?.id ?? live[0]?.id ?? dataset.events[0]?.id ?? '';
}
