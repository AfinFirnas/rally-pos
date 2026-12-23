import React, { useEffect, useRef, useState } from 'react';
import { ChevronDown, MessageSquare, Pin, Plus, Search, X } from 'lucide-react';
import type { EventChatMessage } from '../../types/types';
import { AnnouncementContent } from './MeetupFeedCards';
import { ACTIVITY_TAGS } from './meetupBoardConstants';

interface MeetupFeedToolbarProps {
  activeMeetupCount: number;
  isDesktop: boolean;
  showMeetupFilters: boolean;
  characterFilter: string;
  locationFilter: string;
  activityFilter: string;
  filtersActive: boolean;
  locationOptions: readonly string[];
  pinnedAnnouncements: readonly EventChatMessage[];
  currentUserId: string | undefined;
  canPostToEvent: boolean;
  feedError: string | null;
  onOpenComposer: () => void;
  onCharacterFilterChange: (value: string) => void;
  onLocationFilterChange: (value: string) => void;
  onActivityFilterChange: (value: string) => void;
  onClearFilters: () => void;
  onToggleInterested: (msg: EventChatMessage) => void;
  onDismissFeedError: () => void;
}

export const MeetupFeedToolbar: React.FC<MeetupFeedToolbarProps> = ({
  activeMeetupCount,
  isDesktop,
  showMeetupFilters,
  characterFilter,
  locationFilter,
  activityFilter,
  filtersActive,
  locationOptions,
  pinnedAnnouncements,
  currentUserId,
  canPostToEvent,
  feedError,
  onOpenComposer,
  onCharacterFilterChange,
  onLocationFilterChange,
  onActivityFilterChange,
  onClearFilters,
  onToggleInterested,
  onDismissFeedError,
}) => {
  const [pinnedOpen, setPinnedOpen] = useState(false);
  const pinnedWrapRef = useRef<HTMLDivElement>(null);
  const pinnedButtonRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!pinnedOpen) return undefined;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      setPinnedOpen(false);
      pinnedButtonRef.current?.focus();
    };
    const onPointerDown = (e: PointerEvent) => {
      if (!pinnedWrapRef.current?.contains(e.target as Node)) setPinnedOpen(false);
    };
    document.addEventListener('keydown', onKeyDown);
    document.addEventListener('pointerdown', onPointerDown);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
      document.removeEventListener('pointerdown', onPointerDown);
    };
  }, [pinnedOpen]);

  const showToolbar = showMeetupFilters || pinnedAnnouncements.length > 0;

  return (
    <div className="relative z-20 shrink-0 space-y-2 border-b border-line bg-chrome px-3 py-2.5 backdrop-blur-md">
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <MessageSquare className="h-4 w-4 shrink-0 text-ink-muted" aria-hidden="true" />
          <h2 className="truncate text-sm font-semibold text-ink">Live Meetups</h2>
          <span className="shrink-0 rounded-full border border-line bg-raised px-1.5 text-[11px] font-semibold text-ink-muted tabular-nums">
            {activeMeetupCount}
          </span>
        </div>
        {!isDesktop && (
          <button
            type="button"
            onClick={onOpenComposer}
            aria-haspopup="dialog"
            className="tm-btn-primary min-h-[40px] shrink-0 gap-1.5 px-3.5 py-1.5 text-xs"
          >
            <Plus className="h-4 w-4" aria-hidden="true" />
            <span>Post Meetup</span>
          </button>
        )}
      </div>

      {showToolbar && (
        <div className="flex flex-wrap items-center gap-2">
          {showMeetupFilters && (
            <>
              <div className="relative min-w-0 basis-full xl:basis-auto xl:flex-1">
                <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-ink-dim" />
                <input
                  type="search"
                  value={characterFilter}
                  onChange={(e) => onCharacterFilterChange(e.target.value)}
                  placeholder="Search character..."
                  aria-label="Search meetups by character"
                  className="tm-input h-9 w-full pl-8 pr-8 text-xs"
                />
                {characterFilter && (
                  <button
                    type="button"
                    onClick={() => onCharacterFilterChange('')}
                    className="absolute right-1 top-1/2 flex h-7 w-7 -translate-y-1/2 items-center justify-center rounded-md text-ink-dim hover:text-ink"
                    aria-label="Clear character search"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                )}
              </div>

              <select
                value={locationFilter}
                onChange={(e) => onLocationFilterChange(e.target.value)}
                aria-label="Filter by location"
                className="tm-input h-9 min-w-0 flex-1 px-2.5 text-xs xl:w-40 xl:flex-none"
              >
                <option value="ALL">All Locations</option>
                {locationOptions.map((loc) => (
                  <option key={loc} value={loc}>
                    {loc}
                  </option>
                ))}
              </select>

              <select
                value={activityFilter}
                onChange={(e) => onActivityFilterChange(e.target.value)}
                aria-label="Filter by activity"
                className="tm-input h-9 min-w-0 flex-1 px-2.5 text-xs xl:w-36 xl:flex-none"
              >
                <option value="ALL">All Activities</option>
                {ACTIVITY_TAGS.map((act) => (
                  <option key={act} value={act}>
                    {act}
                  </option>
                ))}
              </select>

              {filtersActive && (
                <button
                  type="button"
                  onClick={onClearFilters}
                  title="Clear filters"
                  aria-label="Clear filters"
                  className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl text-ink-dim transition hover:bg-raised hover:text-ink"
                >
                  <X className="h-4 w-4" />
                </button>
              )}
            </>
          )}

          {pinnedAnnouncements.length > 0 && (
            <div ref={pinnedWrapRef} className="shrink-0">
              <button
                ref={pinnedButtonRef}
                type="button"
                onClick={() => setPinnedOpen((prev) => !prev)}
                aria-expanded={pinnedOpen}
                aria-controls="pinned-announcements"
                aria-label={`${pinnedAnnouncements.length} pinned announcements`}
                className={`inline-flex h-9 items-center gap-1 rounded-full border px-2.5 text-xs font-semibold text-gold-ink tabular-nums transition sm:gap-1.5 sm:px-3 ${
                  pinnedOpen
                    ? 'border-gold/60 bg-gold/15'
                    : 'border-gold/35 bg-gold/10 hover:border-gold/60'
                }`}
              >
                <Pin className="h-3.5 w-3.5" aria-hidden="true" />
                {pinnedAnnouncements.length}
                <span className="hidden sm:inline">Pinned</span>
                <ChevronDown
                  className={`h-3.5 w-3.5 transition-transform ${pinnedOpen ? 'rotate-180' : ''}`}
                  aria-hidden="true"
                />
              </button>

              {pinnedOpen && (
                <div
                  id="pinned-announcements"
                  role="region"
                  aria-label="Pinned announcements"
                  className="absolute inset-x-2 top-full z-30 mt-1 max-h-[50vh] divide-y divide-line overflow-y-auto overscroll-contain rounded-xl border border-line border-l-[3px] border-l-gold bg-surface shadow-2xl shadow-black/50"
                >
                  {pinnedAnnouncements.map((msg) => (
                    <div key={msg.id} className="px-3.5 py-2.5">
                      <AnnouncementContent
                        msg={msg}
                        currentUserId={currentUserId}
                        canPostToEvent={canPostToEvent}
                        onToggleInterested={onToggleInterested}
                      />
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {feedError && (
        <div
          role="alert"
          className="flex items-start justify-between gap-2 rounded-xl border border-danger/40 bg-danger/10 px-3 py-2 text-xs font-medium text-ink"
        >
          <span>{feedError}</span>
          <button
            type="button"
            onClick={onDismissFeedError}
            className="shrink-0 text-ink-dim hover:text-ink"
            aria-label="Dismiss"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}
    </div>
  );
};