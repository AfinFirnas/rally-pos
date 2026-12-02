import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  ChevronDown,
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
import { LG_MEDIA_QUERY, useMediaQuery } from '../../lib/useMediaQuery';
import { apiClient } from '../../services/apiClient';
import { isOrganizer } from '../../lib/roles';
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

const ROLE_META: Record<ChatSenderRole, { label: string; dot: string }> = {
  buyer: { label: 'Visitor', dot: 'bg-ink-dim' },
  merchant: { label: 'Tenant', dot: 'bg-brand' },
  organizer: { label: 'Organizer', dot: 'bg-gold' },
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
  // Live feed: shared 1-second ticker drives countdowns and active/ended moves.
  const nowMs = useNow();
  const [showEnded, setShowEnded] = useState(false);
  const [feedError, setFeedError] = useState<string | null>(null);
  const [confirmCloseId, setConfirmCloseId] = useState<string | null>(null);
  const [closingId, setClosingId] = useState<string | null>(null);
  // The viewer's own just-posted meetup slides into the feed once.
  const [freshMeetupId, setFreshMeetupId] = useState<string | null>(null);
  const { showToast, toast } = useToast();
  // Below lg the composer lives in a slide-up sheet so the live feed comes first.
  const isDesktop = useMediaQuery(LG_MEDIA_QUERY);
  const [composerOpen, setComposerOpen] = useState(false);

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

  // Active feed: announcements (never expire) + open, unexpired meetups.
  // Ended: closed or expired meetups, behind the "Show ended (N)" toggle.
  const feedMessages = useMemo(
    () => unpinnedMessages.filter((m) => getMeetupStatus(m, nowMs) === 'active'),
    [unpinnedMessages, nowMs]
  );
  const endedMessages = useMemo(
    () => unpinnedMessages.filter((m) => getMeetupStatus(m, nowMs) !== 'active'),
    [unpinnedMessages, nowMs]
  );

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
      const { message: closedMsg } = await apiClient.closeMeetup(event.id, msg.id, currentUser);
      replaceMessage(closedMsg);
      showToast('Meetup closed');
      await soundFeedback.playTapTick();
    } catch (err) {
      setFeedError(err instanceof Error ? err.message : 'Could not close this meetup.');
    } finally {
      setClosingId(null);
    }
  };

  const renderCountdown = (msg: EventChatMessage) => {
    const msLeft = meetupMsLeft(msg, nowMs);
    if (msLeft === null) return null;
    const urgent = isCountdownUrgent(msLeft);
    return (
      <span
        className={`inline-flex shrink-0 items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-semibold tabular-nums ${
          urgent ? 'border-gold/40 bg-gold/10 text-gold-ink' : 'border-line bg-recess text-ink-muted'
        }`}
        title={`Ends at ${formatClock(msg.expires_at ?? '')}`}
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
        className={`inline-flex min-h-[32px] shrink-0 items-center gap-1.5 rounded-full border px-3 py-1 text-xs font-semibold tabular-nums transition disabled:cursor-not-allowed disabled:opacity-50 ${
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

  // Compact two-row card: who + timer on top, the request + action below.
  const renderMeetupCard = (msg: EventChatMessage) => {
    const status = getMeetupStatus(msg, nowMs);
    const ended = status !== 'active';
    const isOwnPost = Boolean(currentUser && msg.sender_user_id === currentUser.id);
    const canClose =
      !ended && !isEventArchived && canCloseMeetup(msg, currentUser?.id, viewerIsOrganizer);
    const role = ROLE_META[msg.sender_role] ?? ROLE_META.buyer;
    const confirming = confirmCloseId === msg.id;

    return (
      <article
        key={msg.id}
        className={`rounded-xl border border-line bg-surface px-3.5 py-2.5 transition ${
          ended ? 'opacity-60' : 'hover:border-line-strong'
        } ${msg.id === freshMeetupId ? 'motion-enter' : ''}`}
      >
        <div className="flex items-center gap-2">
          <UserAvatar
            name={msg.sender_username}
            src={avatarByUserId.get(msg.sender_user_id)}
            className="h-6 w-6 shrink-0 rounded-full border border-line"
            initialClassName="text-[10px]"
          />
          <span className="min-w-0 truncate text-sm font-semibold text-ink">
            {msg.sender_username}
          </span>
          <span className="inline-flex shrink-0 items-center gap-1 text-[11px] text-ink-dim">
            <span className={`h-1.5 w-1.5 rounded-full ${role.dot}`} aria-hidden="true" />
            {role.label}
          </span>
          <span className="ml-auto flex shrink-0 items-center gap-2">
            {ended ? (
              <span className="rounded-full border border-line bg-raised px-2 py-0.5 text-[11px] font-semibold text-ink-muted">
                {status === 'closed' ? 'Closed' : 'Ended'}
              </span>
            ) : (
              renderCountdown(msg)
            )}
            <span className="text-[11px] text-ink-dim tabular-nums">
              {formatClock(msg.created_at)}
            </span>
          </span>
        </div>

        <div className="mt-1.5 flex items-center gap-3">
          <p className="min-w-0 flex-1 text-[13px] leading-snug text-ink-muted">
            Looking for <strong className="font-semibold text-ink">{msg.target_character}</strong>{' '}
            at <strong className="font-semibold text-ink">{msg.target_location}</strong> for{' '}
            <strong className="font-semibold text-ink">{msg.target_activity}</strong>
          </p>
          <div className="flex shrink-0 items-center gap-2">
            {isOwnPost && (
              <span className="text-[11px] text-ink-dim tabular-nums">
                {msg.interested_user_ids.length} interested
              </span>
            )}
            {/* Poster (or an organizer) can close; organizers also keep Interested. */}
            {canClose && (
              <button
                type="button"
                disabled={closingId === msg.id}
                onClick={() => void handleCloseMeetup(msg)}
                className={`inline-flex min-h-[32px] items-center gap-1.5 rounded-full border px-3 py-1 text-xs font-semibold transition disabled:opacity-50 ${
                  confirming
                    ? 'border-danger/60 bg-danger/10 text-danger'
                    : 'border-line bg-raised text-ink-muted hover:border-danger/50 hover:text-danger'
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
            {!isOwnPost && renderInterestedPill(msg, !canPostToEvent || ended)}
          </div>
        </div>
      </article>
    );
  };

  // Same two-row rhythm for official announcements (feed + pinned dropdown).
  const renderAnnouncement = (msg: EventChatMessage) => (
    <>
      <div className="flex items-center gap-2 text-xs">
        <Megaphone className="h-3.5 w-3.5 shrink-0 text-gold-ink" aria-hidden="true" />
        <span className="font-semibold text-ink">Official Announcement</span>
        {msg.is_pinned && (
          <span className="inline-flex shrink-0 items-center gap-0.5 text-[11px] text-ink-dim">
            <Pin className="h-3 w-3" aria-hidden="true" /> Pinned
          </span>
        )}
        <span className="ml-auto min-w-0 truncate text-[11px] text-ink-dim tabular-nums">
          {msg.sender_username} &middot; {formatClock(msg.created_at)}
        </span>
      </div>
      <div className="mt-1.5 flex items-center gap-3">
        <p className="min-w-0 flex-1 text-[13px] leading-snug text-ink">
          {msg.announcement_text}
        </p>
        {renderInterestedPill(msg, !canPostToEvent)}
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
    <div className="grid gap-5 lg:grid-cols-12">
      {toast}
      {/* Left 5 Cols (lg+): Cosplay & Meetup Finder. Sticky on desktop and sized to fit
          a laptop screen; the max-height guard only scrolls on very short screens. */}
      {isDesktop && (
      <div className="min-w-0 lg:col-span-5">
        <div className="rounded-2xl border border-line bg-surface p-4 sm:p-5 lg:sticky lg:top-[116px] lg:max-h-[calc(100vh-132px)] lg:overflow-y-auto">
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

      {/* Right 7 Cols: Filterable Live Meetup Board */}
      <div className="min-w-0 space-y-3 lg:col-span-7">
        {!isDesktop && (
          <div className="flex items-center justify-between gap-2">
            <div className="flex min-w-0 items-center gap-2">
              <MessageSquare className="h-5 w-5 shrink-0 text-ink-muted" aria-hidden="true" />
              <h2 className="truncate text-base font-semibold text-ink">Live Meetups</h2>
            </div>
            <button
              type="button"
              onClick={() => {
                setPostingError(null);
                setComposerOpen(true);
              }}
              aria-haspopup="dialog"
              className="tm-btn-primary min-h-[44px] shrink-0 gap-1.5 px-4 py-2 text-xs"
            >
              <Plus className="h-4 w-4" aria-hidden="true" />
              <span>Post Meetup</span>
            </button>
          </div>
        )}
        {/* One slim toolbar: search | location | activity | N Pinned. Sticky on
            desktop; the ::before strip fills the gap up to the event sub-nav. */}
        {showToolbar && (
          <div className="relative z-20 border-b border-line bg-chrome pb-2 backdrop-blur-md lg:sticky lg:top-[116px] lg:before:absolute lg:before:inset-x-0 lg:before:bottom-full lg:before:h-4 lg:before:bg-chrome lg:before:backdrop-blur-md lg:before:content-['']">
            <div className="flex flex-wrap items-center gap-2 sm:flex-nowrap">
              {showMeetupFilters && (
                <>
                  <div className="relative min-w-0 basis-full sm:basis-auto sm:flex-1">
                    <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-ink-dim" />
                    <input
                      type="text"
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
                    className="tm-input h-9 min-w-0 flex-1 px-2.5 text-xs sm:w-40 sm:flex-none"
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
                    className="tm-input h-9 min-w-0 flex-1 px-2.5 text-xs sm:w-36 sm:flex-none"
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
                // Not positioned: the dropdown anchors to the full toolbar width.
                <div ref={pinnedWrapRef} className="shrink-0 sm:ml-auto">
                  <button
                    ref={pinnedButtonRef}
                    type="button"
                    onClick={() => setPinnedOpen((prev) => !prev)}
                    aria-expanded={pinnedOpen}
                    aria-controls="pinned-announcements"
                    className={`inline-flex h-9 items-center gap-1.5 rounded-full border px-3 text-xs font-semibold tabular-nums text-gold-ink transition ${
                      pinnedOpen
                        ? 'border-gold/60 bg-gold/15'
                        : 'border-gold/35 bg-gold/10 hover:border-gold/60'
                    }`}
                  >
                    <Pin className="h-3.5 w-3.5" aria-hidden="true" />
                    {pinnedAnnouncements.length} Pinned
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
                      className="absolute inset-x-0 top-full z-30 mt-1 max-h-[50vh] divide-y divide-line overflow-y-auto rounded-xl border border-line border-l-[3px] border-l-gold bg-surface shadow-2xl shadow-black/50"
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
          </div>
        )}

        {feedError && (
          <div
            role="alert"
            className="flex items-start justify-between gap-2 rounded-xl border border-danger/40 bg-danger/10 px-3.5 py-2.5 text-xs font-medium text-ink"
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

        {/* Feed Messages */}
        <div className="space-y-2">
          {feedMessages.length === 0 ? (
            <div className="rounded-2xl border border-dashed border-line py-10 text-center text-xs text-ink-muted">
              {isEventArchived && meetupPostCount === 0
                ? 'No meetup posts were made during this event.'
                : endedMessages.length > 0
                  ? 'No active meetups right now.'
                  : 'No matching meetup requests yet.'}
            </div>
          ) : (
            feedMessages.map((msg) =>
              msg.message_type === 'admin_announcement' ? (
                <article
                  key={msg.id}
                  className="rounded-xl border border-line border-l-[3px] border-l-gold bg-surface px-3.5 py-2.5"
                >
                  {renderAnnouncement(msg)}
                </article>
              ) : (
                renderMeetupCard(msg)
              )
            )
          )}
        </div>

        {/* Ended (closed / expired) meetups, collapsed by default */}
        {endedMessages.length > 0 && (
          <div className="pt-1">
            <button
              type="button"
              onClick={() => setShowEnded((prev) => !prev)}
              aria-expanded={showEnded}
              aria-controls="ended-meetups"
              className="mx-auto flex min-h-[36px] items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-semibold text-ink-muted transition hover:bg-raised hover:text-ink"
            >
              <span className="tabular-nums">
                {showEnded ? 'Hide ended' : 'Show ended'} ({endedMessages.length})
              </span>
              <ChevronDown
                className={`h-3.5 w-3.5 transition-transform ${showEnded ? 'rotate-180' : ''}`}
              />
            </button>
            {showEnded && (
              <div id="ended-meetups" className="mt-2 space-y-2">
                {endedMessages.map((msg) => renderMeetupCard(msg))}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
};
