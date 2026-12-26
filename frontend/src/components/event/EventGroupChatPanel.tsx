import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ArrowUp, MessageSquare } from 'lucide-react';
import { useSession } from '../../context/AppContext';
import { isOpenEvent } from '../../features/events/attendance';
import { isOrganizer } from '../../features/identity/roles';
import { buildEventBooths } from '../../lib/booths';
import { isBountiesEnabled, isBountyAnnouncement } from '../../lib/bounties';
import { mergeEventMeetups } from '../../lib/eventScope';
import { getMeetupStatus } from '../../lib/meetupTimers';
import { soundFeedback } from '../../lib/soundFeedback';
import { LG_MEDIA_QUERY, useMediaQuery } from '../../lib/useMediaQuery';
import { useDeadlineClock } from '../../lib/useNow';
import { useViewportFillHeight } from '../../lib/useViewportFillHeight';
import { ApiHttpError, apiClient } from '../../services/apiClient';
import type { ChatSenderRole, ClientDataset, Event, EventChatMessage } from '../../types/types';
import { ModalShell } from '../ModalShell';
import { useToast } from '../Toast';
import { MeetupComposerForm } from './MeetupComposerForm';
import { AnnouncementContent, MeetupCard } from './MeetupFeedCards';
import { MeetupFeedToolbar } from './MeetupFeedToolbar';

interface EventGroupChatPanelProps {
  event: Event;
  dataset: ClientDataset;
  onDatasetChange: (updater: (prev: ClientDataset) => ClientDataset) => void;
}

const CLOSE_CONFIRM_TIMEOUT_MS = 4000;
const BACK_TO_TOP_SCROLL_PX = 320;

