/**
 * Phase 12: 3rd-party ticket holder verification API (ticketing status, POS
 * pass lookup, organizer ticketing config) with Demo Mode fallbacks.
 */
import { ApiHttpError, requestWithFallback } from '../../services/api/http';
import { getLocalSessionUserId } from '../../services/api/authStorage';
import { hydrateUser, loadLocalDataset, mutateLocalDataset } from '../../services/api/localStore';
import { isOrganizer } from '../identity/roles';
import {
  demoConfigFromInput,
  demoEnabledTicketingConfig,
  demoTestResult,
  demoTicketLookup,
  demoVerifyPass,
  replaceParticipant,
  saveDemoTicketingConfig,
} from './demoTicketing';
import { isOpenEvent } from './attendance';
import { findPassByCode } from './demoAttendance';
import { isFullVisitorCode, matchVisitors, VISITOR_SEARCH_MIN_LENGTH } from './visitorSearch';
import {
  ticketNeededMessage,
  visitorQrNotRegisteredMessage,
  type ParticipantLookupResponse,
  type VisitorSearchHit,
} from './eventContracts';
import {
  defaultConfigView,
  loadDemoTicketingStore,
  mockLookup,
  normalizeTicketCode,
  PROVIDER_LABELS,
  type EventTicketingStatus,
  type TicketingConfigInput,
  type TicketingConfigView,
  type TicketingLogEntry,
  type TicketingTestResult,
} from './ticketVerification';

const MAX_LOG_ENTRIES = 20;

function savedOrDefaultConfig(eventId: string): TicketingConfigView {
  return loadDemoTicketingStore().configs[eventId] ?? defaultConfigView(eventId);
}

