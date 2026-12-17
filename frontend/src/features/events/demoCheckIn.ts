/**
 * Demo Mode mirror of the backend check-in (backend/app/events/check_in.py).
 *
 * Pure functions over the local dataset: each returns the next dataset and
 * the response, and throws the same messages / status codes as the API.
 */
import { BUYER, grantRole, MERCHANT, STAFF, TICKET_CLAIMABLE_ROLES, toUserRecord } from '../identity/roles';
import { findUserBrands } from '../../lib/booths';
import { generateCryptographicQrCode } from '../sales/ledgerEngine';
import { ApiHttpError } from '../../services/api/http';
import { createUuid, hydrateUser } from '../../services/api/localStore';
import { assertTicketAllowed, demoEnabledTicketingConfig, demoTicketLookup, withHolderSnapshot } from './demoTicketing';
import {
  boothNumberTakenMessage,
  SELECTED_EVENT_NOT_FOUND_MESSAGE,
  type CheckInRequest,
  type CheckInResponse,
} from './eventContracts';
import {
  EXTERNAL_TICKET_TAKEN_MESSAGE,
  loadDemoTicketingStore,
  maskTicketCode,
  saveDemoTicketingStore,
  type TicketingConfigView,
} from './ticketVerification';
import type {
  DemoSeedDataset,
  Event,
  EventParticipant,
  Stamp,
  Tenant,
  TenantEvent,
  TicketUid,
  UserRecord,
  UserTypeCode,
} from '../../types/types';

type DemoMutation<T> = { next: DemoSeedDataset; result: T };

// ---------------------------------------------------------------------------
// Building blocks
// ---------------------------------------------------------------------------
function findPass(ds: DemoSeedDataset, eventId: string, userId: string): EventParticipant | null {
  return ds.event_participants.find((p) => p.event_id === eventId && p.user_id === userId) ?? null;
}

function newPass(ds: DemoSeedDataset, eventId: string, userId: string, nowIso: string): EventParticipant {
  const existingCodes = new Set(ds.event_participants.filter((p) => p.event_id === eventId).map((p) => p.qr_code));
  return {
    id: createUuid(),
    event_id: eventId,
    user_id: userId,
    qr_code: generateCryptographicQrCode(existingCodes),
    actual_spent_idr: 0,
    leaderboard_idr: 0,
    streak_expires_at: null,
    created_at: nowIso,
    updated_at: nowIso,
  };
}

/** The pass's Stamp #1, created when missing. */
function checkInStampFor(ds: DemoSeedDataset, participant: EventParticipant, nowIso: string): Stamp {
  return (
    ds.stamps.find(
      (s) => s.event_id === participant.event_id && s.participant_id === participant.id && s.stamp_type === 'checkin'
    ) ?? {
      id: createUuid(),
      event_id: participant.event_id,
      participant_id: participant.id,
      tenant_event_id: null,
      stamp_type: 'checkin',
      unlocked_at: nowIso,
    }
  );
}

function withStamp(stamps: Stamp[], stamp: Stamp): Stamp[] {
  return stamps.some((s) => s.id === stamp.id) ? stamps : [...stamps, stamp];
}

/** Distinct events the user joined (as a visitor or with a booth), plus this one. */
function joinedEventsCount(ds: DemoSeedDataset, userId: string, eventId: string): number {
  const brandIds = new Set(findUserBrands(ds, userId).map((b) => b.id));
  return new Set([
    ...ds.event_participants.filter((p) => p.user_id === userId).map((p) => p.event_id),
    ...ds.tenant_events.filter((te) => brandIds.has(te.tenant_id)).map((te) => te.event_id),
    eventId,
  ]).size;
}

function nextBoothNumber(taken: Set<string>): string {
  let idx = taken.size + 1;
  while (taken.has(`E-${String(idx).padStart(2, '0')}`)) idx += 1;
  return `E-${String(idx).padStart(2, '0')}`;
}

function pickBoothNumber(ds: DemoSeedDataset, eventId: string, requested: string | undefined): string {
  const taken = new Set(
    ds.tenant_events.filter((te) => te.event_id === eventId).map((te) => te.booth_number.toUpperCase())
  );
  const clean = requested?.trim().toUpperCase() ?? '';
  if (clean && taken.has(clean)) {
    // Same contract as the backend's 409 Conflict.
    throw new ApiHttpError(boothNumberTakenMessage(clean), 409);
  }
  return clean || nextBoothNumber(taken);
}

