/**
 * Organizer event management API: create / edit / open-close events, issue
 * Event Ticket Codes, and run bounties. Each call has a Demo Mode fallback
 * that mirrors backend/app/events/routes/{organizer,bounties}.py.
 */
import { buildBoothMap, isOrganizerOwnedBooth, upsertById } from '../../lib/booths';
import { BOUNTIES_DISABLED_MESSAGE, isBountiesEnabled } from '../../lib/bounties';
import { formatIdr } from '../sales/ledgerEngine';
import { getLocalSessionUserId } from '../../services/api/authStorage';
import { ApiHttpError, refuseDemoInLiveSession, requestWithFallback } from '../../services/api/http';
import {
  createUuid,
  hydrateUser,
  loadLocalDataset,
  mutateLocalDataset,
  normalizeEventMeetupLocations,
} from '../../services/api/localStore';
import { DEFAULT_MEETUP_LOCATIONS } from '../../types/types';
import { demoConfigFromInput, saveDemoTicketingConfig } from './demoTicketing';
import {
  BOOTH_NOT_FOUND_MESSAGE,
  EVENT_NOT_FOUND_MESSAGE,
  type ColdBountyRequest,
  type ColdBountyResponse,
  type CreateEventRequest,
  type CreateEventTicketsRequest,
  type EventStatusResponse,
  type FloorTrafficResponse,
} from './eventContracts';
import { checkBannerFile, demoBannerDataUrl } from './eventBanner';
import { checkEventChanges, type EventChanges } from './eventEdit';
import { normalizeEventSchedule, type EventSchedule } from './eventSchedule';
import { computeFloorTraffic } from './floorTraffic';
import { defaultConfigView } from './ticketVerification';
import type {
  CheckInMode,
  DemoSeedDataset,
  Event,
  EventChatMessage,
  TenantEvent,
  TicketRoleType,
  TicketUid,
  User,
} from '../../types/types';

const DEFAULT_VENUE_ZONES = ['Main Stage', 'Photo Zone A', 'Photo Zone B', 'Cosplay Lounge'];
const DEFAULT_COLD_BOUNTY_MULTIPLIER = 1.25;
const DEFAULT_HIDDEN_BOUNTY_BONUS_IDR = 25000;
const DEFAULT_COLD_BOUNTY_MINUTES = 30;
const MAX_GENERATED_TICKETS = 50;
const TICKET_ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';

// ---------------------------------------------------------------------------
// Demo Mode helpers
// ---------------------------------------------------------------------------
/** Organizer-owned booths of an event (never bounty targets; see backend events/rules.py). */
function organizerBoothIds(ds: DemoSeedDataset, eventId: string): Set<string> {
  const usersById = new Map(ds.users.map((u) => [u.id, hydrateUser(ds, u)]));
  return new Set(
    ds.tenant_events
      .filter((te) => te.event_id === eventId && isOrganizerOwnedBooth(te, ds.tenants, usersById))
      .map((te) => te.id)
  );
}

/** Same length as the server's codes (backend app/events/codes.py). */
const TICKET_RANDOM_LENGTH = 8;

function generateTicketCode(role: TicketRoleType, existingSet: Set<string>): string {
  const suffix = role === 'merchant' ? 'SLR' : 'BYR';
  const cryptoApi = globalThis.crypto;
  for (let attempt = 0; attempt < 30; attempt++) {
    let mid = '';
    if (cryptoApi?.getRandomValues) {
      const buf = new Uint8Array(TICKET_RANDOM_LENGTH);
      cryptoApi.getRandomValues(buf);
      for (const byte of buf) mid += TICKET_ALPHABET[byte % TICKET_ALPHABET.length];
    } else {
      mid = Math.random().toString(36).slice(2, 2 + TICKET_RANDOM_LENGTH).toUpperCase();
    }
    const candidate = `TKT-${mid}-${suffix}`;
    if (!existingSet.has(candidate)) {
      existingSet.add(candidate);
      return candidate;
    }
  }
  return `TKT-${Date.now().toString(36).slice(-4).toUpperCase()}-${suffix}`;
}

function newTicketRow(eventId: string, code: string, role: TicketRoleType, nowIso: string): TicketUid {
  return {
    id: createUuid(),
    event_id: eventId,
    uid_code: code,
    role_type: role,
    claimed_by_user_id: null,
    claimed_at: null,
    created_at: nowIso,
  };
}