export const ticketingApi = {
  /** Public: does this event verify visitor tickets? */
  async getEventTicketing(eventId: string): Promise<EventTicketingStatus> {
    return requestWithFallback<EventTicketingStatus>(
      `/api/events/${encodeURIComponent(eventId)}/ticketing`,
      { method: 'GET' },
      () => {
        const config = demoEnabledTicketingConfig(eventId);
        return {
          event_id: eventId,
          enabled: Boolean(config),
          provider_type: config?.provider_type ?? null,
          provider_label: config ? PROVIDER_LABELS[config.provider_type] : null,
        };
      }
    );
  },

  /**
   * POS scan: the visitor behind a pass code or User QR, plus a FRESH ticket
   * lookup on ticket-only events that verify tickets.
   */
  async lookupParticipantForPos(eventId: string, code: string): Promise<ParticipantLookupResponse> {
    const clean = code.trim();
    return requestWithFallback<ParticipantLookupResponse>(
      `/api/events/${encodeURIComponent(eventId)}/participants/lookup?code=${encodeURIComponent(clean)}`,
      { method: 'GET' },
      () =>
        mutateLocalDataset<ParticipantLookupResponse>((prev) => {
          const event = prev.events.find((e) => e.id === eventId);
          const open = isOpenEvent(event);
          const { pass: participant, user } = findPassByCode(prev, eventId, clean);
          if (!participant) {
            if (!user) throw new ApiHttpError(visitorQrNotRegisteredMessage(clean.toUpperCase()), 404);
            if (!open) throw new ApiHttpError(ticketNeededMessage(event?.name ?? 'this event'), 403);
            return {
              next: prev,
              result: { participant: null, username: user.username, joins_on_sale: true, ticket_verification: null },
            };
          }
          const username = prev.users.find((u) => u.id === participant.user_id)?.username ?? 'Visitor';
          const checked = open ? null : demoVerifyPass(participant, 'pos_pass_scan', false);
          return {
            next: checked ? replaceParticipant(prev, checked.participant) : prev,
            result: {
              participant: checked?.participant ?? participant,
              username,
              ticket_verification: checked?.verification ?? null,
            },
          };
        })
    );
  },

  /**
   * POS visitor search by name: nobody under 3 characters, at most 10 people.
   * Mirror of backend app/events/visitor_search.py.
   */
  async searchVisitorsForPos(
    eventId: string,
    query: string,
    options: { signal?: AbortSignal } = {}
  ): Promise<{ results: VisitorSearchHit[] }> {
    const clean = query.trim();
    return requestWithFallback<{ results: VisitorSearchHit[] }>(
      `/api/events/${encodeURIComponent(eventId)}/participants/search?q=${encodeURIComponent(clean)}`,
      { method: 'GET', signal: options.signal },
      () => {
        const ds = loadLocalDataset();
        const users = new Map(ds.users.map((u) => [u.id, u]));
        if (isFullVisitorCode(clean)) {
          const { pass } = findPassByCode(ds, eventId, clean);
          return {
            results: pass ? [{ participant: pass, username: users.get(pass.user_id)?.username ?? 'Visitor' }] : [],
          };
        }
        if (clean.length < VISITOR_SEARCH_MIN_LENGTH) return { results: [] };
        const viewer = users.get(getLocalSessionUserId() ?? '');
        const asOrganizer = Boolean(viewer && isOrganizer(hydrateUser(ds, viewer)));
        const passes = ds.event_participants.filter(
          (p) => p.event_id === eventId && (asOrganizer || !users.get(p.user_id)?.anonymous_leaderboard)
        );
        return {
          results: matchVisitors(passes, (p) => users.get(p.user_id)?.username ?? 'Visitor', clean, {
            byCode: asOrganizer,
          }).map((hit) => (asOrganizer ? hit : { ...hit, participant: { ...hit.participant, qr_code: '' } })),
        };
      }
    );
  },

  async getTicketingConfig(eventId: string): Promise<TicketingConfigView> {
    return requestWithFallback<TicketingConfigView>(
      `/api/admin/events/${encodeURIComponent(eventId)}/ticketing-config`,
      { method: 'GET' },
      () => savedOrDefaultConfig(eventId)
    );
  },

  async saveTicketingConfig(eventId: string, input: TicketingConfigInput): Promise<TicketingConfigView> {
    return requestWithFallback<TicketingConfigView>(
      `/api/admin/events/${encodeURIComponent(eventId)}/ticketing-config`,
      { method: 'PUT', body: JSON.stringify(input) },
      () => {
        const saved = savedOrDefaultConfig(eventId);
        const next = demoConfigFromInput(eventId, input, saved);
        saveDemoTicketingConfig(eventId, next);
        // Phase 15: keep the event card's provider badge in step.
        mutateLocalDataset((prev) => ({
          next: {
            ...prev,
            events: prev.events.map((e) =>
              e.id === eventId
                ? {
                    ...e,
                    ticketing_provider_type: next.provider_type,
                    ticketing_enabled: next.enabled,
                  }
                : e
            ),
          },
          result: null,
        }));
        return next;
      }
    );
  },

  /** Live lookup preview through the saved config, or the unsaved form values. */
  async testTicketingConfig(
    eventId: string,
    ticketCode: string,
    draft?: TicketingConfigInput
  ): Promise<TicketingTestResult> {
    return requestWithFallback<TicketingTestResult>(
      `/api/admin/events/${encodeURIComponent(eventId)}/ticketing-config/test`,
      { method: 'POST', body: JSON.stringify({ ticket_code: ticketCode, config: draft ?? null }) },
      () => {
        const saved = savedOrDefaultConfig(eventId);
        const config = draft ? demoConfigFromInput(eventId, draft, saved) : saved;
        const { result } = demoTicketLookup({ eventId, code: ticketCode, source: 'admin_test', participant: null, config });
        return demoTestResult(result, config, ticketCode, !draft);
      }
    );
  },

  async getTicketingLogs(eventId: string): Promise<{ logs: TicketingLogEntry[] }> {
    return requestWithFallback<{ logs: TicketingLogEntry[] }>(
      `/api/admin/events/${encodeURIComponent(eventId)}/ticketing-config/logs`,
      { method: 'GET' },
      () => ({
        logs: loadDemoTicketingStore()
          .logs.filter((l) => l.event_id === eventId)
          .slice(0, MAX_LOG_ENTRIES),
      })
    );
  },

  /**
   * Phase 15: "Test Connection" inside Create New Event, before the event
   * exists. Nothing is saved or logged; Demo Mode simulates with the mock.
   */
  async testDraftTicketingConfig(ticketCode: string, draft: TicketingConfigInput): Promise<TicketingTestResult> {
    return requestWithFallback<TicketingTestResult>(
      '/api/admin/ticketing-config/test',
      { method: 'POST', body: JSON.stringify({ ticket_code: ticketCode, config: draft }) },
      () => {
        const draftId = 'draft-event';
        const config = demoConfigFromInput(draftId, draft, defaultConfigView(draftId));
        // No log entry: the event does not exist yet.
        const result = mockLookup(normalizeTicketCode(ticketCode), config.accepted_event_ids);
        return demoTestResult(result, config, ticketCode, false);
      }
    );
  },
};