/** The caller's global brand for a new booth, created only if they have none. */
function resolveBrand(
  ownedBrands: Tenant[],
  user: UserRecord,
  payload: CheckInRequest,
  nowIso: string
): { brand: Tenant; isNew: boolean } {
  if (payload.tenant_id) {
    const brand = ownedBrands.find((b) => b.id === payload.tenant_id);
    if (!brand) throw new ApiHttpError('That brand was not found on your account.', 404);
    return { brand, isNew: false };
  }
  if (ownedBrands.length > 0) {
    // Returning merchant: reuse the most recently active brand + its menu.
    return { brand: ownedBrands[0], isNew: false };
  }
  const brandName = payload.brand_name?.trim() || `${user.username}'s Booth`;
  if (brandName.length < 2) {
    throw new ApiHttpError('Brand name must be at least 2 characters.', 422);
  }
  return {
    brand: {
      id: createUuid(),
      owner_user_id: user.id,
      brand_name: brandName,
      description: payload.brand_description?.trim() || 'Independent creator booth at the event.',
      default_stamp_image_url: null,
      created_at: nowIso,
      updated_at: nowIso,
    },
    isNew: true,
  };
}

function newBooth(event: Event, brand: Tenant, boothNumber: string, nowIso: string): TenantEvent {
  return {
    id: createUuid(),
    tenant_id: brand.id,
    event_id: event.id,
    booth_number: boothNumber,
    stamp_image_url: null,
    event_sales_idr: 0,
    unique_stamps_count: 0,
    total_buyers: 0,
    is_cold_bounty: false,
    cold_bounty_expires_at: null,
    cold_bounty_multiplier: null,
    is_hidden_bounty: false,
    hidden_bounty_bonus_idr: event.hidden_bounty_bonus_idr,
    created_at: nowIso,
    updated_at: nowIso,
  };
}

/** Idempotent grants: merchant access is global; staff tickets grant this event only. */
function grantTicketRoles(
  assignments: DemoSeedDataset['user_role_assignments'],
  userId: string,
  ticketRole: UserTypeCode,
  eventId: string,
  nowIso: string
): DemoSeedDataset['user_role_assignments'] {
  const grant = (current: DemoSeedDataset['user_role_assignments'], role: UserTypeCode, scoped: string | null = null) =>
    grantRole(current, { userId, role, eventId: scoped, createdAt: nowIso, createId: createUuid });
  let next = grant(assignments, BUYER);
  if (ticketRole === MERCHANT) next = grant(next, MERCHANT);
  if (ticketRole === STAFF) next = grant(next, STAFF, eventId);
  return next;
}

// ---------------------------------------------------------------------------
// Event Ticket Code check-in
// ---------------------------------------------------------------------------
function findClaimableTicket(ds: DemoSeedDataset, eventId: string, code: string, userId: string): TicketUid | null {
  const ticket = ds.ticket_uids.find((t) => t.event_id === eventId && t.uid_code.toUpperCase() === code);
  if (!ticket) return null;
  if (!TICKET_CLAIMABLE_ROLES.has(ticket.role_type)) {
    throw new ApiHttpError(
      'This Event Ticket Code cannot be claimed at check-in. Ask the organizer for access.',
      403
    );
  }
  if (ticket.claimed_by_user_id && ticket.claimed_by_user_id !== userId) {
    throw new Error('This Event Ticket Code has already been claimed by another attendee.');
  }
  return ticket;
}

