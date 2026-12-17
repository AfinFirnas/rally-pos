/**
 * Event directory and check-in API (GET /api/events, check-in, link-booth),
 * with the Demo Mode fallback for each call.
 */
import { findUserBrands } from '../../lib/booths';
import { resolveCurrentLocalUserId } from '../../services/api/authStorage';
import { ApiHttpError, requestWithFallback } from '../../services/api/http';
import {
  hydrateUser,
  loadLocalDataset,
  mutateLocalDataset,
  normalizeEventMeetupLocations,
  normalizeTransaction,
} from '../../services/api/localStore';
import { demoCheckIn } from './demoCheckIn';
import {
  alreadyHasBoothMessage,
  BOOTH_NOT_PROVISIONED_MESSAGE,
  type CheckInRequest,
  type CheckInResponse,
  type EventsBootstrapResponse,
  type LinkBoothRequest,
  type LinkBoothResponse,
} from './eventContracts';
import type { DemoSeedDataset } from '../../types/types';

/** The bootstrap rows of the local dataset, optionally scoped to one event. */
function localBootstrap(ds: DemoSeedDataset, eventId?: string): EventsBootstrapResponse {
  const users = ds.users.map((u) => hydrateUser(ds, u));
  if (eventId === undefined) {
    return {
      events: ds.events,
      participants: ds.event_participants,
      tenants: ds.tenants,
      tenant_events: ds.tenant_events,
      tenant_items: ds.tenant_items,
      stamps: ds.stamps,
      transactions: ds.transactions,
      ticket_uids: ds.ticket_uids,
      meetups: ds.event_chat_messages,
      users,
    };
  }
  const tenantEvents = ds.tenant_events.filter((te) => te.event_id === eventId);
  const brandIds = new Set(tenantEvents.map((te) => te.tenant_id));
  return {
    events: ds.events.filter((e) => e.id === eventId),
    participants: ds.event_participants.filter((p) => p.event_id === eventId),
    tenants: ds.tenants.filter((t) => brandIds.has(t.id)),
    tenant_events: tenantEvents,
    tenant_items: ds.tenant_items.filter((i) => brandIds.has(i.tenant_id)),
    stamps: ds.stamps.filter((st) => st.event_id === eventId),
    transactions: ds.transactions.filter((tx) => tx.event_id === eventId),
    ticket_uids: ds.ticket_uids.filter((t) => t.event_id === eventId),
    meetups: ds.event_chat_messages.filter((m) => m.event_id === eventId),
    users,
  };
}

function normalizeBootstrap(response: EventsBootstrapResponse): EventsBootstrapResponse {
  return {
    ...response,
    events: response.events.map(normalizeEventMeetupLocations),
    transactions: response.transactions.map(normalizeTransaction),
  };
}

/** Same order and status codes as the backend's link-booth pre-checks. */
function assertCanLinkBooth(eventId: string, code: string, userId: string): void {
  const dataset = loadLocalDataset();
  const ticket = dataset.ticket_uids.find((t) => t.event_id === eventId && t.uid_code.toUpperCase() === code);
  if (!ticket) {
    throw new Error('Booth Event Ticket Code not found for this event.');
  }
  if (ticket.role_type !== 'merchant') {
    throw new Error('This Event Ticket Code is an Attendee ticket. Please enter a Booth Event Ticket Code.');
  }
  if (ticket.claimed_by_user_id && ticket.claimed_by_user_id !== userId) {
    throw new ApiHttpError('This Event Ticket Code has already been claimed by another attendee.', 409);
  }
  const ownedBrandIds = new Set(findUserBrands(dataset, userId).map((b) => b.id));
  const existingBooth = dataset.tenant_events.find((te) => te.event_id === eventId && ownedBrandIds.has(te.tenant_id));
  if (existingBooth && ticket.claimed_by_user_id !== userId) {
    const eventName = dataset.events.find((e) => e.id === eventId)?.name ?? 'this event';
    throw new ApiHttpError(alreadyHasBoothMessage(existingBooth.booth_number, eventName), 409);
  }
}

export const eventsApi = {
  async getEvents(): Promise<EventsBootstrapResponse> {
    const response = await requestWithFallback<EventsBootstrapResponse>('/api/events', { method: 'GET' }, () =>
      localBootstrap(loadLocalDataset())
    );
    return normalizeBootstrap(response);
  },

  /**
   * One event's slice of the bootstrap (GET /api/events?event_id=...), used by
   * live refreshes so a sale elsewhere does not reload every event.
   */
  async getEventScope(eventId: string): Promise<EventsBootstrapResponse> {
    const response = await requestWithFallback<EventsBootstrapResponse>(
      `/api/events?event_id=${encodeURIComponent(eventId)}`,
      { method: 'GET' },
      () => localBootstrap(loadLocalDataset(), eventId)
    );
    return normalizeBootstrap(response);
  },

  async checkInEvent(eventId: string, payload: CheckInRequest, userId?: string): Promise<CheckInResponse> {
    const code = payload.uid_code.trim().toUpperCase();
    return requestWithFallback<CheckInResponse>(
      `/api/events/${encodeURIComponent(eventId)}/check-in`,
      { method: 'POST', body: JSON.stringify({ ...payload, uid_code: code }) },
      () =>
        mutateLocalDataset((prev) =>
          demoCheckIn(prev, { eventId, code, userId: resolveCurrentLocalUserId(userId), payload })
        )
    );
  },

  async linkBooth(eventId: string, payload: LinkBoothRequest, userId?: string): Promise<LinkBoothResponse> {
    const code = payload.uid_code.trim().toUpperCase();
    const body = {
      uid_code: code,
      booth_number: payload.booth_number?.trim() || undefined,
      tenant_id: payload.tenant_id || undefined,
      brand_name: payload.brand_name?.trim() || undefined,
      brand_description: payload.brand_description?.trim() || undefined,
    };
    return requestWithFallback<LinkBoothResponse>(
      `/api/events/${encodeURIComponent(eventId)}/link-booth`,
      { method: 'POST', body: JSON.stringify(body) },
      async () => {
        assertCanLinkBooth(eventId, code, resolveCurrentLocalUserId(userId));
        // Same flow as check-in: reuse the user's brand, or create one if they have none.
        const joined = await eventsApi.checkInEvent(eventId, body, userId);
        if (!joined.tenant_event || !joined.tenant || !joined.user) {
          throw new Error(BOOTH_NOT_PROVISIONED_MESSAGE);
        }
        return {
          user: joined.user,
          tenant: joined.tenant,
          tenant_event: joined.tenant_event,
          is_new_brand: joined.is_new_brand,
          participant: joined.participant,
          check_in_stamp: joined.check_in_stamp,
          ticket_uid: joined.ticket_uid,
        };
      }
    );
  },
};
