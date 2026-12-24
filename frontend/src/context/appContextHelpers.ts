import type { eventsApi } from '../features/events/eventsApi';
import type { SyncOutcome } from '../features/sales/offlineQueue';
import { isOutOfStockError } from '../services/apiClient';
import type { ClientDataset, User } from '../types/types';

type EventsBootstrapPayload = Awaited<ReturnType<typeof eventsApi.getEvents>>;

const PERMANENT_SYNC_ERROR_TOKENS = ['COOLDOWN_ACTIVE', 'not registered', 'not active'] as const;

export function upsertUserInDataset(prev: ClientDataset, user: User): ClientDataset {
  const exists = prev.users.some((u) => u.id === user.id);
  return {
    ...prev,
    users: exists ? prev.users.map((u) => (u.id === user.id ? user : u)) : [...prev.users, user],
  };
}

export function emptyDataset(): ClientDataset {
  return {
    users: [],
    events: [],
    ticket_uids: [],
    event_participants: [],
    tenants: [],
    tenant_events: [],
    tenant_items: [],
    stamps: [],
    transactions: [],
    event_chat_messages: [],
  };
}

export function mergeBootstrapDataset(
  prev: ClientDataset,
  res: EventsBootstrapPayload
): ClientDataset {
  const mergedUsers = Array.isArray(res.users) && res.users.length > 0 ? res.users : prev.users;
  return {
    users: mergedUsers,
    events: res.events ?? prev.events,
    ticket_uids: res.ticket_uids ?? prev.ticket_uids,
    event_participants: res.participants ?? prev.event_participants,
    tenants: res.tenants ?? prev.tenants,
    tenant_events: res.tenant_events ?? prev.tenant_events,
    tenant_items: res.tenant_items ?? prev.tenant_items,
    stamps: res.stamps ?? prev.stamps,
    transactions: res.transactions ?? prev.transactions,
    event_chat_messages: res.meetups ?? prev.event_chat_messages,
  };
}

export function classifyOfflineSyncError(err: unknown): SyncOutcome {
  const message = err instanceof Error ? err.message : 'Sync failed';
  if (
    isOutOfStockError(err) ||
    PERMANENT_SYNC_ERROR_TOKENS.some((token) => message.includes(token))
  ) {
    return { outcome: 'permanent_error', message };
  }
  return { outcome: 'retryable_error', message };
}