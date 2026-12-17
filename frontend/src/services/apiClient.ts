import { computeLeaderboardStanding } from '../features/sales/ledgerEngine';
import { leaderboardAvatar, leaderboardHandle } from '../features/identity/accountSettings';
import {
  MEETUP_DURATION_DEFAULT_MINUTES,
  canCloseMeetup,
  clampMeetupDuration,
  computeMeetupExpiresAt,
  getMeetupStatus,
} from '../lib/meetupTimers';
import { SseParser, toLiveEvent, type LiveEvent } from '../lib/liveEvents';
import { isOrganizer } from '../features/identity/roles';
import { resetDemoTicketingStore } from '../features/events/ticketVerification';
import { eventsApi } from '../features/events/eventsApi';
import { organizerApi } from '../features/events/organizerApi';
import { ticketingApi } from '../features/events/ticketingApi';
import { identityApi } from '../features/identity/identityApi';
import { claimsApi } from '../features/sales/claimsApi';
import { ledgerApi } from '../features/sales/ledgerApi';
import { posApi } from '../features/sales/posApi';
import { tenantApi } from '../features/sales/tenantApi';
import { publishDemoLiveEvent } from './api/demoLiveEvents';
import {
  clearSession,
  getAuthToken,
  resolveCurrentLocalUserId,
} from './api/authStorage';
import {
  API_BASE_URL,
  ApiHttpError,
  isFallbackActive,
  isRemoteApiConfigured,
  requestWithFallback,
} from './api/http';
import {
  cloneSeedDataset,
  createUuid,
  hydrateUser,
  loadLocalDataset,
  mutateLocalDataset,
  saveLocalDataset,
} from './api/localStore';
import type {
  ChatMessageType,
  ChatSenderRole,
  EventChatMessage,
  LeaderboardEntry,
  User,
} from '../types/types';

// ============================================================================
// CONFIGURATION & CONSTANTS
// ============================================================================

// The shared HTTP / storage layer and the identity API now live in their own
// modules. Re-exported here so existing imports keep working while the other
// domains move out of this file.
export {
  API_BASE_URL,
  ApiHttpError,
  isOutOfStockError,
  isRemoteApiConfigured,
} from './api/http';
export { getAuthToken, getLocalSessionUserId, setAuthToken, setLocalSessionUserId } from './api/authStorage';
export {
  DEMO_STORE_KEY,
  loadClientDataset,
  loadLocalDataset,
  saveClientDataset,
  saveLocalDataset,
  toClientDataset,
} from './api/localStore';
export {
  DEMO_PASSWORD_CHANGE_MESSAGE,
  type AuthResponse,
  type ChangePasswordRequest,
  type DemoKyuuconSignInResult,
  type DemoPresetRole,
  type UpdateProfileRequest,
} from '../features/identity/identityApi';
export {
  alreadyHasBoothMessage,
  visitorQrNotRegisteredMessage,
  type CheckInRequest,
  type CheckInResponse,
  type EventsBootstrapResponse,
  type LinkBoothRequest,
  type LinkBoothResponse,
  type ParticipantLookupResponse,
} from '../features/events/eventContracts';

// ============================================================================
// API PAYLOAD & RESPONSE CONTRACTS
// ============================================================================

export interface LeaderboardResponse {
  event_id: string;
  entries: LeaderboardEntry[];
}

export interface MeetupsListResponse {
  event_id: string;
  messages: EventChatMessage[];
}

/** POST .../meetups/{id}/close (Phase 14): closing permanently deletes the meetup. */
export interface MeetupDeletedResponse {
  ok: boolean;
  deleted: boolean;
  message_id: string;
  event_id: string;
}

/**
 * Phase 14 Demo Mode twin of the server purge: closed or expired looking_for
 * posts are removed (announcements never expire). Returns the survivors and
 * the removed rows.
 */
export function purgeFinishedMeetups(
  messages: readonly EventChatMessage[],
  nowMs: number,
  eventId?: string
): { kept: EventChatMessage[]; removed: EventChatMessage[] } {
  const kept: EventChatMessage[] = [];
  const removed: EventChatMessage[] = [];
  for (const m of messages) {
    const inScope = eventId === undefined || m.event_id === eventId;
    if (inScope && m.message_type === 'looking_for' && getMeetupStatus(m, nowMs) !== 'active') {
      removed.push(m);
    } else {
      kept.push(m);
    }
  }
  return { kept, removed };
}

export interface CreateMeetupRequest {
  message_type: ChatMessageType;
  announcement_text?: string | null;
  is_pinned?: boolean;
  target_character?: string | null;
  target_location?: string | null;
  target_activity?: string | null;
  sender_role?: ChatSenderRole;
  /** Phase 6 live timer for looking_for posts (5-180, default 30). */
  duration_minutes?: number;
}

// ============================================================================
// STANDALONE REST API CLIENT (WITH AUTOMATIC LOCAL FALLBACK)
// ============================================================================

