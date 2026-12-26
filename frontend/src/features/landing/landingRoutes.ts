// ============================================================================
// Phase 16: public landing homepage routing helpers (pure, unit-tested).
// ============================================================================

import { authPathFor } from '../sales/walkUp';

export const LANDING_PATH = '/';
export const AUTH_PATH = '/auth';
/** "Get Started" / "Set Up Your Booth": opens /auth on the Create Account tab. */
export const AUTH_REGISTER_PATH = '/auth?mode=register';
export const EVENT_HUB_PATH = '/events';

export type AuthMode = 'login' | 'register';

/** Initial /auth tab from its query string (?mode=register), defaulting to Sign In. */
export function authModeFromSearch(search: URLSearchParams | string): AuthMode {
  const params = typeof search === 'string' ? new URLSearchParams(search) : search;
  return params.get('mode')?.trim().toLowerCase() === 'register' ? 'register' : 'login';
}

export interface NavCta {
  label: string;
  /** Shorter label for the < md navbar. */
  shortLabel: string;
  to: string;
}

/** Top-right navbar button: Login / Register for visitors, Open Event Hub once signed in. */
export function landingNavCta(signedIn: boolean): NavCta {
  return signedIn
    ? { label: 'Open Event Hub', shortLabel: 'Event Hub', to: EVENT_HUB_PATH }
    : { label: 'LOGIN / REGISTER', shortLabel: 'Login', to: AUTH_PATH };
}

/** Where a public event card leads: the Event Hub when signed in, else sign-in (then back to it). */
export function publicEventDestination(eventId: string, signedIn: boolean): string {
  const hub = `/event/${encodeURIComponent(eventId)}`;
  return signedIn ? hub : authPathFor(hub);
}

/** The event ranking anybody may open. */
export function publicLeaderboardPath(eventId: string): string {
  return `/events/${encodeURIComponent(eventId)}/leaderboard`;
}

/** In-page sections of the landing homepage (navbar anchors). */
export const LANDING_SECTIONS = [
  { id: 'how-it-works', label: 'How It Works' },
  { id: 'for-booths', label: 'For Booths' },
  { id: 'live-events', label: 'Live Events' },
] as const;

export type LandingSectionId = (typeof LANDING_SECTIONS)[number]['id'];
