import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowUp,
  ChevronDown,
  MapPin,
  Tag,
  Megaphone,
  MessageSquare,
  Pin,
  Plus,
  Search,
  Send,
  Timer,
  UserCheck,
  X,
  XCircle,
} from 'lucide-react';
import { useApp } from '../../context/AppContext';
import { buildEventBooths } from '../../lib/booths';
import {
  MEETUP_DURATION_DEFAULT_MINUTES,
  MEETUP_DURATION_MAX_MINUTES,
  MEETUP_DURATION_MIN_MINUTES,
  MEETUP_DURATION_PRESETS,
  canCloseMeetup,
  clampMeetupDuration,
  formatMeetupCountdown,
  getMeetupStatus,
  isCountdownUrgent,
  meetupMsLeft,
} from '../../lib/meetupTimers';
import { soundFeedback } from '../../lib/soundFeedback';
import { useNow } from '../../lib/useNow';
import { useViewportFillHeight } from '../../lib/useViewportFillHeight';
import { LG_MEDIA_QUERY, useMediaQuery } from '../../lib/useMediaQuery';
import { ApiHttpError, apiClient } from '../../services/apiClient';
import { isOrganizer } from '../../features/identity/roles';
import { ModalShell } from '../ModalShell';
import { UserAvatar } from '../UserAvatar';
import { useToast } from '../Toast';
import type {
  ChatSenderRole,
  ClientDataset,
  Event,
  EventChatMessage,
} from '../../types/types';

interface EventGroupChatPanelProps {
  event: Event;
  dataset: ClientDataset;
  onDatasetChange: (updater: (prev: ClientDataset) => ClientDataset) => void;
}

const POPULAR_CHARACTER_CHIPS = [
  'Naruto',
  'Luffy',
  'Ahri',
  'Leon',
  'Gojo Satoru',
  'Hatsune Miku',
] as const;

const ACTIVITY_TAGS = [
  'Photoshoot',
  'Group Meetup',
  'Merch Trade',
  'Reels / TikTok Collab',
  'Hangout',
] as const;

const ROLE_META: Record<ChatSenderRole, { label: string; pill: string }> = {
  buyer: { label: 'Visitor', pill: 'border-line bg-raised text-ink-muted' },
  merchant: { label: 'Tenant', pill: 'border-brand/40 bg-brand/10 text-brand-highlight' },
  organizer: { label: 'Organizer', pill: 'border-gold/40 bg-gold/10 text-gold-ink' },
};

const formatClock = (iso: string) =>
  new Date(iso).toLocaleTimeString('id-ID', { hour: '2-digit', minute: '2-digit' });

const formatPresetLabel = (minutes: number) =>
  minutes % 60 === 0 ? `${minutes / 60}h` : `${minutes}m`;

const pillBase = 'rounded-lg border text-xs font-semibold transition';
const pillIdle = 'border-line bg-raised text-ink-muted hover:border-line-strong hover:text-ink';
const pillActive = 'border-brand bg-brand/15 text-ink';

