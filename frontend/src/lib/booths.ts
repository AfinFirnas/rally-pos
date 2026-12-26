// ============================================================================
// BOOTH READ MODELS
// A booth is a tenant_events row (per-event participation) joined with its
// global brand (tenants). Most UI wants both, so these helpers build EventBooth.
// ============================================================================

import type { DemoSeedDataset, EventBooth, Tenant, TenantEvent, User } from '../types/types';
import { hasRole } from '../features/identity/roles';
import { withoutDisabledBounties } from './bounties';

type BoothSource = Pick<DemoSeedDataset, 'tenants' | 'tenant_events'>;

export function resolveStampImageUrl(
  booth: Pick<TenantEvent, 'stamp_image_url'>,
  brand: Pick<Tenant, 'default_stamp_image_url'> | null | undefined
): string {
  return booth.stamp_image_url || brand?.default_stamp_image_url || '';
}

export function toEventBooth(booth: TenantEvent, brand: Tenant | null | undefined): EventBooth {
  return {
    ...withoutDisabledBounties(booth),
    owner_user_id: brand?.owner_user_id ?? '',
    brand_name: brand?.brand_name ?? 'Unknown Booth',
    description: brand?.description ?? '',
    social_handle: brand?.social_handle?.trim() || null,
    resolved_stamp_image_url: resolveStampImageUrl(booth, brand),
  };
}

/** Every booth (optionally of one event) joined with its brand. */
export function buildEventBooths(source: BoothSource, eventId?: string): EventBooth[] {
  const brands = new Map(source.tenants.map((t) => [t.id, t]));
  return source.tenant_events
    .filter((te) => eventId === undefined || te.event_id === eventId)
    .map((te) => toEventBooth(te, brands.get(te.tenant_id)));
}

/** Lookup map tenant_events.id -> EventBooth. */
export function buildBoothMap(source: BoothSource): Map<string, EventBooth> {
  return new Map(buildEventBooths(source).map((b) => [b.id, b]));
}

export function findBoothById(source: BoothSource, tenantEventId: string): EventBooth | null {
  const booth = source.tenant_events.find((te) => te.id === tenantEventId);
  if (!booth) return null;
  return toEventBooth(booth, source.tenants.find((t) => t.id === booth.tenant_id));
}

/** The user's booth at an event (via brand ownership), if any. */
export function findUserBooth(
  source: BoothSource,
  eventId: string,
  userId: string
): EventBooth | null {
  const brandIds = new Set(
    source.tenants.filter((t) => t.owner_user_id === userId).map((t) => t.id)
  );
  const booth = source.tenant_events.find(
    (te) => te.event_id === eventId && brandIds.has(te.tenant_id)
  );
  if (!booth) return null;
  return toEventBooth(booth, source.tenants.find((t) => t.id === booth.tenant_id));
}

/** The user's brands, most recently updated first (the one reused for new events). */
export function findUserBrands(source: Pick<DemoSeedDataset, 'tenants'>, userId: string): Tenant[] {
  return source.tenants
    .filter((t) => t.owner_user_id === userId)
    .sort(
      (a, b) =>
        Date.parse(b.updated_at) - Date.parse(a.updated_at) ||
        Date.parse(b.created_at) - Date.parse(a.created_at)
    );
}

/** Replace one row by id (immutable helper for dataset updaters). */
export function upsertById<T extends { id: string }>(rows: readonly T[], row: T): T[] {
  return rows.some((r) => r.id === row.id)
    ? rows.map((r) => (r.id === row.id ? row : r))
    : [...rows, row];
}

/**
 * True for an organizer's own booth (e.g. "E-00 Event HQ Organizer"): its
 * brand owner holds the organizer role globally or for that event. Such booths
 * are never targets of floor-traffic boosts or hidden bounties (mirrors
 * ORGANIZER_OWNED_BOOTH_PREDICATE in backend app/roles.py).
 */
export function isOrganizerOwnedBooth(
  booth: Pick<TenantEvent, 'tenant_id' | 'event_id'>,
  tenants: readonly Pick<Tenant, 'id' | 'owner_user_id'>[],
  usersById: ReadonlyMap<string, Pick<User, 'roles' | 'event_roles'>>
): boolean {
  const ownerId = tenants.find((t) => t.id === booth.tenant_id)?.owner_user_id;
  const owner = ownerId ? usersById.get(ownerId) : undefined;
  return hasRole(owner, 'organizer', booth.event_id);
}
