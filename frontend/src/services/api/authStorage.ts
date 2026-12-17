// ============================================================================
// Where the browser keeps the session: the backend JWT and, in Demo Mode,
// the signed-in local user id. Both live in localStorage.
// ============================================================================

const AUTH_TOKEN_KEY = 'rallypos_auth_token_v1';
const DEMO_SESSION_USER_ID_KEY = 'rallypos_demo_session_user_id_v1';

function readKey(key: string): string | null {
  if (typeof window === 'undefined') return null;
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

function writeKey(key: string, value: string | null): void {
  if (typeof window === 'undefined') return;
  try {
    if (value) {
      window.localStorage.setItem(key, value);
    } else {
      window.localStorage.removeItem(key);
    }
  } catch {
    // Ignore storage quota exceptions
  }
}

export function getAuthToken(): string | null {
  return readKey(AUTH_TOKEN_KEY);
}

export function setAuthToken(token: string | null): void {
  writeKey(AUTH_TOKEN_KEY, token);
}

export function getLocalSessionUserId(): string | null {
  return readKey(DEMO_SESSION_USER_ID_KEY);
}

export function setLocalSessionUserId(userId: string | null): void {
  writeKey(DEMO_SESSION_USER_ID_KEY, userId);
}

/** Remember a fresh session (backend token + user id for Demo Mode). */
export function storeSession(session: { token: string; user: { id: string } }): void {
  setAuthToken(session.token);
  setLocalSessionUserId(session.user.id);
}

export function clearSession(): void {
  setAuthToken(null);
  setLocalSessionUserId(null);
}

/** The Demo Mode user a local mutation acts for; throws when nobody is signed in. */
export function resolveCurrentLocalUserId(explicitUserId?: string): string {
  const id = explicitUserId ?? getLocalSessionUserId();
  if (!id) {
    throw new Error('Authentication required. Please sign in first.');
  }
  return id;
}