export const EventGroupChatPanel: React.FC<EventGroupChatPanelProps> = ({
  event,
  dataset,
  onDatasetChange,
}) => {
  const { currentUser, activeViewMode } = useApp();

  // Cosplay & Meetup Finder State
  const [targetCharacter, setTargetCharacter] = useState('');
  const [targetLocation, setTargetLocation] = useState('');
  const [targetActivity, setTargetActivity] = useState<string>(ACTIVITY_TAGS[0]);
  // Duration: a preset pill, or 'custom' with the minutes typed in.
  const [durationChoice, setDurationChoice] = useState<number | 'custom'>(
    MEETUP_DURATION_DEFAULT_MINUTES
  );
  const [customMinutesRaw, setCustomMinutesRaw] = useState('');

  // Organizer Announcement State
  const [announcementText, setAnnouncementText] = useState('');
  const [pinAnnouncement, setPinAnnouncement] = useState(true);
  const [composerMode, setComposerMode] = useState<'announcement' | 'looking_for'>(() =>
    isOrganizer(currentUser) ? 'announcement' : 'looking_for'
  );

  // Feed toolbar: filters + the pinned-announcements dropdown
  const [characterFilter, setCharacterFilter] = useState('');
  const [locationFilter, setLocationFilter] = useState('ALL');
  const [activityFilter, setActivityFilter] = useState('ALL');
  const [pinnedOpen, setPinnedOpen] = useState(false);
  const pinnedWrapRef = useRef<HTMLDivElement>(null);
  const pinnedButtonRef = useRef<HTMLButtonElement>(null);
  const [postingError, setPostingError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  // Live feed: shared 1-second ticker drives countdowns and expiry removal.
  const nowMs = useNow();
  const [feedError, setFeedError] = useState<string | null>(null);
  const [confirmCloseId, setConfirmCloseId] = useState<string | null>(null);
  const [closingId, setClosingId] = useState<string | null>(null);
  // The viewer's own just-posted meetup slides into the feed once.
  const [freshMeetupId, setFreshMeetupId] = useState<string | null>(null);
  const { showToast, toast } = useToast();
  // Below lg the composer lives in a slide-up sheet so the live feed comes first.
  const isDesktop = useMediaQuery(LG_MEDIA_QUERY);
  const [composerOpen, setComposerOpen] = useState(false);
  // Phase 14: WhatsApp-style board locked to the viewport; the feed scrolls inside.
  const boardRef = useRef<HTMLDivElement>(null);
  const feedRef = useRef<HTMLDivElement>(null);
  const boardHeight = useViewportFillHeight(boardRef);
  const [showBackToTop, setShowBackToTop] = useState(false);

  const scrollFeedToTop = (behavior: ScrollBehavior = 'smooth') => {
    feedRef.current?.scrollTo({ top: 0, behavior });
  };
  const handleFeedScroll = (e: React.UIEvent<HTMLDivElement>) => {
    const away = e.currentTarget.scrollTop > 320;
    setShowBackToTop((prev) => (prev === away ? prev : away));
  };

  /** Drop meetups from the local copy (closed / expired ones are deleted). */
  const removeMessages = (ids: ReadonlySet<string>) =>
    onDatasetChange((prev) => ({
      ...prev,
      event_chat_messages: prev.event_chat_messages.filter((m) => !ids.has(m.id)),
    }));

  // A pending "Confirm close?" reverts after a few seconds.
  useEffect(() => {
    if (!confirmCloseId) return undefined;
    const timer = setTimeout(() => setConfirmCloseId(null), 4000);
    return () => clearTimeout(timer);
  }, [confirmCloseId]);

  // The pinned dropdown closes on Escape (focus back to the pill) or an outside click.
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

  useEffect(() => {
    let active = true;
    void apiClient
      .getEventMeetups(event.id)
      .then((res) => {
        if (active && apiClient.isRemoteConfigured() && !apiClient.isFallbackActive()) {
          onDatasetChange((prev) => ({
            ...prev,
            event_chat_messages: [
              ...res.messages,
              ...prev.event_chat_messages.filter((m) => m.event_id !== event.id),
            ],
          }));
        }
      })
      .catch(() => {
        // Fallback seamlessly to local dataset messages
      });
    return () => {
      active = false;
    };
  }, [event.id, onDatasetChange]);

  const viewerIsOrganizer = isOrganizer(currentUser);
  const isEventArchived = event.status === 'archived';

  const eventBooths = useMemo(
    () =>
      buildEventBooths(dataset, event.id).sort((a, b) =>
        a.booth_number.localeCompare(b.booth_number)
      ),
    [dataset, event.id]
  );

  const locationOptions = useMemo(() => {
    const zones = event.meetup_locations ?? [];
    const boothLocations = eventBooths.map(
      (b) => `Booth ${b.booth_number} (${b.brand_name})`
    );
    return [...zones, ...boothLocations];
  }, [event.meetup_locations, eventBooths]);

  const effectiveLocation = locationOptions.includes(targetLocation)
    ? targetLocation
    : locationOptions[0] ?? '';

  const canPostToEvent = useMemo(() => {
    if (!currentUser || isEventArchived) return false;
    if (isOrganizer(currentUser)) return true;
    const hasParticipant = dataset.event_participants.some(
      (p) => p.event_id === event.id && p.user_id === currentUser.id
    );
    const hasBooth = eventBooths.some((b) => b.owner_user_id === currentUser.id);
    return hasParticipant || hasBooth;
  }, [currentUser, isEventArchived, dataset.event_participants, eventBooths, event.id]);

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
        .filter((m) => m.event_id === event.id)
        .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at)),
    [dataset.event_chat_messages, event.id]
  );

  // Pinned announcements live behind the toolbar's "N Pinned" pill and ignore
  // the feed filters, so the count never changes while someone is filtering.
  const pinnedAnnouncements = useMemo(
    () =>
      allEventMessages.filter((m) => m.message_type === 'admin_announcement' && m.is_pinned),
    [allEventMessages]
  );

  const filtersActive =
    characterFilter.trim() !== '' || locationFilter !== 'ALL' || activityFilter !== 'ALL';

  const unpinnedMessages = useMemo(() => {
    const needle = characterFilter.trim().toLowerCase();
    return allEventMessages.filter((msg) => {
      if (msg.message_type === 'admin_announcement') {
        // Unpinned announcements show in the feed only while nothing is filtered.
        return !msg.is_pinned && !filtersActive;
      }
      if (needle && !(msg.target_character ?? '').toLowerCase().includes(needle)) return false;
      if (locationFilter !== 'ALL' && msg.target_location !== locationFilter) return false;
      if (activityFilter !== 'ALL' && msg.target_activity !== activityFilter) return false;
      return true;
    });
  }, [allEventMessages, characterFilter, locationFilter, activityFilter, filtersActive]);

  // Phase 14: only live posts exist. Announcements never expire; a meetup
  // that closes or expires is deleted, so there is no "ended" list.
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

  // The moment a meetup expires (by this device's clock) it leaves the local
  // copy too; the server / Demo store deletes it and tells everyone else.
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
    // Demo Mode: purge the persisted store as well (synced mode: the server's
    // fetch-time purge + periodic cleanup broadcast meetup.deleted).
    if (apiClient.isFallbackActive() || !apiClient.isRemoteConfigured()) {
      void apiClient.getEventMeetups(event.id).catch(() => undefined);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [expiredIdsKey, event.id]);

  const avatarByUserId = useMemo(
    () => new Map(dataset.users.map((u) => [u.id, u.avatar_url ?? null])),
    [dataset.users]
  );

  const effectiveDuration =
    durationChoice === 'custom' ? clampMeetupDuration(customMinutesRaw) : durationChoice;

  // Meetup (looking_for) posts for this event, regardless of filters.
  const meetupPostCount = useMemo(
    () => allEventMessages.filter((m) => m.message_type === 'looking_for').length,
    [allEventMessages]
  );
  // Nothing to filter on an archived event that never had meetup posts.
  const showMeetupFilters = !(isEventArchived && meetupPostCount === 0);
  const showToolbar = showMeetupFilters || pinnedAnnouncements.length > 0;

  const handleSelectCharacterChip = (char: string) => {
    // Tapping an already-selected chip always keeps it active (never wipes input)
    setTargetCharacter(char);
    if (postingError) setPostingError(null);
  };

  const handlePostAnnouncement = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!currentUser || !viewerIsOrganizer) return;
    const cleanText = announcementText.trim();
    if (!cleanText) {
      setPostingError('Please write an announcement message before posting.');
      return;
    }

    setPostingError(null);
    setSubmitting(true);
    try {
      const { message: newMsg } = await apiClient.createMeetupMessage(
        event.id,
        {
          message_type: 'admin_announcement',
          announcement_text: cleanText,
          is_pinned: pinAnnouncement,
          sender_role: 'organizer',
        },
        currentUser
      );

      onDatasetChange((prev) => ({
        ...prev,
        event_chat_messages: [newMsg, ...prev.event_chat_messages],
      }));
      setAnnouncementText('');
      setComposerOpen(false);
      await soundFeedback.playTapTick();
    } catch (err) {
      setPostingError(
        err instanceof Error ? err.message : 'Unable to post announcement.'
      );
    } finally {
      setSubmitting(false);
    }
  };

  const handlePostLookingFor = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!currentUser || !canPostToEvent) return;

    const cleanChar = targetCharacter.trim();
    if (cleanChar.length < 2) {
      setPostingError('Please pick a character chip or enter a character name (2+ characters).');
      return;
    }
    if (effectiveDuration === null) {
      setPostingError(
        `Enter a duration between ${MEETUP_DURATION_MIN_MINUTES} and ${MEETUP_DURATION_MAX_MINUTES} minutes.`
      );
      return;
    }

    setPostingError(null);
    setSubmitting(true);
    try {
      const { message: newMsg } = await apiClient.createMeetupMessage(
        event.id,
        {
          message_type: 'looking_for',
          target_character: cleanChar,
          target_location: effectiveLocation,
          target_activity: targetActivity,
          sender_role: senderRole,
          duration_minutes: effectiveDuration,
        },
        currentUser
      );

      onDatasetChange((prev) => ({
        ...prev,
        event_chat_messages: [newMsg, ...prev.event_chat_messages],
      }));
      setFreshMeetupId(newMsg.id);
      // New post lands at the top of the feed: glide there.
      requestAnimationFrame(() => scrollFeedToTop());
      setTargetCharacter('');
      setComposerOpen(false);
      showToast('Meetup posted');
      await soundFeedback.playTapTick();
    } catch (err) {
      setPostingError(
        err instanceof Error ? err.message : 'Unable to post meetup request.'
      );
    } finally {
      setSubmitting(false);
    }
  };

  const replaceMessage = (updatedMsg: EventChatMessage) =>
    onDatasetChange((prev) => ({
      ...prev,
      event_chat_messages: prev.event_chat_messages.map((m) =>
        m.id === updatedMsg.id ? updatedMsg : m
      ),
    }));

  const handleToggleInterested = async (msg: EventChatMessage) => {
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
        // It ended (and was deleted) a moment ago.
        removeMessages(new Set([msg.id]));
        showToast('That meetup has ended');
        return;
      }
      setFeedError(err instanceof Error ? err.message : 'Could not update your interest.');
    }
  };

  // First tap arms the button ("Confirm close?"), the second closes the meetup.
  const handleCloseMeetup = async (msg: EventChatMessage) => {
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
        removeMessages(new Set([msg.id])); // already gone
        return;
      }
      setFeedError(err instanceof Error ? err.message : 'Could not close this meetup.');
    } finally {
      setClosingId(null);
    }
  };

  const renderCountdown = (msg: EventChatMessage) => {
    const msLeft = meetupMsLeft(msg, nowMs);
    if (msLeft === null) {
      return (
        <span className="text-[11px] text-ink-dim tabular-nums">{formatClock(msg.created_at)}</span>
      );
    }
    const urgent = isCountdownUrgent(msLeft);
    return (
      <span
        className={`inline-flex shrink-0 items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-semibold tabular-nums ${
          urgent ? 'border-gold/40 bg-gold/10 text-gold-ink' : 'border-line bg-recess text-ink-muted'
        }`}
        title={`Posted ${formatClock(msg.created_at)} · ends ${formatClock(msg.expires_at ?? '')}`}
      >
        <Timer className="h-3 w-3" aria-hidden="true" />
        {formatMeetupCountdown(msLeft)}
      </span>
    );
  };

  const renderInterestedPill = (msg: EventChatMessage, disabled: boolean) => {
    const isInterested = currentUser ? msg.interested_user_ids.includes(currentUser.id) : false;
    return (
      <button
        type="button"
        disabled={disabled}
        onClick={() => void handleToggleInterested(msg)}
        aria-pressed={isInterested}
        className={`inline-flex min-h-[36px] shrink-0 items-center gap-1.5 rounded-full border px-3 py-1 text-xs font-semibold tabular-nums transition disabled:cursor-not-allowed disabled:opacity-50 ${
          isInterested
            ? 'border-brand/60 bg-brand/15 text-ink'
            : 'border-line bg-raised text-ink-muted hover:border-line-strong hover:text-ink'
        }`}
      >
        <UserCheck className="h-3.5 w-3.5" aria-hidden="true" />
        <span>Interested ({msg.interested_user_ids.length})</span>
      </button>
    );
  };

  // Chat-message card (Phase 14): who + countdown on top, the full-width
  // message in the middle, location/activity chips + actions at the bottom.
  const renderMeetupCard = (msg: EventChatMessage) => {
    const isOwnPost = Boolean(currentUser && msg.sender_user_id === currentUser.id);
    const canClose =
      !isEventArchived && canCloseMeetup(msg, currentUser?.id, viewerIsOrganizer);
    const role = ROLE_META[msg.sender_role] ?? ROLE_META.buyer;
    const confirming = confirmCloseId === msg.id;

    return (
      <article
        key={msg.id}
        data-meetup-id={msg.id}
        aria-label={`Meetup by ${msg.sender_username}`}
        className={`rounded-2xl border border-line bg-surface px-3.5 py-3 transition hover:border-line-strong ${
          msg.id === freshMeetupId ? 'motion-enter' : ''
        } ${closingId === msg.id ? 'opacity-60' : ''}`}
      >
        {/* Top row: avatar, name, role | countdown */}
        <header className="flex items-center gap-2">
          <UserAvatar
            name={msg.sender_username}
            src={avatarByUserId.get(msg.sender_user_id)}
            className="h-8 w-8 shrink-0 rounded-full border border-line"
            initialClassName="text-xs"
          />
          <div className="flex min-w-0 flex-1 items-center gap-1.5">
            <span className="min-w-0 truncate text-sm font-semibold text-ink">
              {msg.sender_username}
            </span>
            <span
              className={`inline-flex shrink-0 items-center rounded-full border px-1.5 py-px text-[10px] font-semibold ${role.pill}`}
            >
              {role.label}
            </span>
          </div>
          {renderCountdown(msg)}
        </header>

        {/* Middle: the message itself, full card width */}
        <p className="mt-2 text-[14px] leading-relaxed text-ink-muted [overflow-wrap:anywhere]">
          Looking for <strong className="font-semibold text-ink">{msg.target_character}</strong>
          {msg.target_activity ? (
            <>
              {' '}for <strong className="font-semibold text-ink">{msg.target_activity}</strong>
            </>
          ) : null}
          {msg.target_location ? (
            <>
              {' '}at <strong className="font-semibold text-ink">{msg.target_location}</strong>
            </>
          ) : null}
          .
        </p>

        {/* Bottom row: chips | actions */}
        <footer className="mt-2.5 flex flex-wrap items-center gap-x-2 gap-y-2">
          {/* min-w: when the actions are too wide (own post: count + Close),
              they wrap under the chips instead of squeezing them. */}
          <div className="flex min-w-[6.5rem] flex-1 flex-wrap items-center gap-1.5">
            {msg.target_location && (
              <span className="inline-flex min-w-0 max-w-full items-center gap-1 rounded-full border border-line bg-recess px-2 py-0.5 text-[11px] font-medium text-ink-muted">
                <MapPin className="h-3 w-3 shrink-0" aria-hidden="true" />
                <span className="truncate">{msg.target_location}</span>
              </span>
            )}
            {msg.target_activity && (
              <span className="inline-flex min-w-0 max-w-full items-center gap-1 rounded-full border border-line bg-recess px-2 py-0.5 text-[11px] font-medium text-ink-muted">
                <Tag className="h-3 w-3 shrink-0" aria-hidden="true" />
                <span className="truncate">{msg.target_activity}</span>
              </span>
            )}
          </div>
          <div className="ml-auto flex shrink-0 items-center gap-2">
            {isOwnPost && !canClose && (
              <span className="text-[11px] text-ink-dim tabular-nums">
                {msg.interested_user_ids.length} interested
              </span>
            )}
            {!isOwnPost && renderInterestedPill(msg, !canPostToEvent)}
            {isOwnPost && canClose && (
              <span
                className="inline-flex min-h-[36px] items-center gap-1 rounded-full border border-line bg-recess px-2.5 text-xs font-semibold text-ink-muted tabular-nums"
                title="People interested in your meetup"
              >
                <UserCheck className="h-3.5 w-3.5" aria-hidden="true" />
                {msg.interested_user_ids.length}
              </span>
            )}
            {/* Poster (or an organizer) can close: that deletes the meetup. */}
            {canClose && (
              <button
                type="button"
                disabled={closingId === msg.id}
                onClick={() => void handleCloseMeetup(msg)}
                aria-label={confirming ? 'Confirm: close and delete this meetup' : 'Close Meetup'}
                className={`inline-flex min-h-[36px] items-center gap-1.5 rounded-full border px-3 py-1 text-xs font-semibold transition disabled:opacity-50 ${
                  confirming
                    ? 'border-danger/60 bg-danger/10 text-danger-300'
                    : 'border-line bg-raised text-ink-muted hover:border-danger/50 hover:text-danger-300'
                }`}
              >
                <XCircle className="h-3.5 w-3.5" aria-hidden="true" />
                <span>
                  {closingId === msg.id
                    ? 'Closing...'
                    : confirming
                      ? 'Confirm close?'
                      : 'Close Meetup'}
                </span>
              </button>
            )}
          </div>
        </footer>
      </article>
    );
  };

  // Same chat rhythm for official announcements (feed + pinned dropdown).
  const renderAnnouncement = (msg: EventChatMessage) => (
    <>
      <div className="flex items-center gap-2 text-xs">
        <Megaphone className="h-4 w-4 shrink-0 text-gold-ink" aria-hidden="true" />
        <span className="min-w-0 truncate font-semibold text-ink">Official Announcement</span>
        {msg.is_pinned && (
          <span className="inline-flex shrink-0 items-center gap-0.5 text-[11px] text-ink-dim">
            <Pin className="h-3 w-3" aria-hidden="true" /> Pinned
          </span>
        )}
        <span className="ml-auto shrink-0 text-[11px] text-ink-dim tabular-nums">
          {formatClock(msg.created_at)}
        </span>
      </div>
      <p className="mt-2 text-[14px] leading-relaxed text-ink [overflow-wrap:anywhere]">
        {msg.announcement_text}
      </p>
      <div className="mt-2.5 flex flex-wrap items-center gap-2">
        <span className="min-w-0 flex-1 truncate text-[11px] text-ink-dim">{msg.sender_username}</span>
        <div className="ml-auto shrink-0">{renderInterestedPill(msg, !canPostToEvent)}</div>
      </div>
    </>
  );

  const clearFilters = () => {
    setCharacterFilter('');
    setLocationFilter('ALL');
    setActivityFilter('ALL');
  };

  // Rendered once: in the desktop left column, or in the mobile sheet (never
  // both, so the form's element ids stay unique).
  const composerBody = (
    <>
          {viewerIsOrganizer && (
            <div className="tm-seg mt-3 grid w-full grid-cols-2">
              <button
                type="button"
                onClick={() => {
                  setComposerMode('announcement');
                  setPostingError(null);
                }}
                className={`tm-seg-btn min-h-[36px] py-1.5 ${composerMode === 'announcement' ? 'tm-seg-btn-active' : ''}`}
              >
                Announcement
              </button>
              <button
                type="button"
                onClick={() => {
                  setComposerMode('looking_for');
                  setPostingError(null);
                }}
                className={`tm-seg-btn min-h-[36px] py-1.5 ${composerMode === 'looking_for' ? 'tm-seg-btn-active' : ''}`}
              >
                Meetup Request
              </button>
            </div>
          )}

          {postingError && (
            <div
              role="alert"
              className="mt-3 rounded-xl border border-danger/40 bg-danger/10 px-3.5 py-2.5 text-xs font-medium text-ink"
            >
              {postingError}
            </div>
          )}

          {!canPostToEvent ? (
            <div className="mt-4 rounded-xl border border-line bg-recess p-4 text-xs text-ink-muted">
              {isEventArchived
                ? 'This event has ended. Meetup posts are read-only.'
                : 'Check in with an Event Ticket Code to post or join meetups.'}
            </div>
          ) : viewerIsOrganizer && composerMode === 'announcement' ? (
            <form onSubmit={handlePostAnnouncement} noValidate className="mt-4 space-y-3">
              <div>
                <label
                  htmlFor="admin-announcement-text"
                  className="mb-1.5 block text-xs font-semibold text-ink-muted"
                >
                  Official Organizer Announcement
                </label>
                <textarea
                  id="admin-announcement-text"
                  rows={4}
                  value={announcementText}
                  onChange={(e) => {
                    setAnnouncementText(e.target.value);
                    if (postingError) setPostingError(null);
                  }}
                  placeholder="Share stage schedules, Gold Boost alerts, or closing reminders..."
                  className="tm-input w-full px-3.5 py-2.5 text-sm"
                />
              </div>

              <label className="flex min-h-[36px] items-center gap-2 text-xs text-ink-muted">
                <input
                  type="checkbox"
                  checked={pinAnnouncement}
                  onChange={(e) => setPinAnnouncement(e.target.checked)}
                  className="h-4 w-4 rounded border-line bg-recess accent-brand"
                />
                <span>Pin announcement to top of board</span>
              </label>

              <button
                type="submit"
                disabled={submitting}
                className="tm-btn-primary min-h-[44px] w-full gap-2 px-4 py-2.5 text-xs"
              >
                <Megaphone className="h-4 w-4" />
                <span>{submitting ? 'Publishing...' : 'Publish Announcement'}</span>
              </button>
            </form>
          ) : (
            <form onSubmit={handlePostLookingFor} noValidate className="mt-4 space-y-3.5">
              {/* 1. Cosplayer / Character */}
              <div>
                <label
                  htmlFor="chat-character"
                  className="mb-1.5 block text-xs font-semibold text-ink"
                >
                  1. Cosplayer / Character
                </label>
                <div className="relative">
                  <input
                    id="chat-character"
                    type="text"
                    value={targetCharacter}
                    onChange={(e) => {
                      setTargetCharacter(e.target.value);
                      if (postingError) setPostingError(null);
                    }}
                    placeholder="Type a character or tap a tag..."
                    className="tm-input min-h-[40px] w-full py-2 pl-3.5 pr-11 text-sm"
                  />
                  {targetCharacter && (
                    <button
                      type="button"
                      onClick={() => setTargetCharacter('')}
                      className="absolute right-1 top-1/2 flex h-8 w-8 -translate-y-1/2 items-center justify-center rounded-lg text-ink-dim transition hover:bg-raised hover:text-ink"
                      aria-label="Clear character"
                    >
                      <X className="h-4 w-4" />
                    </button>
                  )}
                </div>

                {/* One row of quick tags; scrolls sideways (no scrollbar) on narrow screens. */}
                <div className="no-scrollbar mt-2 flex gap-1.5 overflow-x-auto">
                  {POPULAR_CHARACTER_CHIPS.map((char) => {
                    const isSelected =
                      targetCharacter.trim().toLowerCase() === char.toLowerCase();
                    return (
                      <button
                        key={char}
                        type="button"
                        onClick={() => handleSelectCharacterChip(char)}
                        aria-pressed={isSelected}
                        className={`${pillBase} shrink-0 whitespace-nowrap px-2.5 py-1.5 ${
                          isSelected ? pillActive : pillIdle
                        }`}
                      >
                        {char}
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* 2. Location / Booth + 3. Duration side by side */}
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div className="min-w-0">
                  <label
                    htmlFor="chat-location"
                    className="mb-1.5 block text-xs font-semibold text-ink"
                  >
                    2. Location / Booth
                  </label>
                  <select
                    id="chat-location"
                    value={effectiveLocation}
                    onChange={(e) => setTargetLocation(e.target.value)}
                    className="tm-input h-9 w-full truncate px-3 text-xs"
                  >
                    {locationOptions.map((loc) => (
                      <option key={loc} value={loc}>
                        {loc}
                      </option>
                    ))}
                  </select>
                </div>

                <div className="min-w-0">
                  <span
                    id="chat-duration-label"
                    className="mb-1.5 block text-xs font-semibold text-ink"
                  >
                    3. Duration
                  </span>
                  <div
                    role="radiogroup"
                    aria-labelledby="chat-duration-label"
                    className="grid h-9 grid-cols-5 gap-1"
                  >
                    {MEETUP_DURATION_PRESETS.map((minutes) => (
                      <button
                        key={minutes}
                        type="button"
                        role="radio"
                        aria-checked={durationChoice === minutes}
                        aria-label={`${minutes} minutes`}
                        onClick={() => {
                          setDurationChoice(minutes);
                          if (postingError) setPostingError(null);
                        }}
                        className={`${pillBase} min-w-0 px-1 tabular-nums ${
                          durationChoice === minutes ? pillActive : pillIdle
                        }`}
                      >
                        {formatPresetLabel(minutes)}
                      </button>
                    ))}
                    <label
                      className={`${pillBase} flex min-w-0 items-center ${
                        durationChoice === 'custom' ? pillActive : pillIdle
                      }`}
                      title={`Custom: ${MEETUP_DURATION_MIN_MINUTES}-${MEETUP_DURATION_MAX_MINUTES} minutes`}
                    >
                      <span className="sr-only">
                        Custom duration in minutes ({MEETUP_DURATION_MIN_MINUTES}-
                        {MEETUP_DURATION_MAX_MINUTES})
                      </span>
                      <input
                        type="number"
                        inputMode="numeric"
                        min={MEETUP_DURATION_MIN_MINUTES}
                        max={MEETUP_DURATION_MAX_MINUTES}
                        step={1}
                        value={customMinutesRaw}
                        onFocus={() => setDurationChoice('custom')}
                        onChange={(e) => {
                          setCustomMinutesRaw(e.target.value);
                          setDurationChoice('custom');
                          if (postingError) setPostingError(null);
                        }}
                        onBlur={() => {
                          const clamped = clampMeetupDuration(customMinutesRaw);
                          if (clamped !== null) setCustomMinutesRaw(String(clamped));
                        }}
                        placeholder="min"
                        className="h-full w-full min-w-0 bg-transparent text-center tabular-nums text-ink placeholder:font-medium placeholder:text-ink-dim focus:outline-none [appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none"
                      />
                    </label>
                  </div>
                </div>
              </div>

              {/* 4. Activity */}
              <div>
                <span className="mb-1.5 block text-xs font-semibold text-ink">
                  4. Activity
                </span>
                <div className="flex flex-wrap gap-1.5">
                  {ACTIVITY_TAGS.map((act) => (
                    <button
                      key={act}
                      type="button"
                      onClick={() => setTargetActivity(act)}
                      aria-pressed={targetActivity === act}
                      className={`${pillBase} px-2.5 py-1.5 ${
                        targetActivity === act ? pillActive : pillIdle
                      }`}
                    >
                      {act}
                    </button>
                  ))}
                </div>
              </div>

              <button
                type="submit"
                disabled={submitting}
                className="tm-btn-primary min-h-[44px] w-full gap-2 px-4 py-2.5 text-xs"
              >
                <Send className="h-3.5 w-3.5" />
                <span>{submitting ? 'Posting...' : 'Post Meetup Request'}</span>
              </button>
            </form>
          )}
    </>
  );

  return (
    // Phase 14: viewport-locked board. The page itself never scrolls here; the
    // meetup feed scrolls inside its own container, chat-style.
    <div
      ref={boardRef}
      style={boardHeight ? { height: boardHeight } : undefined}
      className="grid min-h-[360px] gap-5 lg:grid-cols-12"
    >
      {toast}
      {/* Left 5 Cols (lg+): Cosplay & Meetup Finder, scrolling on its own if tall. */}
      {isDesktop && (
      <div className="min-h-0 min-w-0 lg:col-span-5">
        <div className="h-full overflow-y-auto overscroll-contain rounded-2xl border border-line bg-surface p-4 sm:p-5">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <MessageSquare className="h-5 w-5 text-ink-muted" />
              <h2 className="text-base font-semibold text-ink">
                Cosplay &amp; Meetup Finder
              </h2>
            </div>
            <span className="text-xs font-medium text-ink-dim">
              Verified Board
            </span>
          </div>

          {composerBody}
        </div>
      </div>
      )}

      {/* Below lg: the composer opens as a slide-up sheet from "+ Post Meetup". */}
      <ModalShell
        isOpen={!isDesktop && composerOpen}
        onClose={() => setComposerOpen(false)}
        title="Cosplay & Meetup Finder"
        subtitle="Verified Board"
        icon={<MessageSquare className="h-4 w-4" />}
        widthClass="max-w-lg"
      >
        <div className="-mt-3">{composerBody}</div>
      </ModalShell>

      {/* Right 7 Cols: the live meetup feed (fixed header + scrolling feed) */}
      <section
        aria-label="Live meetups"
        className="relative flex min-h-0 min-w-0 flex-col overflow-hidden rounded-2xl border border-line bg-recess/60 lg:col-span-7"
      >
        {/* Fixed header strip: title + Post (mobile), search, filters, pinned */}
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
                onClick={() => {
                  setPostingError(null);
                  setComposerOpen(true);
                }}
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
                      onChange={(e) => setCharacterFilter(e.target.value)}
                      placeholder="Search character..."
                      aria-label="Search meetups by character"
                      className="tm-input h-9 w-full pl-8 pr-8 text-xs"
                    />
                    {characterFilter && (
                      <button
                        type="button"
                        onClick={() => setCharacterFilter('')}
                        className="absolute right-1 top-1/2 flex h-7 w-7 -translate-y-1/2 items-center justify-center rounded-md text-ink-dim hover:text-ink"
                        aria-label="Clear character search"
                      >
                        <X className="h-3.5 w-3.5" />
                      </button>
                    )}
                  </div>

                  <select
                    value={locationFilter}
                    onChange={(e) => setLocationFilter(e.target.value)}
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
                    onChange={(e) => setActivityFilter(e.target.value)}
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
                      onClick={clearFilters}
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
                // Not positioned: the dropdown anchors to the full header width.
                <div ref={pinnedWrapRef} className="shrink-0">
                  <button
                    ref={pinnedButtonRef}
                    type="button"
                    onClick={() => setPinnedOpen((prev) => !prev)}
                    aria-expanded={pinnedOpen}
                    aria-controls="pinned-announcements"
                    aria-label={`${pinnedAnnouncements.length} pinned announcements`}
                    className={`inline-flex h-9 items-center gap-1 rounded-full border px-2.5 text-xs sm:gap-1.5 sm:px-3 font-semibold tabular-nums text-gold-ink transition ${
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
                          {renderAnnouncement(msg)}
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
                onClick={() => setFeedError(null)}
                className="shrink-0 text-ink-dim hover:text-ink"
                aria-label="Dismiss"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          )}
        </div>

        {/* Scrolling feed: newest on top, scrolls inside the board only */}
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
                  {renderAnnouncement(msg)}
                </article>
              ) : (
                renderMeetupCard(msg)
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