export const apiClient = {
  ...identityApi,
  ...eventsApi,
  ...organizerApi,
  ...ticketingApi,
  ...tenantApi,
  ...posApi,
  ...claimsApi,
  ...ledgerApi,

  isRemoteConfigured(): boolean {
    return isRemoteApiConfigured;
  },

  isFallbackActive(): boolean {
    return isFallbackActive();
  },

  resetLocalState(): void {
    saveLocalDataset(cloneSeedDataset());
    resetDemoTicketingStore();
    clearSession();
  },

  // --------------------------------------------------------------------------
  // LIVE UPDATES & LEADERBOARD
  // --------------------------------------------------------------------------

  /**
   * Opens the live SSE stream for an event with fetch() so the Bearer token
   * travels in a header (never in the URL). Resolves when the stream ends;
   * rejects on HTTP/network errors. Returns false without connecting in Demo
   * Mode / without a session (nothing to stream).
   */
  async streamEventUpdates(
    eventId: string,
    onEvent: (event: LiveEvent) => void,
    options: { signal: AbortSignal; onOpen?: () => void }
  ): Promise<boolean> {
    const token = getAuthToken();
    if (!API_BASE_URL || isFallbackActive() || !token) return false;
    const response = await fetch(
      `${API_BASE_URL}/api/events/${encodeURIComponent(eventId)}/stream`,
      {
        method: 'GET',
        headers: { Accept: 'text/event-stream', Authorization: `Bearer ${token}` },
        cache: 'no-store',
        signal: options.signal,
      }
    );
    if (!response.ok || !response.body) {
      throw new ApiHttpError(`Live updates unavailable (${response.status})`, response.status);
    }
    options.onOpen?.();
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    const parser = new SseParser();
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        for (const frame of parser.feed(decoder.decode(value, { stream: true }))) {
          const live = toLiveEvent(frame);
          if (live) onEvent(live);
        }
      }
    } finally {
      reader.releaseLock();
    }
    return true;
  },

  async getEventLeaderboard(eventId: string): Promise<LeaderboardResponse> {
    return requestWithFallback<LeaderboardResponse>(
      `/api/events/${encodeURIComponent(eventId)}/leaderboard`,
      { method: 'GET' },
      () => {
        const ds = loadLocalDataset();
        const userMap = new Map(ds.users.map((u) => [u.id, u]));
        const rawEntries: LeaderboardEntry[] = ds.event_participants
          .filter((p) => p.event_id === eventId)
          .map((p) => ({
            participant_id: p.id,
            event_id: p.event_id,
            user_id: p.user_id,
            username: leaderboardHandle(userMap.get(p.user_id)),
            leaderboard_idr: p.leaderboard_idr,
            streak_expires_at: p.streak_expires_at,
            stamps_count: ds.stamps.filter(
              (s) => s.event_id === eventId && s.participant_id === p.id
            ).length,
            rank_position: 0,
            avatar_url: leaderboardAvatar(userMap.get(p.user_id)),
          }));

        const { ranked } = computeLeaderboardStanding(rawEntries);
        return { event_id: eventId, entries: ranked };
      }
    );
  },

  // --------------------------------------------------------------------------
  // MEETUPS & ANNOUNCEMENTS
  // --------------------------------------------------------------------------

  async getEventMeetups(eventId: string): Promise<MeetupsListResponse> {
    return requestWithFallback<MeetupsListResponse>(
      `/api/events/${encodeURIComponent(eventId)}/meetups`,
      { method: 'GET' },
      () => {
        const { messages, removed } = mutateLocalDataset((prev) => {
          const { kept, removed } = purgeFinishedMeetups(prev.event_chat_messages, Date.now(), eventId);
          return {
            next: removed.length > 0 ? { ...prev, event_chat_messages: kept } : prev,
            result: { messages: kept.filter((m) => m.event_id === eventId), removed },
          };
        });
        for (const m of removed) {
          publishDemoLiveEvent('meetup.deleted', eventId, { message_id: m.id });
        }
        return { event_id: eventId, messages };
      }
    );
  },

  async createMeetupMessage(
    eventId: string,
    payload: CreateMeetupRequest,
    actorUser?: User
  ): Promise<{ message: EventChatMessage }> {
    return requestWithFallback<{ message: EventChatMessage }>(
      `/api/events/${encodeURIComponent(eventId)}/meetups`,
      {
        method: 'POST',
        body: JSON.stringify(payload),
      },
      () =>
        mutateLocalDataset((prev) => {
          const userId = actorUser?.id ?? resolveCurrentLocalUserId();
          const user =
            actorUser ?? prev.users.find((u) => u.id === userId) ?? null;
          if (!user) throw new Error('Authentication required.');

          const nowMs = Date.now();
          const isMeetup = payload.message_type === 'looking_for';
          const durationMinutes = isMeetup
            ? clampMeetupDuration(payload.duration_minutes ?? MEETUP_DURATION_DEFAULT_MINUTES) ??
              MEETUP_DURATION_DEFAULT_MINUTES
            : null;

          const message: EventChatMessage = {
            id: createUuid(),
            event_id: eventId,
            sender_user_id: user.id,
            sender_username: user.username,
            sender_role:
              payload.sender_role ??
              (payload.message_type === 'admin_announcement'
                ? 'organizer'
                : 'buyer'),
            message_type: payload.message_type,
            announcement_text: payload.announcement_text ?? null,
            target_character: payload.target_character ?? null,
            target_location: payload.target_location ?? null,
            target_activity: payload.target_activity ?? null,
            interested_user_ids: [],
            is_pinned: isMeetup ? false : Boolean(payload.is_pinned),
            // Official announcements never get a timer.
            expires_at:
              durationMinutes === null ? null : computeMeetupExpiresAt(nowMs, durationMinutes),
            closed_at: null,
            created_at: new Date(nowMs).toISOString(),
          };

          // Phase 14: expired posts never pile up in the local store either.
          const { kept } = purgeFinishedMeetups(prev.event_chat_messages, nowMs, eventId);
          return {
            next: {
              ...prev,
              event_chat_messages: [message, ...kept],
            },
            result: { message },
          };
        })
    );
  },

  async toggleMeetupInterest(
    messageId: string,
    userId?: string
  ): Promise<{ message: EventChatMessage; interested: boolean }> {
    return requestWithFallback<{ message: EventChatMessage; interested: boolean }>(
      `/api/meetups/${encodeURIComponent(messageId)}/interest`,
      {
        method: 'POST',
        body: JSON.stringify({}),
      },
      () => {
        const outcome = mutateLocalDataset<
          | { kind: 'ended'; message: EventChatMessage }
          | { kind: 'ok'; message: EventChatMessage; interested: boolean }
        >((prev) => {
          const actorId = resolveCurrentLocalUserId(userId);
          const target = prev.event_chat_messages.find((m) => m.id === messageId);
          if (!target) throw new ApiHttpError('Meetup post not found.', 404);
          if (target.message_type === 'looking_for' && getMeetupStatus(target, Date.now()) !== 'active') {
            // Phase 14: a finished meetup is deleted the moment anyone touches it.
            return {
              next: {
                ...prev,
                event_chat_messages: prev.event_chat_messages.filter((m) => m.id !== messageId),
              },
              result: { kind: 'ended', message: target },
            };
          }
          const exists = target.interested_user_ids.includes(actorId);
          const updated: EventChatMessage = {
            ...target,
            interested_user_ids: exists
              ? target.interested_user_ids.filter((id) => id !== actorId)
              : [...target.interested_user_ids, actorId],
          };
          return {
            next: {
              ...prev,
              event_chat_messages: prev.event_chat_messages.map((m) => (m.id === messageId ? updated : m)),
            },
            result: { kind: 'ok', message: updated, interested: !exists },
          };
        });
        if (outcome.kind === 'ended') {
          publishDemoLiveEvent('meetup.deleted', outcome.message.event_id, { message_id: messageId });
          throw new ApiHttpError('This meetup has ended.', 409);
        }
        return { message: outcome.message, interested: outcome.interested };
      }
    );
  },

  /**
   * POST /api/events/{eventId}/meetups/{messageId}/close. Phase 14: closing
   * PERMANENTLY DELETES the meetup (no "ended" copy is kept). Only its poster
   * or an organizer may (403 otherwise); announcements never close; a meetup
   * that is already gone is a 404.
   */
  async closeMeetup(
    eventId: string,
    messageId: string,
    actorUser?: User
  ): Promise<MeetupDeletedResponse> {
    return requestWithFallback<MeetupDeletedResponse>(
      `/api/events/${encodeURIComponent(eventId)}/meetups/${encodeURIComponent(messageId)}/close`,
      { method: 'POST', body: JSON.stringify({}) },
      () => {
        const res = mutateLocalDataset((prev) => {
          const actorId = actorUser?.id ?? resolveCurrentLocalUserId();
          const actorRecord = prev.users.find((u) => u.id === actorId);
          const actor = actorUser ?? (actorRecord ? hydrateUser(prev, actorRecord) : null);
          if (!actor) throw new ApiHttpError('Authentication required.', 401);

          const target = prev.event_chat_messages.find(
            (m) => m.id === messageId && m.event_id === eventId
          );
          if (!target) throw new ApiHttpError('Meetup post not found.', 404);
          if (target.message_type !== 'looking_for') {
            throw new ApiHttpError('Official announcements cannot be closed.', 403);
          }
          if (!canCloseMeetup(target, actor.id, isOrganizer(actor))) {
            throw new ApiHttpError('Only the poster or an organizer can close this meetup.', 403);
          }
          return {
            next: {
              ...prev,
              event_chat_messages: prev.event_chat_messages.filter((m) => m.id !== messageId),
            },
            result: { ok: true, deleted: true, message_id: messageId, event_id: eventId },
          };
        });
        publishDemoLiveEvent('meetup.deleted', eventId, { message_id: messageId });
        return res;
      }
    );
  },

};