export function demoCheckIn(
  prev: DemoSeedDataset,
  args: { eventId: string; code: string; userId: string; payload: CheckInRequest }
): DemoMutation<CheckInResponse> {
  const { eventId, code, payload } = args;
  const currentUser = prev.users.find((u) => u.id === args.userId);
  if (!currentUser) throw new Error('Please sign in before joining an event.');
  if (!code) throw new Error('Please enter your Event Ticket Code.');

  const event = prev.events.find((e) => e.id === eventId);
  if (!event) throw new Error(SELECTED_EVENT_NOT_FOUND_MESSAGE);
  if (event.status !== 'active') throw new Error('Only active events accept new Event Ticket Code check-ins.');

  const ticket = findClaimableTicket(prev, eventId, code, currentUser.id);
  if (!ticket) {
    const ticketing = demoEnabledTicketingConfig(eventId);
    if (ticketing) return demoExternalCheckIn(prev, event, currentUser, code, ticketing);
    throw new Error(`Event Ticket Code "${code}" is invalid for ${event.name}.`);
  }

  const nowIso = new Date().toISOString();
  const existingPass = findPass(prev, eventId, currentUser.id);
  const participant = existingPass ?? newPass(prev, eventId, currentUser.id, nowIso);
  const checkInStamp = checkInStampFor(prev, participant, nowIso);

  // Merchant ticket: register this event's booth for the user's global brand.
  const ownedBrands = findUserBrands(prev, currentUser.id);
  const ownedBrandIds = new Set(ownedBrands.map((b) => b.id));
  let tenantEvent = prev.tenant_events.find((te) => te.event_id === eventId && ownedBrandIds.has(te.tenant_id)) ?? null;
  let brand = tenantEvent ? prev.tenants.find((t) => t.id === tenantEvent?.tenant_id) ?? null : null;
  let isNewBrand = false;
  const isNewTenantEvent = ticket.role_type === MERCHANT && !tenantEvent;
  if (isNewTenantEvent) {
    const boothNumber = pickBoothNumber(prev, eventId, payload.booth_number);
    const resolved = resolveBrand(ownedBrands, currentUser, payload, nowIso);
    brand = resolved.brand;
    isNewBrand = resolved.isNew;
    tenantEvent = newBooth(event, brand, boothNumber, nowIso);
  }

  const claimedTicket: TicketUid = {
    ...ticket,
    claimed_by_user_id: currentUser.id,
    claimed_at: ticket.claimed_at ?? nowIso,
  };
  const updatedUser: UserRecord = {
    ...toUserRecord(currentUser),
    active_view_mode: ticket.role_type === MERCHANT ? 'merchant' : currentUser.active_view_mode,
    events_count: joinedEventsCount(prev, currentUser.id, eventId),
    updated_at: nowIso,
  };

  const next: DemoSeedDataset = {
    ...prev,
    ticket_uids: prev.ticket_uids.map((t) => (t.id === ticket.id ? claimedTicket : t)),
    event_participants: existingPass ? prev.event_participants : [...prev.event_participants, participant],
    stamps: withStamp(prev.stamps, checkInStamp),
    tenants: isNewBrand && brand ? [...prev.tenants, brand] : prev.tenants,
    tenant_events: isNewTenantEvent && tenantEvent ? [...prev.tenant_events, tenantEvent] : prev.tenant_events,
    users: prev.users.map((u) => (u.id === currentUser.id ? updatedUser : u)),
    user_role_assignments: grantTicketRoles(prev.user_role_assignments, currentUser.id, ticket.role_type, eventId, nowIso),
  };

  return {
    next,
    result: {
      event,
      role_type: ticket.role_type,
      participant,
      tenant: brand,
      tenant_event: tenantEvent,
      is_new_brand: isNewBrand,
      check_in_stamp: checkInStamp,
      ticket_uid: claimedTicket,
      user: hydrateUser(next, updatedUser),
      is_new_join: !existingPass || isNewTenantEvent,
    },
  };
}

// ---------------------------------------------------------------------------
// External (3rd-party) ticket check-in
// ---------------------------------------------------------------------------
/** Phase 12 Demo Mode mirror of the backend's external-ticket check-in. */
function demoExternalCheckIn(
  prev: DemoSeedDataset,
  event: Event,
  currentUser: UserRecord,
  code: string,
  config: TicketingConfigView
): DemoMutation<CheckInResponse> {
  const existing = findPass(prev, event.id, currentUser.id);
  const takenBy = Object.entries(loadDemoTicketingStore().external_codes).find(
    ([pid, c]) =>
      c === code && pid !== existing?.id && prev.event_participants.some((p) => p.id === pid && p.event_id === event.id)
  );
  if (takenBy) throw new ApiHttpError(EXTERNAL_TICKET_TAKEN_MESSAGE, 409);

  const { result, verification } = demoTicketLookup({
    eventId: event.id,
    code,
    source: 'event_check_in',
    participant: existing,
    config,
  });
  assertTicketAllowed(result, verification);

  const nowIso = verification.checked_at;
  const base = existing ?? newPass(prev, event.id, currentUser.id, nowIso);
  const participant: EventParticipant = {
    ...withHolderSnapshot(base, result, nowIso),
    external_ticket_masked: maskTicketCode(code),
    updated_at: nowIso,
  };
  const stamp = checkInStampFor(prev, participant, nowIso);
  const store = loadDemoTicketingStore();
  saveDemoTicketingStore({ ...store, external_codes: { ...store.external_codes, [participant.id]: code } });

  const updatedUser: UserRecord = {
    ...currentUser,
    events_count: joinedEventsCount(prev, currentUser.id, event.id),
    updated_at: nowIso,
  };
  const next: DemoSeedDataset = {
    ...prev,
    event_participants: existing
      ? prev.event_participants.map((p) => (p.id === participant.id ? participant : p))
      : [...prev.event_participants, participant],
    stamps: withStamp(prev.stamps, stamp),
    users: prev.users.map((u) => (u.id === currentUser.id ? updatedUser : u)),
    user_role_assignments: grantRole(prev.user_role_assignments, {
      userId: currentUser.id,
      role: BUYER,
      eventId: null,
      createdAt: nowIso,
      createId: createUuid,
    }),
  };
  return {
    next,
    result: {
      event,
      role_type: BUYER,
      participant,
      tenant: null,
      tenant_event: null,
      is_new_brand: false,
      check_in_stamp: stamp,
      user: hydrateUser(next, updatedUser),
      is_new_join: !existing,
    },
  };
}
