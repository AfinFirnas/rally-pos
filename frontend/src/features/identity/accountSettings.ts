/**
 * Phase 5 account & privacy rules, mirrored from backend/app/account.py so the
 * Settings modal can validate before calling the API and Demo Mode behaves the
 * same as the server.
 */
import type { User, UserRecord } from '../../types/types';

export const DISPLAY_NAME_MIN_LENGTH = 2;
export const DISPLAY_NAME_MAX_LENGTH = 32;
export const NEW_PASSWORD_MIN_LENGTH = 8;
export const NEW_PASSWORD_MAX_LENGTH = 128;

/** What public leaderboards / TV displays show for users who opted out. */
export const ANONYMOUS_HANDLE = 'Anonymous';
const RESERVED_DISPLAY_NAMES = new Set(['anonymous']);

const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

/** Trim + collapse whitespace and validate. Throws Error with a user-facing message. */
export function normalizeDisplayName(raw: string): string {
  const name = raw.replace(/\s+/g, ' ').trim();
  if (CONTROL_CHARS.test(name)) {
    throw new Error('Display name cannot contain control characters.');
  }
  if (name.length < DISPLAY_NAME_MIN_LENGTH || name.length > DISPLAY_NAME_MAX_LENGTH) {
    throw new Error(
      `Display name must be ${DISPLAY_NAME_MIN_LENGTH}-${DISPLAY_NAME_MAX_LENGTH} characters.`
    );
  }
  if (RESERVED_DISPLAY_NAMES.has(name.toLowerCase())) {
    throw new Error(`"${name}" is reserved. Choose a different display name.`);
  }
  return name;
}

/** Phase 14: the server's 409 message (backend/app/account.py DISPLAY_NAME_TAKEN). */
export const DISPLAY_NAME_TAKEN = 'Display name is already taken.';

/** The value idx_users_display_name_lower compares: LOWER(TRIM(username)). */
export function displayNameKey(name: string): string {
  return name.trim().toLowerCase();
}

/** User-facing reason `raw` is not an acceptable display name, or null. */
export function displayNameFormatError(raw: string): string | null {
  try {
    normalizeDisplayName(raw);
    return null;
  } catch (err) {
    return err instanceof Error ? err.message : 'Invalid display name.';
  }
}

export interface DisplayNameAvailability {
  available: boolean;
  reason: string | null;
}

/** Demo Mode twin of GET /api/auth/display-name-available. */
export function localDisplayNameAvailability(
  raw: string,
  users: ReadonlyArray<Pick<UserRecord, 'id' | 'username'>>,
  excludeUserId?: string
): DisplayNameAvailability {
  const formatError = displayNameFormatError(raw);
  if (formatError) return { available: false, reason: formatError };
  const key = displayNameKey(raw);
  const taken = users.some((u) => u.id !== excludeUserId && displayNameKey(u.username) === key);
  return taken ? { available: false, reason: DISPLAY_NAME_TAKEN } : { available: true, reason: null };
}

/** The handle a public leaderboard shows for this user. */
export function leaderboardHandle(
  user: Pick<UserRecord, 'username' | 'anonymous_leaderboard'> | undefined
): string {
  if (!user) return 'Visitor';
  return user.anonymous_leaderboard ? ANONYMOUS_HANDLE : user.username;
}

/** The photo a public leaderboard shows: none for anonymous users (it would identify them). */
export function leaderboardAvatar(
  user: Pick<UserRecord, 'avatar_url' | 'anonymous_leaderboard'> | undefined
): string | null {
  if (!user || user.anonymous_leaderboard) return null;
  return user.avatar_url || null;
}

export function isAnonymousHandle(name: string): boolean {
  return name === ANONYMOUS_HANDLE;
}

/** Google-only accounts have no password; the API marks them has_password: false. */
export function userHasPassword(user: Pick<User, 'has_password'> | null | undefined): boolean {
  return user?.has_password !== false;
}

/** The server's rules for a new password (register, change, reset). Error message or null. */
export function newPasswordError(password: string): string | null {
  if (password.length < NEW_PASSWORD_MIN_LENGTH) {
    return `New password must be at least ${NEW_PASSWORD_MIN_LENGTH} characters.`;
  }
  if (password.length > NEW_PASSWORD_MAX_LENGTH) {
    return `New password must be at most ${NEW_PASSWORD_MAX_LENGTH} characters.`;
  }
  return password.trim() ? null : 'New password cannot be only spaces.';
}

/** Client-side check for the Change Password form. Returns an error message or null. */
export function validatePasswordChange(
  currentPassword: string,
  newPassword: string,
  confirmPassword: string
): string | null {
  if (!currentPassword) return 'Enter your current password.';
  const problem = newPasswordError(newPassword);
  if (problem) return problem;
  if (newPassword === currentPassword) {
    return 'New password must be different from your current password.';
  }
  if (newPassword !== confirmPassword) return 'New passwords do not match.';
  return null;
}