export const EventGroupChatPanel: React.FC<EventGroupChatPanelProps> = ({
  event,
  dataset,
  onDatasetChange,
}) => {
  const { currentUser, activeViewMode } = useSession();
  const { showToast, toast } = useToast();
  const isDesktop = useMediaQuery(LG_MEDIA_QUERY);

  const [characterFilter, setCharacterFilter] = useState('');
  const [locationFilter, setLocationFilter] = useState('ALL');
  const [activityFilter, setActivityFilter] = useState('ALL');
  const [composerOpen, setComposerOpen] = useState(false);
  const [feedError, setFeedError] = useState<string | null>(null);
  const [confirmCloseId, setConfirmCloseId] = useState<string | null>(null);
  const [closingId, setClosingId] = useState<string | null>(null);
  const [freshMeetupId, setFreshMeetupId] = useState<string | null>(null);
  const [showBackToTop, setShowBackToTop] = useState(false);

  const boardRef = useRef<HTMLDivElement>(null);
  const feedRef = useRef<HTMLDivElement>(null);
  const boardHeight = useViewportFillHeight(boardRef);

  const viewerIsOrganizer = isOrganizer(currentUser);
  const isEventArchived = event.status === 'archived';

  const scrollFeedToTop = useCallback((behavior: ScrollBehavior = 'smooth') => {
    feedRef.current?.scrollTo({ top: 0, behavior });
  }, []);

  const handleFeedScroll = (e: React.UIEvent<HTMLDivElement>) => {
    const away = e.currentTarget.scrollTop > BACK_TO_TOP_SCROLL_PX;
    setShowBackToTop((prev) => (prev === away ? prev : away));
  };

  const removeMessages = useCallback(
    (ids: ReadonlySet<string>) =>
      onDatasetChange((prev) => ({
        ...prev,
        event_chat_messages: prev.event_chat_messages.filter((m) => !ids.has(m.id)),
      })),
    [onDatasetChange]
  );

  const replaceMessage = useCallback(
    (updatedMsg: EventChatMessage) =>
      onDatasetChange((prev) => ({
        ...prev,
        event_chat_messages: prev.event_chat_messages.map((m) =>
          m.id === updatedMsg.id ? updatedMsg : m
        ),
      })),
    [onDatasetChange]
  );

  useEffect(() => {
    if (!confirmCloseId) return undefined;
    const timer = window.setTimeout(() => setConfirmCloseId(null), CLOSE_CONFIRM_TIMEOUT_MS);
    return () => window.clearTimeout(timer);
  }, [confirmCloseId]);

  useEffect(() => {
    let active = true;
    void apiClient
      .getEventMeetups(event.id)
      .then((res) => {
        if (active && apiClient.isRemoteConfigured() && !apiClient.isFallbackActive()) {
          onDatasetChange((prev) => mergeEventMeetups(prev, event.id, res.messages));
        }
      })
      .catch(() => {
        // Fallback seamlessly to local dataset messages
      });
    return () => {
      active = false;
    };
  }, [event.id, onDatasetChange]);

  const eventBooths = useMemo(
    () =>
      buildEventBooths(dataset, event.id).sort((a, b) =>
        a.booth_number.localeCompare(b.booth_number)
      ),
    [dataset, event.id]
  );

  const locationOptions = useMemo(() => {
    const zones = event.meetup_locations ?? [];
    const boothLocations = eventBooths.map((b) => `Booth ${b.booth_number} (${b.brand_name})`);
    return [...zones, ...boothLocations];
  }, [event.meetup_locations, eventBooths]);

  const hasJoined = useMemo(() => {
    if (!currentUser) return false;
    if (isOrganizer(currentUser)) return true;
    const hasParticipant = dataset.event_participants.some(
      (p) => p.event_id === event.id && p.user_id === currentUser.id
    );
    const hasBooth = eventBooths.some((b) => b.owner_user_id === currentUser.id);
    return hasParticipant || hasBooth;
  }, [currentUser, dataset.event_participants, eventBooths, event.id]);
  const canPostToEvent = hasJoined && !isEventArchived;

  const senderRole: ChatSenderRole = useMemo(() => {
    if (isOrganizer(currentUser)) return 'organizer';
    if (
      activeViewMode === 'merchant' &&
      eventBooths.some((b) => b.owner_user_id === currentUser?.id)
    ) {
      return 'merchant';
    }
    return 'buyer';
  }, [currentUser, activeViewMode, eventBooths]);

  const allEventMessages = useMemo(
    () =>
      dataset.event_chat_messages
        .filter((m) => m.event_id === event.id && (hasJoined || m.message_type === 'admin_announcement'))
        .filter((m) => isBountiesEnabled() || !isBountyAnnouncement(m))
        .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at)),
    [dataset.event_chat_messages, event.id, hasJoined]
  );

  // Re-renders the feed when a meetup ends, not every second.
  const nowMs = useDeadlineClock(
    useMemo(
      () => allEventMessages.flatMap((m) => (m.expires_at ? [Date.parse(m.expires_at)] : [])),
      [allEventMessages]
    )
  );

  const pinnedAnnouncements = useMemo(
    () => allEventMessages.filter((m) => m.message_type === 'admin_announcement' && m.is_pinned),
    [allEventMessages]
  );

  const filtersActive =
    characterFilter.trim() !== '' || locationFilter !== 'ALL' || activityFilter !== 'ALL';

  const unpinnedMessages = useMemo(() => {
    const needle = characterFilter.trim().toLowerCase();
    return allEventMessages.filter((msg) => {
      if (msg.message_type === 'admin_announcement') {
        return !msg.is_pinned && !filtersActive;
      }
      if (needle && !(msg.target_character ?? '').toLowerCase().includes(needle)) return false;
      if (locationFilter !== 'ALL' && msg.target_location !== locationFilter) return false;
      if (activityFilter !== 'ALL' && msg.target_activity !== activityFilter) return false;
      return true;
    });
  }, [allEventMessages, characterFilter, locationFilter, activityFilter, filtersActive]);

  const feedMessages = useMemo(
    () => unpinnedMessages.filter((m) => getMeetupStatus(m, nowMs) === 'active'),
    [unpinnedMessages, nowMs]
  );

  const activeMeetupCount = useMemo(
    () =>
      allEventMessages.filter(
        (m) => m.message_type === 'looking_for' && getMeetupStatus(m, nowMs) === 'active'
      ).length,
    [allEventMessages, nowMs]
  );

  const meetupPostCount = useMemo(
    () => allEventMessages.filter((m) => m.message_type === 'looking_for').length,
    [allEventMessages]
  );

  const expiredIdsKey = useMemo(
    () =>
      allEventMessages
        .filter((m) => m.message_type === 'looking_for' && getMeetupStatus(m, nowMs) !== 'active')
        .map((m) => m.id)
        .join(','),
    [allEventMessages, nowMs]
  );

  useEffect(() => {
    if (!expiredIdsKey) return;
    removeMessages(new Set(expiredIdsKey.split(',')));
    if (apiClient.isFallbackActive() || !apiClient.isRemoteConfigured()) {
      void apiClient.getEventMeetups(event.id).catch(() => undefined);
    }
  }, [expiredIdsKey, event.id, removeMessages]);

  const avatarByUserId = useMemo(
    () => new Map(dataset.users.map((u) => [u.id, u.avatar_url ?? null])),
    [dataset.users]
  );

  const handleMessageCreated = useCallback(
    (newMsg: EventChatMessage, isMeetup: boolean) => {
      onDatasetChange((prev) => ({
        ...prev,
        event_chat_messages: [newMsg, ...prev.event_chat_messages],
      }));
      setComposerOpen(false);
      if (isMeetup) {
        setFreshMeetupId(newMsg.id);
        requestAnimationFrame(() => scrollFeedToTop());
        showToast('Meetup posted');
      }
    },
    [onDatasetChange, scrollFeedToTop, showToast]
  );

  const handleToggleInterested = useCallback(
    async (msg: EventChatMessage) => {
      if (!currentUser || !canPostToEvent) return;
      if (getMeetupStatus(msg, Date.now()) !== 'active') return;

      setFeedError(null);
      await soundFeedback.playTapTick();
      try {
        const { message: updatedMsg } = await apiClient.toggleMeetupInterest(
          msg.id,
          currentUser.id
        );
        replaceMessage(updatedMsg);
      } catch (err) {
        if (err instanceof ApiHttpError && (err.status === 409 || err.status === 404)) {
          removeMessages(new Set([msg.id]));
          showToast('That meetup has ended');
          return;
        }
        setFeedError(err instanceof Error ? err.message : 'Could not update your interest.');
      }
    },
    [currentUser, canPostToEvent, replaceMessage, removeMessages, showToast]
  );

  const handleCloseMeetup = useCallback(
    async (msg: EventChatMessage) => {
      if (!currentUser) return;
      if (confirmCloseId !== msg.id) {
        setConfirmCloseId(msg.id);
        return;
      }

      setConfirmCloseId(null);
      setFeedError(null);
      setClosingId(msg.id);
      try {
        await apiClient.closeMeetup(event.id, msg.id, currentUser);
        removeMessages(new Set([msg.id]));
        showToast('Meetup closed and removed');
        await soundFeedback.playTapTick();
      } catch (err) {
        if (err instanceof ApiHttpError && err.status === 404) {
          removeMessages(new Set([msg.id]));
          return;
        }
        setFeedError(err instanceof Error ? err.message : 'Could not close this meetup.');
      } finally {
        setClosingId(null);
      }
    },
    [currentUser, confirmCloseId, event.id, removeMessages, showToast]
  );

  const clearFilters = () => {
    setCharacterFilter('');
    setLocationFilter('ALL');
    setActivityFilter('ALL');
  };

  const showMeetupFilters = !(isEventArchived && meetupPostCount === 0);

  const composerElement = (
    <MeetupComposerForm
      eventId={event.id}
      canPostToEvent={canPostToEvent}
      isEventArchived={isEventArchived}
      openEntry={isOpenEvent(event)}
      locationOptions={locationOptions}
      senderRole={senderRole}
      onMessageCreated={handleMessageCreated}
    />
  );

  return (
    <div
      ref={boardRef}
      style={boardHeight ? { height: boardHeight } : undefined}
      className="grid min-h-[360px] gap-5 lg:grid-cols-12"
    >
      {toast}

      {isDesktop && (
        <div className="min-h-0 min-w-0 lg:col-span-5">
          <div className="h-full overflow-y-auto overscroll-contain rounded-2xl border border-line bg-surface p-4 sm:p-5">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <MessageSquare className="h-5 w-5 text-ink-muted" />
                <h2 className="text-base font-semibold text-ink">Cosplay &amp; Meetup Finder</h2>
              </div>
              <span className="text-xs font-medium text-ink-dim">Verified Board</span>
            </div>
            {composerElement}
          </div>
        </div>
      )}

      <ModalShell
        isOpen={!isDesktop && composerOpen}
        onClose={() => setComposerOpen(false)}
        title="Cosplay & Meetup Finder"
        subtitle="Verified Board"
        icon={<MessageSquare className="h-4 w-4" />}
        widthClass="max-w-lg"
      >
        <div className="-mt-3">{composerElement}</div>
      </ModalShell>

      <section
        aria-label="Live meetups"
        className="relative flex min-h-0 min-w-0 flex-col overflow-hidden rounded-2xl border border-line bg-recess/60 lg:col-span-7"
      >
        <MeetupFeedToolbar
          activeMeetupCount={activeMeetupCount}
          isDesktop={isDesktop}
          showMeetupFilters={showMeetupFilters}
          characterFilter={characterFilter}
          locationFilter={locationFilter}
          activityFilter={activityFilter}
          filtersActive={filtersActive}
          locationOptions={locationOptions}
          pinnedAnnouncements={pinnedAnnouncements}
          currentUserId={currentUser?.id}
          canPostToEvent={canPostToEvent}
          feedError={feedError}
          onOpenComposer={() => setComposerOpen(true)}
          onCharacterFilterChange={setCharacterFilter}
          onLocationFilterChange={setLocationFilter}
          onActivityFilterChange={setActivityFilter}
          onClearFilters={clearFilters}
          onToggleInterested={(msg) => void handleToggleInterested(msg)}
          onDismissFeedError={() => setFeedError(null)}
        />

        <div
          ref={feedRef}
          onScroll={handleFeedScroll}
          role="feed"
          aria-busy={false}
          aria-label="Meetup posts"
          tabIndex={0}
          className={`min-h-0 flex-1 space-y-2 overflow-y-auto overscroll-contain scroll-smooth px-2.5 pt-3 ${
            showBackToTop ? 'pb-16' : 'pb-3'
          } focus:outline-none focus-visible:ring-2 focus-visible:ring-brand/40 sm:px-3`}
        >
          {feedMessages.length === 0 ? (
            <div className="flex h-full min-h-[160px] items-center justify-center rounded-2xl border border-dashed border-line px-4 text-center text-xs text-ink-muted">
              {isEventArchived && meetupPostCount === 0
                ? 'No meetup posts were made during this event.'
                : filtersActive
                  ? 'No matching meetup requests.'
                  : 'No active meetups right now. Be the first to post one!'}
            </div>
          ) : (
            feedMessages.map((msg) =>
              msg.message_type === 'admin_announcement' ? (
                <article
                  key={msg.id}
                  className="rounded-2xl border border-line border-l-[3px] border-l-gold bg-surface px-3.5 py-3"
                >
                  <AnnouncementContent
                    msg={msg}
                    currentUserId={currentUser?.id}
                    canPostToEvent={canPostToEvent}
                    onToggleInterested={(item) => void handleToggleInterested(item)}
                  />
                </article>
              ) : (
                <MeetupCard
                  key={msg.id}
                  msg={msg}
                  avatarSrc={avatarByUserId.get(msg.sender_user_id)}
                  currentUserId={currentUser?.id}
                  viewerIsOrganizer={viewerIsOrganizer}
                  isEventArchived={isEventArchived}
                  canPostToEvent={canPostToEvent}
                  isFresh={msg.id === freshMeetupId}
                  isClosing={closingId === msg.id}
                  isConfirmingClose={confirmCloseId === msg.id}
                  onToggleInterested={handleToggleInterested}
                  onCloseMeetup={handleCloseMeetup}
                />
              )
            )
          )}
        </div>

        {showBackToTop && (
          <button
            type="button"
            onClick={() => scrollFeedToTop()}
            className="absolute bottom-3 left-1/2 z-10 inline-flex min-h-[36px] -translate-x-1/2 items-center gap-1.5 rounded-full border border-line-strong bg-overlay px-3.5 text-xs font-semibold text-ink shadow-lg shadow-black/30 transition hover:bg-raised"
          >
            <ArrowUp className="h-3.5 w-3.5" aria-hidden="true" />
            Newest
          </button>
        )}
      </section>
    </div>
  );
};