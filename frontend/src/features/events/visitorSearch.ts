/**
 * POS visitor search: when to ask, and what a short or whole code means. The
 * server holds the same limits (backend app/events/visitor_search.py).
 */
import type { EventParticipant } from '../../types/types';
import { extractVisitorCode } from './attendance';
import type { VisitorSearchHit } from './eventContracts';

export const VISITOR_SEARCH_MIN_LENGTH = 3;
export const VISITOR_SEARCH_MAX_RESULTS = 10;
export const VISITOR_SEARCH_DEBOUNCE_MS = 275;

/** A whole pass code or User QR, typed or pasted: looked up, not searched. */
export function isFullVisitorCode(text: string): boolean {
  const code = text.trim().toUpperCase();
  return code !== '' && extractVisitorCode(code) === code;
}

/** Passes whose holder's name (or code) contains the query; names starting with it first. */
export function matchVisitors(
  passes: readonly EventParticipant[],
  nameOf: (pass: EventParticipant) => string,
  query: string,
  options: { byCode: boolean }
): VisitorSearchHit[] {
  const q = query.trim().toLowerCase();
  if (q.length < VISITOR_SEARCH_MIN_LENGTH) return [];
  const starts = (name: string) => (name.toLowerCase().startsWith(q) ? 0 : 1);
  return passes
    .map((participant) => ({ participant, username: nameOf(participant) }))
    .filter(
      ({ participant, username }) =>
        username.toLowerCase().includes(q) || (options.byCode && participant.qr_code.toLowerCase().includes(q))
    )
    .sort((a, b) => starts(a.username) - starts(b.username) || a.username.localeCompare(b.username))
    .slice(0, VISITOR_SEARCH_MAX_RESULTS);
}

export type VisitorSearchState =
  | { status: 'idle' }
  /** 1 or 2 characters: nothing was asked. */
  | { status: 'short' }
  /** A whole code: ready to look up. */
  | { status: 'code'; code: string }
  | { status: 'searching'; query: string }
  | { status: 'done'; query: string; results: VisitorSearchHit[] }
  | { status: 'error'; query: string; message: string };

export interface VisitorSearcher {
  update: (text: string) => void;
  stop: () => void;
}

/**
 * Turns keystrokes into searches: none under 3 characters, one after a pause
 * in typing, and an answer to older text never replaces a newer one.
 */
export function createVisitorSearcher(
  search: (query: string, signal: AbortSignal) => Promise<VisitorSearchHit[]>,
  onState: (state: VisitorSearchState) => void
): VisitorSearcher {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let running: AbortController | null = null;

  const stop = () => {
    clearTimeout(timer);
    running?.abort();
    running = null;
  };

  const run = async (query: string) => {
    const controller = new AbortController();
    running = controller;
    try {
      const results = await search(query, controller.signal);
      if (!controller.signal.aborted) onState({ status: 'done', query, results });
    } catch (err) {
      if (controller.signal.aborted) return;
      onState({
        status: 'error',
        query,
        message: err instanceof Error ? err.message : 'Search is not available right now.',
      });
    }
  };

  return {
    stop,
    update(text) {
      stop();
      const query = text.trim();
      if (!query) onState({ status: 'idle' });
      else if (isFullVisitorCode(query)) onState({ status: 'code', code: query.toUpperCase() });
      else if (query.length < VISITOR_SEARCH_MIN_LENGTH) onState({ status: 'short' });
      else {
        onState({ status: 'searching', query });
        timer = setTimeout(() => void run(query), VISITOR_SEARCH_DEBOUNCE_MS);
      }
    },
  };
}
