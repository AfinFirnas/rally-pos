// ============================================================================
// PHASE 2 ROLE MODEL (mirrors backend app/roles.py)
//
// Roles come from user_role_assignments: event_id null = global role, set =
// that event only (e.g. event staff). A global role covers every event.
// ============================================================================

import { demoUserQrCode } from '../events/attendance';
import type {
  EventRole,
  User,
  UserRecord,
  UserRoleAssignment,
  UserType,
  UserTypeCode,
} from '../../types/types';

export const BUYER: UserTypeCode = 'buyer';
export const MERCHANT: UserTypeCode = 'merchant';
export const ORGANIZER: UserTypeCode = 'organizer';
export const STAFF: UserTypeCode = 'staff';

export const SYSTEM_USER_TYPE_CODES: readonly UserTypeCode[] = [BUYER, MERCHANT, ORGANIZER, STAFF];

/** Ticket roles that check-in may grant. Organizer access is never ticket-claimable. */
export const TICKET_CLAIMABLE_ROLES: ReadonlySet<string> = new Set([BUYER, MERCHANT, STAFF]);

/** Same rows the backend's schema.sql / migration 002 seed. */
export function buildSystemUserTypes(createdAt: string): UserType[] {
  return [
    {
      code: BUYER,
      display_name: 'Buyer',
      description: 'Event attendee: collects stamps and buys from booths.',
      is_system: true,
      created_at: createdAt,
    },
    {
      code: MERCHANT,
      display_name: 'Merchant',
      description: 'Booth operator: runs a brand and its POS terminal.',
      is_system: true,
      created_at: createdAt,
    },
    {
      code: ORGANIZER,
      display_name: 'Organizer',
      description: 'Event organizer: full Command Center access.',
      is_system: true,
      created_at: createdAt,
    },
    {
      code: STAFF,
      display_name: 'Staff',
      description: 'Event crew: scoped to the events they are assigned to.',
      is_system: true,
      created_at: createdAt,
    },
  ];
}

const ROLE_RANK = new Map<string, number>(SYSTEM_USER_TYPE_CODES.map((c, i) => [c, i]));
const rankOf = (code: string) => ROLE_RANK.get(code) ?? ROLE_RANK.size;

/** De-duplicated roles in a stable order (system roles first, then A-Z). */
export function sortRoles<T extends string>(codes: Iterable<T>): T[] {
  return [...new Set(codes)].sort((a, b) => rankOf(a) - rankOf(b) || a.localeCompare(b));
}

type RoleBearer = Pick<User, 'roles'> & Partial<Pick<User, 'event_roles'>>;

/** True if the user holds `role` globally, or for `eventId` when given. */
export function hasRole(
  user: RoleBearer | null | undefined,
  role: UserTypeCode,
  eventId?: string | null
): boolean {
  if (!user || !Array.isArray(user.roles)) return false;
  if (user.roles.includes(role)) return true;
  if (!eventId) return false;
  return (user.event_roles ?? []).some((r) => r.event_id === eventId && r.role === role);
}

export const isMerchant = (user: RoleBearer | null | undefined): boolean => hasRole(user, MERCHANT);
export const isOrganizer = (user: RoleBearer | null | undefined): boolean =>
  hasRole(user, ORGANIZER);

/**
 * Whether booth tools (the POS terminal and its preferences) apply to this
 * user: a global merchant or organizer role (organizers pass the backend's
 * require_booth guard), staff globally or for any event, or an owned brand /
 * booth. Attendee-only accounts get false.
 */
export function hasBoothAccess(
  user: RoleBearer | null | undefined,
  ownsBoothOrBrand = false
): boolean {
  if (!user) return false;
  if (ownsBoothOrBrand) return true;
  if (isMerchant(user) || isOrganizer(user) || hasRole(user, STAFF)) return true;
  return (user.event_roles ?? []).some((r) => r.role === STAFF || r.role === MERCHANT);
}

/** Hydrate a stored user row with its roles (Demo Mode equivalent of attach_roles). */
export function toApiUser(
  record: UserRecord,
  assignments: readonly UserRoleAssignment[]
): User {
  const mine = assignments.filter((a) => a.user_id === record.id);
  const eventRoles: EventRole[] = mine
    .filter((a) => a.event_id !== null)
    .map((a) => ({ event_id: a.event_id as string, role: a.user_type_code }))
    .sort(
      (a, b) =>
        a.event_id.localeCompare(b.event_id) ||
        rankOf(a.role) - rankOf(b.role) ||
        a.role.localeCompare(b.role)
    );
  // Strip any stray role fields a caller may have spread onto the record.
  const {
    roles: _roles,
    event_roles: _eventRoles,
    ...row
  } = record as UserRecord & Partial<Pick<User, 'roles' | 'event_roles'>>;
  // Phase 15: Demo Mode mirror of the API's derived flags for SSO accounts.
  const externalOnly = typeof row.password_hash === 'string' && /^(OAUTH_|GOOGLE_)/.test(row.password_hash);
  return {
    ...row,
    user_qr_code: row.user_qr_code || demoUserQrCode(row.id),
    ...(externalOnly ? { has_password: false } : {}),
    ...(row.kyuucon_sub ? { kyuucon_linked: true } : {}),
    roles: sortRoles(mine.filter((a) => a.event_id === null).map((a) => a.user_type_code)),
    event_roles: eventRoles,
  };
}

/** Strip API-only role fields before storing a user row in the Demo dataset. */
export function toUserRecord(user: UserRecord | User): UserRecord {
  const { roles: _roles, event_roles: _eventRoles, ...row } = user as User;
  return row;
}

/**
 * Idempotent grant (Demo Mode equivalent of grant_role). Returns the same
 * array instance when the assignment already exists.
 */
export function grantRole(
  assignments: UserRoleAssignment[],
  grant: {
    userId: string;
    role: UserTypeCode;
    eventId?: string | null;
    grantedByUserId?: string | null;
    createdAt: string;
    createId: () => string;
  }
): UserRoleAssignment[] {
  const eventId = grant.eventId ?? null;
  const exists = assignments.some(
    (a) => a.user_id === grant.userId && a.user_type_code === grant.role && a.event_id === eventId
  );
  if (exists) return assignments;
  return [
    ...assignments,
    {
      id: grant.createId(),
      user_id: grant.userId,
      user_type_code: grant.role,
      event_id: eventId,
      granted_by_user_id: grant.grantedByUserId ?? null,
      created_at: grant.createdAt,
    },
  ];
}

/** Human label for a role code ("organizer" -> "Organizer"). */
export function roleLabel(code: string): string {
  return code.charAt(0).toUpperCase() + code.slice(1);
}
