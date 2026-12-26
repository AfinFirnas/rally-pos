import React, { useEffect, useRef, useState } from 'react';
import { Search } from 'lucide-react';
import { extractVisitorCode } from '../../events/attendance';
import {
  createVisitorSearcher,
  isFullVisitorCode,
  type VisitorSearcher,
  type VisitorSearchState,
} from '../../events/visitorSearch';
import type { VisitorSearchHit } from '../../events/eventContracts';

interface VisitorSearchBoxProps {
  value: string;
  onChange: (value: string) => void;
  search: (query: string, signal: AbortSignal) => Promise<VisitorSearchHit[]>;
  /** A visitor from the list (pass id), or a whole code that was typed or pasted. */
  onPick: (codeOrPassId: string) => void;
  placeholder: string;
}

/** What the list under the field shows. Overlays the cart instead of pushing it down. */
export const VisitorSearchResults: React.FC<{
  state: VisitorSearchState;
  onPick: (codeOrPassId: string) => void;
}> = ({ state, onPick }) => {
  if (state.status === 'idle') return null;
  const panel =
    'absolute left-0 right-0 top-full z-20 mt-1 max-h-64 overflow-y-auto rounded-xl border border-line-strong bg-overlay shadow-2xl';
  const row = 'flex min-h-[40px] w-full items-center justify-between gap-3 px-3.5 py-2 text-left text-xs hover:bg-raised';

  if (state.status === 'code') {
    return (
      <div className={panel}>
        <button type="button" onClick={() => onPick(state.code)} className={row}>
          <span className="font-semibold text-ink">Look up this code</span>
          <span className="font-mono font-semibold text-ink-muted">{state.code}</span>
        </button>
      </div>
    );
  }
  if (state.status === 'done' && state.results.length > 0) {
    return (
      <div className={`${panel} divide-y divide-line`}>
        {state.results.map(({ participant, username }) => (
          <button key={participant.id} type="button" onClick={() => onPick(participant.id)} className={row}>
            <span className="min-w-0 truncate font-semibold text-ink">{username}</span>
            {participant.qr_code && (
              <span className="shrink-0 font-mono font-semibold text-ink-muted">{participant.qr_code}</span>
            )}
          </button>
        ))}
      </div>
    );
  }
  return (
    <p role="status" className={`${panel} px-3.5 py-2 text-xs text-ink-muted [overflow-wrap:anywhere]`}>
      {state.status === 'short' && 'Type at least 3 characters or scan QR'}
      {state.status === 'searching' && 'Searching...'}
      {state.status === 'done' && `No visitor found for "${state.query}"`}
      {state.status === 'error' && state.message}
    </p>
  );
};

/** POS "find visitor" field. Asks nothing under 3 characters; whole codes skip the search. */
export const VisitorSearchBox: React.FC<VisitorSearchBoxProps> = ({
  value,
  onChange,
  search,
  onPick,
  placeholder,
}) => {
  const [state, setState] = useState<VisitorSearchState>({ status: 'idle' });
  const searchRef = useRef(search);
  searchRef.current = search;
  const searcher = useRef<VisitorSearcher | null>(null);
  searcher.current ??= createVisitorSearcher((query, signal) => searchRef.current(query, signal), setState);

  useEffect(() => {
    searcher.current?.update(value);
    return () => searcher.current?.stop();
  }, [value]);

  return (
    <div className="relative min-w-0 flex-1">
      <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-ink-dim" />
      <input
        type="text"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        onPaste={(e) => {
          const pasted = e.clipboardData.getData('text');
          if (!isFullVisitorCode(pasted)) return;
          e.preventDefault();
          onChange(pasted.trim());
          onPick(pasted.trim());
        }}
        onKeyDown={(e) => {
          if (e.key !== 'Enter') return;
          e.preventDefault();
          // Only an answer to what is in the field now.
          if (state.status === 'done' && state.query === value.trim() && state.results.length === 1) {
            onPick(state.results[0].participant.id);
          } else if (extractVisitorCode(value)) {
            // Also a code inside a link, as a handheld scanner types it.
            onPick(value.trim());
          }
        }}
        aria-label="Find visitor (optional)"
        placeholder={placeholder}
        autoComplete="off"
        className="tm-input min-h-[40px] w-full bg-recess py-2 pl-9 pr-3 text-xs sm:min-h-0"
      />
      <VisitorSearchResults state={state} onPick={onPick} />
    </div>
  );
};