/** The acting organizer: the given user, else the signed-in demo user. */
function resolveActor(ds: DemoSeedDataset, actorUser?: User): Pick<User, 'id' | 'username'> | null {
  return actorUser ?? ds.users.find((u) => u.id === getLocalSessionUserId()) ?? null;
}

/** A pinned organizer announcement in the event's group chat. */
function adminAnnouncement(
  eventId: string,
  actor: Pick<User, 'id' | 'username'>,
  text: string,
  nowIso: string
): EventChatMessage {
  return {
    id: createUuid(),
    event_id: eventId,
    sender_user_id: actor.id,
    sender_username: actor.username,
    sender_role: 'organizer',
    message_type: 'admin_announcement',
    announcement_text: text,
    target_character: null,
    target_location: null,
    target_activity: null,
    interested_user_ids: [],
    is_pinned: true,
    created_at: nowIso,
  };
}

/** A Demo Mode bounty call: refused like the server's while bounties are off. */
function whileBountiesAreOn<T>(run: () => T): () => T {
  return () => {
    if (!isBountiesEnabled()) throw new ApiHttpError(BOUNTIES_DISABLED_MESSAGE, 404);
    return run();
  };
}

function withAnnouncement(messages: EventChatMessage[], announcement: EventChatMessage | null): EventChatMessage[] {
  return announcement ? [announcement, ...messages] : messages;
}

/** Replace one event; throws the backend's 404 when it does not exist. */
function updateEvent(
  ds: DemoSeedDataset,
  eventId: string,
  change: (event: Event) => Event
): { events: Event[]; updated: Event } {
  let updated: Event | null = null;
  const events = ds.events.map((event) => {
    if (event.id !== eventId) return event;
    updated = change(event);
    return updated;
  });
  if (!updated) throw new Error(EVENT_NOT_FOUND_MESSAGE);
  return { events, updated };
}

function parseSchedule(payload: CreateEventRequest): EventSchedule {
  try {
    return normalizeEventSchedule(payload);
  } catch (err) {
    // Same 422 the backend returns for a bad date range / overlong text.
    throw new ApiHttpError(err instanceof Error ? err.message : 'Invalid event schedule.', 422);
  }
}

/** The backend's answer to a PATCH: its checks, and a one-day event stores no end date. */
function withEventChanges(event: Event, changes: EventChanges): Event {
  try {
    checkEventChanges(changes);
    const next = { ...event, ...changes, updated_at: new Date().toISOString() };
    return { ...next, ...normalizeEventSchedule(next) };
  } catch (err) {
    throw new ApiHttpError(err instanceof Error ? err.message : 'Invalid event settings.', 422);
  }
}

/** PATCH the given event fields; the rest stays unchanged. */
async function patchEvent(eventId: string, changes: EventChanges): Promise<{ event: Event }> {
  const response = await requestWithFallback<{ event: Event }>(
    `/api/organizer/events/${encodeURIComponent(eventId)}`,
    { method: 'PATCH', body: JSON.stringify(changes) },
    () =>
      mutateLocalDataset((prev) => {
        const { events, updated } = updateEvent(prev, eventId, (event) => withEventChanges(event, changes));
        return { next: { ...prev, events }, result: { event: updated } };
      })
  );
  return { event: normalizeEventMeetupLocations(response.event) };
}

const bannerPath = (eventId: string) => `/api/events/${encodeURIComponent(eventId)}/banner`;

/** Demo Mode: the banner is stored in the event itself. */
function setDemoBanner(eventId: string, bannerUrl: string | null): { event: Event } {
  return mutateLocalDataset((prev) => {
    const { events, updated } = updateEvent(prev, eventId, (event) => ({
      ...event,
      banner_url: bannerUrl,
      updated_at: new Date().toISOString(),
    }));
    return { next: { ...prev, events }, result: { event: updated } };
  });
}

