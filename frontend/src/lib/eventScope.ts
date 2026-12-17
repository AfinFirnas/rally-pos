import type { ClientDataset, EventChatMessage } from '../types/types';
import type { EventsBootstrapResponse } from '../features/events/eventContracts';

type WithId = { id: string };
type WithEventId = { event_id: string };

/** Replace rows by id, keeping the rest in place (new rows appended). */
function upsertAll<T extends WithId>(prev: readonly T[], fresh: readonly T[]): T[] {
  if (fresh.length === 0) return prev as T[];
  const freshById = new Map(fresh.map((row) => [row.id, row]));
  const merged = prev.map((row) => freshById.get(row.id) ?? row);
  const known = new Set(prev.map((row) => row.id));
  for (const row of fresh) {
    if (!known.has(row.id)) merged.push(row);
  }
  return merged;
}

/** All of one event's rows come from the server; other events stay untouched. */
function replaceEventRows<T extends WithEventId>(
  prev: readonly T[],
  fresh: readonly T[],
  eventId: string,
  position: 'start' | 'end' = 'end'
): T[] {
  const others = prev.filter((row) => row.event_id !== eventId);
  return position === 'start' ? [...fresh, ...others] : [...others, ...fresh];
}

/**
 * Merge an event-scoped bootstrap (GET /api/events?event_id=...) into the
 * client dataset. Only that event's rows are replaced, so a live refresh
 * never touches other events or the user list beyond the rows it returned.
 */
export function mergeEventScope(
  prev: ClientDataset,
  eventId: string,
  scope: EventsBootstrapResponse
): ClientDataset {
  const freshBrandIds = new Set(scope.tenants.map((t) => t.id));
  return {
    ...prev,
    events: upsertAll(prev.events, scope.events),
    event_participants: replaceEventRows(prev.event_participants, scope.participants, eventId),
    tenant_events: replaceEventRows(prev.tenant_events, scope.tenant_events, eventId),
    stamps: replaceEventRows(prev.stamps, scope.stamps, eventId),
    // Newest first, like the full bootstrap.
    transactions: replaceEventRows(prev.transactions, scope.transactions, eventId, 'start'),
    ticket_uids: replaceEventRows(prev.ticket_uids, scope.ticket_uids, eventId, 'start'),
    event_chat_messages: replaceEventRows(prev.event_chat_messages, scope.meetups, eventId, 'start'),
    tenants: upsertAll(prev.tenants, scope.tenants),
    // The scope carries the full menu of each brand it returned.
    tenant_items: [
      ...prev.tenant_items.filter((item) => !freshBrandIds.has(item.tenant_id)),
      ...scope.tenant_items,
    ],
    users: upsertAll(prev.users, scope.users),
  };
}

/** Replace one event's meetup feed (GET /api/events/{id}/meetups). */
export function mergeEventMeetups(
  prev: ClientDataset,
  eventId: string,
  messages: readonly EventChatMessage[]
): ClientDataset {
  return {
    ...prev,
    event_chat_messages: replaceEventRows(prev.event_chat_messages, messages, eventId, 'start'),
  };
}
