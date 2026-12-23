import { leaderboardAvatar, leaderboardHandle } from '../../features/identity/accountSettings';
import { isOrganizer } from '../../features/identity/roles';
import { computeLeaderboardStanding } from '../../features/sales/ledgerEngine';
import { SseParser, toLiveEvent, type LiveEvent } from '../../lib/liveEvents';
import {
  MEETUP_DURATION_DEFAULT_MINUTES,
  canCloseMeetup,
  clampMeetupDuration,
  computeMeetupExpiresAt,
  getMeetupStatus,
} from '../../lib/meetupTimers';
import type {
  ChatMessageType,
  ChatSenderRole,
  EventChatMessage,
  LeaderboardEntry,
  User,
} from '../../types/types';
import { getAuthToken, resolveCurrentLocalUserId } from './authStorage';
import { publishDemoLiveEvent } from './demoLiveEvents';
import { API_BASE_URL, ApiHttpError, isFallbackActive, requestWithFallback } from './http';
import { createUuid, hydrateUser, loadLocalDataset, mutateLocalDataset } from './localStore';

export interface LeaderboardResponse {
  event_id: string;
  entries: LeaderboardEntry[];
}

export interface MeetupsListResponse {
  event_id: string;
  messages: EventChatMessage[];
}

export interface MeetupDeletedResponse {
  ok: boolean;
  deleted: boolean;
  message_id: string;
  event_id: string;
}

export interface CreateMeetupRequest {
  message_type: ChatMessageType;
  announcement_text?: string | null;
  is_pinned?: boolean;
  target_character?: string | null;
  target_location?: string | null;
  target_activity?: string | null;
  sender_role?: ChatSenderRole;
  duration_minutes?: number;
}

/**
 * Phase 14 Demo Mode twin of server meetup purge: removes closed or expired
 * looking_for posts (announcements never expire).
 */
export function purgeFinishedMeetups(
  messages: readonly EventChatMessage[],
  nowMs: number,
  eventId?: string
): { kept: EventChatMessage[]; removed: EventChatMessage[] } {
  const kept: EventChatMessage[] = [];
  const removed: EventChatMessage[] = [];

  for (const msg of messages) {
    const inScope = eventId === undefined || msg.event_id === eventId;
    if (inScope && msg.message_type === 'looking_for' && getMeetupStatus(msg, nowMs) !== 'active') {
      removed.push(msg);
    } else {
      kept.push(msg);
    }
  }
  return { kept, removed };
}

function buildLocalLeaderboard(eventId: string): LeaderboardResponse {
  const ds = loadLocalDataset();
  const userMap = new Map(ds.users.map((u) => [u.id, u]));
  const stampCountByParticipant = new Map<string, number>();

  for (const stamp of ds.stamps) {
    if (stamp.event_id !== eventId) continue;
    stampCountByParticipant.set(
      stamp.participant_id,
      (stampCountByParticipant.get(stamp.participant_id) ?? 0) + 1
    );
  }

  const rawEntries: LeaderboardEntry[] = ds.event_participants
    .filter((p) => p.event_id === eventId)
    .map((p) => {
      const user = userMap.get(p.user_id);
      return {
        participant_id: p.id,
        event_id: p.event_id,
        user_id: p.user_id,
        username: leaderboardHandle(user),
        leaderboard_idr: p.leaderboard_idr,
        streak_expires_at: p.streak_expires_at,
        stamps_count: stampCountByParticipant.get(p.id) ?? 0,
        rank_position: 0,
        avatar_url: leaderboardAvatar(user),
      };
    });

  const { ranked } = computeLeaderboardStanding(rawEntries);
  return { event_id: eventId, entries: ranked };
}

export const socialApi = {
  /**
   * Opens the live SSE stream for an event using fetch() so the Bearer token
   * travels in a header. Returns false in Demo Mode or when signed out.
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
      () => buildLocalLeaderboard(eventId)
    );
  },

  async getEventMeetups(eventId: string): Promise<MeetupsListResponse> {
    return requestWithFallback<MeetupsListResponse>(
      `/api/events/${encodeURIComponent(eventId)}/meetups`,
      { method: 'GET' },
      () => {
        const { messages, removed } = mutateLocalDataset((prev) => {
          const { kept, removed: expired } = purgeFinishedMeetups(
            prev.event_chat_messages,
            Date.now(),
            eventId
          );
          return {
            next: expired.length > 0 ? { ...prev, event_chat_messages: kept } : prev,
            result: { messages: kept.filter((m) => m.event_id === eventId), removed: expired },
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
      { method: 'POST', body: JSON.stringify(payload) },
      () =>
        mutateLocalDataset((prev) => {
          const userId = actorUser?.id ?? resolveCurrentLocalUserId();
          const user = actorUser ?? prev.users.find((u) => u.id === userId) ?? null;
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
              (payload.message_type === 'admin_announcement' ? 'organizer' : 'buyer'),
            message_type: payload.message_type,
            announcement_text: payload.announcement_text ?? null,
            target_character: payload.target_character ?? null,
            target_location: payload.target_location ?? null,
            target_activity: payload.target_activity ?? null,
            interested_user_ids: [],
            is_pinned: isMeetup ? false : Boolean(payload.is_pinned),
            expires_at:
              durationMinutes === null ? null : computeMeetupExpiresAt(nowMs, durationMinutes),
            closed_at: null,
            created_at: new Date(nowMs).toISOString(),
          };

          const { kept } = purgeFinishedMeetups(prev.event_chat_messages, nowMs, eventId);
          return {
            next: { ...prev, event_chat_messages: [message, ...kept] },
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
      { method: 'POST', body: JSON.stringify({}) },
      () => {
        const outcome = mutateLocalDataset<
          | { kind: 'ended'; message: EventChatMessage }
          | { kind: 'ok'; message: EventChatMessage; interested: boolean }
        >((prev) => {
          const actorId = resolveCurrentLocalUserId(userId);
          const target = prev.event_chat_messages.find((m) => m.id === messageId);
          if (!target) throw new ApiHttpError('Meetup post not found.', 404);

          if (target.message_type === 'looking_for' && getMeetupStatus(target, Date.now()) !== 'active') {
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
              event_chat_messages: prev.event_chat_messages.map((m) =>
                m.id === messageId ? updated : m
              ),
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