// ---------------------------------------------------------------------------
// API
// ---------------------------------------------------------------------------
export const organizerApi = {
  /** Floor Traffic Radar: every registered booth, also those without a sale. */
  async getFloorTraffic(eventId: string): Promise<FloorTrafficResponse> {
    return requestWithFallback<FloorTrafficResponse>(
      `/api/organizer/events/${encodeURIComponent(eventId)}/floor-traffic`,
      { method: 'GET' },
      () => {
        const ds = loadLocalDataset();
        if (!ds.events.some((e) => e.id === eventId)) throw new ApiHttpError(EVENT_NOT_FOUND_MESSAGE, 404);
        const usersById = new Map(ds.users.map((u) => [u.id, hydrateUser(ds, u)]));
        return { event_id: eventId, booths: computeFloorTraffic(ds, eventId, usersById) };
      }
    );
  },

  async createEvent(payload: CreateEventRequest, createdByUserId?: string): Promise<{ event: Event }> {
    const schedule = parseSchedule(payload);
    const { ticketing_verification: ticketing, ...eventFields } = payload;
    const body = { ...eventFields, ...schedule, ticketing_verification: ticketing ?? null };
    const response = await requestWithFallback<{ event: Event }>(
      '/api/organizer/events',
      { method: 'POST', body: JSON.stringify(body) },
      () => {
        // Phase 15: validate the ticketing config first, so a bad config
        // creates nothing (same as the backend's single transaction).
        const newEventId = createUuid();
        const ticketingView = ticketing
          ? demoConfigFromInput(newEventId, ticketing, defaultConfigView(newEventId))
          : null;
        const created = mutateLocalDataset((prev) => {
          const nowIso = new Date().toISOString();
          const newEvent: Event = {
            id: newEventId,
            name: payload.name,
            description: payload.description,
            status: 'draft',
            check_in_mode: payload.check_in_mode ?? 'open',
            min_stamp_spend_idr: payload.min_stamp_spend_idr,
            admin_void_pin: payload.admin_void_pin,
            cold_bounty_multiplier: payload.cold_bounty_multiplier ?? DEFAULT_COLD_BOUNTY_MULTIPLIER,
            hidden_bounty_bonus_idr: payload.hidden_bounty_bonus_idr ?? DEFAULT_HIDDEN_BOUNTY_BONUS_IDR,
            venue_zones: payload.venue_zones ?? [...DEFAULT_VENUE_ZONES],
            meetup_locations: payload.meetup_locations ?? [...DEFAULT_MEETUP_LOCATIONS],
            event_date: nowIso,
            ...schedule,
            started_at: null,
            ended_at: null,
            created_by: createdByUserId ?? getLocalSessionUserId(),
            created_at: nowIso,
            updated_at: nowIso,
          };
          if (ticketingView) {
            newEvent.ticketing_provider_type = ticketingView.provider_type;
            newEvent.ticketing_enabled = ticketingView.enabled;
          }
          return { next: { ...prev, events: [newEvent, ...prev.events] }, result: { event: newEvent } };
        });
        if (ticketingView) saveDemoTicketingConfig(newEventId, ticketingView);
        return created;
      }
    );
    return { event: normalizeEventMeetupLocations(response.event) };
  },

  /** Edit Event: title, schedule, min spend, entry mode or a new Void PIN. */
  async updateEventDetails(eventId: string, changes: EventChanges): Promise<{ event: Event }> {
    return patchEvent(eventId, changes);
  },

  async updateEventMeetupLocations(eventId: string, meetupLocations: string[]): Promise<{ event: Event }> {
    return patchEvent(eventId, { meetup_locations: meetupLocations });
  },

  /** open: anyone may buy and rank. ticket_required: a ticket check-in comes first. */
  async updateEventCheckInMode(eventId: string, mode: CheckInMode): Promise<{ event: Event }> {
    return patchEvent(eventId, { check_in_mode: mode });
  },

  /** Upload the event's banner, replacing the current one. Resolves to its address. */
  async uploadEventBanner(eventId: string, file: File): Promise<string | null> {
    await checkBannerFile(file);
    const body = new FormData();
    body.append('file', file);
    const { event } = await requestWithFallback<{ event: Event }>(
      bannerPath(eventId),
      { method: 'POST', body },
      async () => {
        refuseDemoInLiveSession();
        return setDemoBanner(eventId, await demoBannerDataUrl(file));
      }
    );
    return event.banner_url ?? null;
  },

  /** Back to the drawn artwork. */
  async removeEventBanner(eventId: string): Promise<void> {
    await requestWithFallback<{ event: Event }>(bannerPath(eventId), { method: 'DELETE' }, () => {
      refuseDemoInLiveSession();
      return setDemoBanner(eventId, null);
    });
  },

  /** Open (active) or close (archived) an event; the first opening posts a welcome. */
  async updateEventStatus(
    eventId: string,
    status: 'active' | 'archived',
    actorUser?: User
  ): Promise<EventStatusResponse> {
    return requestWithFallback<EventStatusResponse>(
      `/api/organizer/events/${encodeURIComponent(eventId)}/status`,
      { method: 'PATCH', body: JSON.stringify({ status }) },
      () =>
        mutateLocalDataset((prev) => {
          const nowIso = new Date().toISOString();
          const { events, updated } = updateEvent(prev, eventId, (item) => ({
            ...item,
            status,
            started_at: status === 'active' ? item.started_at ?? nowIso : item.started_at,
            ended_at: status === 'archived' ? nowIso : item.ended_at,
            updated_at: nowIso,
          }));

          const actor = resolveActor(prev, actorUser);
          const hasAnnouncement = prev.event_chat_messages.some(
            (m) => m.event_id === updated.id && m.message_type === 'admin_announcement'
          );
          const welcome =
            status === 'active' && actor && !hasAnnouncement
              ? adminAnnouncement(
                  updated.id,
                  actor,
                  `Welcome to ${updated.name}! Collect booth stamps (${formatIdr(
                    updated.min_stamp_spend_idr
                  )}+ per booth). The leaderboard ranks everybody by the Rupiah they spent.`,
                  nowIso
                )
              : null;

          return {
            next: { ...prev, events, event_chat_messages: withAnnouncement(prev.event_chat_messages, welcome) },
            result: { event: updated, welcome_announcement: welcome },
          };
        })
    );
  },

  /** Generate random codes for one role, or import a list (duplicates skipped). */
  async createEventTickets(eventId: string, payload: CreateEventTicketsRequest): Promise<{ tickets: TicketUid[] }> {
    return requestWithFallback<{ tickets: TicketUid[] }>(
      `/api/organizer/events/${encodeURIComponent(eventId)}/tickets`,
      { method: 'POST', body: JSON.stringify(payload) },
      () =>
        mutateLocalDataset((prev) => {
          const existingSet = new Set(prev.ticket_uids.map((t) => t.uid_code.toUpperCase()));
          const nowIso = new Date().toISOString();
          const newRows: TicketUid[] = [];
          if (payload.mode === 'generate') {
            const count = Math.max(1, Math.min(MAX_GENERATED_TICKETS, payload.count));
            for (let i = 0; i < count; i++) {
              const code = generateTicketCode(payload.role_type, existingSet);
              newRows.push(newTicketRow(eventId, code, payload.role_type, nowIso));
            }
          } else {
            for (const row of payload.tickets) {
              const code = row.uid_code.trim().toUpperCase();
              if (!code || existingSet.has(code)) continue;
              existingSet.add(code);
              newRows.push(newTicketRow(eventId, code, row.role_type, nowIso));
            }
          }
          return { next: { ...prev, ticket_uids: [...newRows, ...prev.ticket_uids] }, result: { tickets: newRows } };
        })
    );
  },

  // -------------------------------------------------------------------------
  // Bounties
  // -------------------------------------------------------------------------
  async activateColdBounty(eventId: string, payload: ColdBountyRequest, actorUser?: User): Promise<ColdBountyResponse> {
    return requestWithFallback<ColdBountyResponse>(
      `/api/organizer/events/${encodeURIComponent(eventId)}/cold-bounty`,
      { method: 'POST', body: JSON.stringify(payload) },
      whileBountiesAreOn(() =>
        mutateLocalDataset((prev) => {
          const durationMinutes = payload.duration_minutes ?? DEFAULT_COLD_BOUNTY_MINUTES;
          const expiresIso = new Date(Date.now() + durationMinutes * 60_000).toISOString();
          const excluded = organizerBoothIds(prev, eventId);
          const targetSet = new Set(payload.tenant_event_ids.filter((id) => !excluded.has(id)));
          const updatedBooths: TenantEvent[] = [];
          const tenant_events = prev.tenant_events.map((te) => {
            if (!targetSet.has(te.id) || te.event_id !== eventId) return te;
            const nextBooth: TenantEvent = {
              ...te,
              is_cold_bounty: true,
              cold_bounty_expires_at: expiresIso,
              cold_bounty_multiplier: payload.multiplier,
            };
            updatedBooths.push(nextBooth);
            return nextBooth;
          });
          if (updatedBooths.length === 0) {
            throw new ApiHttpError('No matching booths found for cold-booth bounty.', 404);
          }

          const boothMap = buildBoothMap({ tenants: prev.tenants, tenant_events });
          const boostedNames = updatedBooths
            .map((b) => `${b.booth_number} ${boothMap.get(b.id)?.brand_name ?? 'Booth'}`)
            .sort();
          const actor = resolveActor(prev, actorUser);
          const announcement = actor
            ? adminAnnouncement(
                eventId,
                actor,
                `GOLD COLD-BOOTH BOUNTY LIVE (${durationMinutes}m): ${boostedNames.join(
                  ', '
                )} ${boostedNames.length > 1 ? 'are' : 'is'} in the spotlight. Stop by!`,
                new Date().toISOString()
              )
            : null;

          return {
            next: {
              ...prev,
              tenant_events,
              event_chat_messages: withAnnouncement(prev.event_chat_messages, announcement),
            },
            result: { tenant_events: updatedBooths, announcement },
          };
        })
      )
    );
  },

  async clearColdBounty(eventId: string, tenantEventId: string): Promise<{ tenant_event: TenantEvent }> {
    return requestWithFallback<{ tenant_event: TenantEvent }>(
      `/api/organizer/events/${encodeURIComponent(eventId)}/cold-bounty/${encodeURIComponent(tenantEventId)}`,
      { method: 'DELETE' },
      whileBountiesAreOn(() =>
        mutateLocalDataset((prev) => {
          const booth = prev.tenant_events.find((te) => te.id === tenantEventId && te.event_id === eventId);
          if (!booth) throw new ApiHttpError(BOOTH_NOT_FOUND_MESSAGE, 404);
          const updated: TenantEvent = { ...booth, is_cold_bounty: false, cold_bounty_expires_at: null };
          return {
            next: { ...prev, tenant_events: upsertById(prev.tenant_events, updated) },
            result: { tenant_event: updated },
          };
        })
      )
    );
  },

  async toggleHiddenBounty(tenantEventId: string, isHiddenBounty: boolean): Promise<{ tenant_event: TenantEvent }> {
    return requestWithFallback<{ tenant_event: TenantEvent }>(
      `/api/organizer/booths/${encodeURIComponent(tenantEventId)}/hidden-bounty`,
      { method: 'PATCH', body: JSON.stringify({ is_hidden_bounty: isHiddenBounty }) },
      whileBountiesAreOn(() =>
        mutateLocalDataset((prev) => {
          const booth = prev.tenant_events.find((te) => te.id === tenantEventId);
          if (!booth) throw new ApiHttpError(BOOTH_NOT_FOUND_MESSAGE, 404);
          if (isHiddenBounty && organizerBoothIds(prev, booth.event_id).has(booth.id)) {
            throw new ApiHttpError('Organizer booths cannot hold a hidden bounty.', 400);
          }
          const updated: TenantEvent = { ...booth, is_hidden_bounty: isHiddenBounty };
          return {
            next: { ...prev, tenant_events: upsertById(prev.tenant_events, updated) },
            result: { tenant_event: updated },
          };
        })
      )
    );
  },

  /** About half the booths (3 to 5) unless a count is given; organizer booths never qualify. */
  async rotateHiddenBounties(eventId: string, count?: number): Promise<{ tenant_events: TenantEvent[] }> {
    return requestWithFallback<{ tenant_events: TenantEvent[] }>(
      `/api/organizer/events/${encodeURIComponent(eventId)}/hidden-bounty/rotate`,
      { method: 'POST', body: JSON.stringify({ count }) },
      whileBountiesAreOn(() =>
        mutateLocalDataset((prev) => {
          const excluded = organizerBoothIds(prev, eventId);
          const eventBooths = prev.tenant_events.filter((te) => te.event_id === eventId && !excluded.has(te.id));
          const targetCount = Math.min(
            eventBooths.length,
            count ?? Math.max(3, Math.min(5, Math.ceil(eventBooths.length / 2)))
          );
          const shuffled = [...eventBooths].sort(() => Math.random() - 0.5);
          const chosenIds = new Set(shuffled.slice(0, targetCount).map((b) => b.id));

          const updatedEventBooths: TenantEvent[] = [];
          const tenant_events = prev.tenant_events.map((te) => {
            if (te.event_id !== eventId) return te;
            const nextBooth = { ...te, is_hidden_bounty: chosenIds.has(te.id) };
            updatedEventBooths.push(nextBooth);
            return nextBooth;
          });
          return { next: { ...prev, tenant_events }, result: { tenant_events: updatedEventBooths } };
        })
      )
    );
  },
};
