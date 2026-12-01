import React, { useEffect, useMemo, useState } from 'react';
import {
  ChevronDown,
  Filter,
  MapPin,
  Megaphone,
  MessageSquare,
  Pin,
  Search,
  Send,
  Sparkles,
  Tag,
  UserCheck,
  Users,
  X,
} from 'lucide-react';
import { useApp } from '../../context/AppContext';
import { buildEventBooths } from '../../lib/booths';
import { soundFeedback } from '../../lib/soundFeedback';
import { apiClient } from '../../services/apiClient';
import { isOrganizer } from '../../lib/roles';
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

  // Organizer Announcement State
  const [announcementText, setAnnouncementText] = useState('');
  const [pinAnnouncement, setPinAnnouncement] = useState(true);
  const [composerMode, setComposerMode] = useState<'announcement' | 'looking_for'>(() =>
    isOrganizer(currentUser) ? 'announcement' : 'looking_for'
  );

  // Feed Filters
  const [characterFilter, setCharacterFilter] = useState('');
  const [locationFilter, setLocationFilter] = useState('ALL');
  const [activityFilter, setActivityFilter] = useState('ALL');
  const [pinnedExpanded, setPinnedExpanded] = useState(false);
  const [postingError, setPostingError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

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

  const eventMessages = useMemo(() => {
    const all = dataset.event_chat_messages.filter((m) => m.event_id === event.id);

    const filtered = all.filter((msg) => {
      if (msg.message_type === 'admin_announcement') {
        return locationFilter === 'ALL' && activityFilter === 'ALL' && !characterFilter.trim();
      }
      if (
        characterFilter.trim() &&
        !(msg.target_character ?? '')
          .toLowerCase()
          .includes(characterFilter.trim().toLowerCase())
      ) {
        return false;
      }
      if (locationFilter !== 'ALL' && msg.target_location !== locationFilter) {
        return false;
      }
      if (activityFilter !== 'ALL' && msg.target_activity !== activityFilter) {
        return false;
      }
      return true;
    });

    return filtered.sort((a, b) => {
      if (a.is_pinned !== b.is_pinned) return a.is_pinned ? -1 : 1;
      return Date.parse(b.created_at) - Date.parse(a.created_at);
    });
  }, [
    dataset.event_chat_messages,
    event.id,
    characterFilter,
    locationFilter,
    activityFilter,
  ]);

  // Pinned announcements collapse into one banner strip above the feed.
  const pinnedAnnouncements = useMemo(
    () => eventMessages.filter((m) => m.message_type === 'admin_announcement' && m.is_pinned),
    [eventMessages]
  );
  const feedMessages = useMemo(
    () => eventMessages.filter((m) => !(m.message_type === 'admin_announcement' && m.is_pinned)),
    [eventMessages]
  );

  // Meetup (looking_for) posts for this event, regardless of filters.
  const meetupPostCount = useMemo(
    () =>
      dataset.event_chat_messages.filter(
        (m) => m.event_id === event.id && m.message_type === 'looking_for'
      ).length,
    [dataset.event_chat_messages, event.id]
  );
  // Nothing to filter on an archived event that never had meetup posts.
  const showMeetupFilters = !(isEventArchived && meetupPostCount === 0);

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
        },
        currentUser
      );

      onDatasetChange((prev) => ({
        ...prev,
        event_chat_messages: [newMsg, ...prev.event_chat_messages],
      }));
      setTargetCharacter('');
      await soundFeedback.playTapTick();
    } catch (err) {
      setPostingError(
        err instanceof Error ? err.message : 'Unable to post meetup request.'
      );
    } finally {
      setSubmitting(false);
    }
  };

  const handleToggleInterested = async (msg: EventChatMessage) => {
    if (!currentUser || !canPostToEvent) return;
    await soundFeedback.playTapTick();

    const { message: updatedMsg } = await apiClient.toggleMeetupInterest(
      msg.id,
      currentUser.id
    );

    onDatasetChange((prev) => ({
      ...prev,
      event_chat_messages: prev.event_chat_messages.map((m) =>
        m.id === updatedMsg.id ? updatedMsg : m
      ),
    }));
  };

  const renderAnnouncementBody = (msg: EventChatMessage) => {
    const isInterested = currentUser ? msg.interested_user_ids.includes(currentUser.id) : false;
    return (
      <>
        <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
          <div className="flex items-center gap-2 font-semibold text-ink">
            <Megaphone className="h-3.5 w-3.5 text-gold" />
            <span>Official Announcement</span>
            {msg.is_pinned && (
              <span className="inline-flex items-center gap-0.5 font-medium text-ink-dim">
                &middot; <Pin className="h-3 w-3" /> Pinned
              </span>
            )}
          </div>
          <span className="text-[11px] text-ink-dim tabular-nums">
            {msg.sender_username} &middot;{' '}
            {new Date(msg.created_at).toLocaleTimeString('id-ID', {
              hour: '2-digit',
              minute: '2-digit',
            })}
          </span>
        </div>

        <p className="mt-2 text-sm leading-relaxed text-ink">{msg.announcement_text}</p>

        <div className="mt-2.5 flex items-center justify-end">
          <button
            type="button"
            disabled={!canPostToEvent}
            onClick={() => void handleToggleInterested(msg)}
            aria-pressed={isInterested}
            className={`inline-flex min-h-[36px] items-center gap-1.5 rounded-xl border px-3 py-1.5 text-xs font-semibold tabular-nums transition disabled:opacity-50 ${
              isInterested
                ? 'border-brand/60 bg-brand/15 text-ink'
                : 'border-line bg-raised text-ink-muted hover:border-line-strong hover:text-ink'
            }`}
          >
            <UserCheck className="h-3.5 w-3.5" />
            <span>
              {isInterested ? 'Interested ✓' : "I'm Interested"} ({msg.interested_user_ids.length})
            </span>
          </button>
        </div>
      </>
    );
  };

  return (
    <div className="grid gap-5 lg:grid-cols-12">
      {/* Left 5 Cols: Cosplay & Meetup Finder */}
      <div className="lg:col-span-5">
        <div className="rounded-2xl border border-line bg-surface p-4 sm:p-5">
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

          {viewerIsOrganizer && (
            <div className="tm-seg mt-3 grid w-full grid-cols-2">
              <button
                type="button"
                onClick={() => {
                  setComposerMode('announcement');
                  setPostingError(null);
                }}
                className={`tm-seg-btn min-h-[38px] py-1.5 ${composerMode === 'announcement' ? 'tm-seg-btn-active' : ''}`}
              >
                Announcement
              </button>
              <button
                type="button"
                onClick={() => {
                  setComposerMode('looking_for');
                  setPostingError(null);
                }}
                className={`tm-seg-btn min-h-[38px] py-1.5 ${composerMode === 'looking_for' ? 'tm-seg-btn-active' : ''}`}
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
                  className="h-4 w-4 rounded border-line bg-canvas accent-brand"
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
            <form onSubmit={handlePostLookingFor} noValidate className="mt-4 space-y-4">
              <p className="text-xs text-ink-muted">
                Pick a character, venue spot, and activity to post a meetup card:
              </p>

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
                    className="tm-input min-h-[44px] w-full py-2 pl-3.5 pr-11 text-sm"
                  />
                  {targetCharacter && (
                    <button
                      type="button"
                      onClick={() => setTargetCharacter('')}
                      className="absolute right-1.5 top-1/2 flex h-9 w-9 -translate-y-1/2 items-center justify-center rounded-lg text-ink-dim transition hover:bg-raised hover:text-ink"
                      aria-label="Clear character"
                    >
                      <X className="h-4 w-4" />
                    </button>
                  )}
                </div>

                <div className="mt-2 flex flex-wrap gap-1.5">
                  {POPULAR_CHARACTER_CHIPS.map((char) => {
                    const isSelected =
                      targetCharacter.trim().toLowerCase() === char.toLowerCase();
                    return (
                      <button
                        key={char}
                        type="button"
                        onClick={() => handleSelectCharacterChip(char)}
                        aria-pressed={isSelected}
                        className={`min-h-[36px] rounded-lg border px-2.5 py-1 text-xs font-semibold transition ${
                          isSelected
                            ? 'border-brand bg-brand/15 text-ink'
                            : 'border-line bg-raised text-ink-muted hover:border-line-strong hover:text-ink'
                        }`}
                      >
                        {char}
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* 2. Location / Booth */}
              <div>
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
                  className="tm-input min-h-[44px] w-full px-3.5 py-2.5 text-sm"
                >
                  {locationOptions.map((loc) => (
                    <option key={loc} value={loc}>
                      {loc}
                    </option>
                  ))}
                </select>
              </div>

              {/* 3. Activity */}
              <div>
                <span className="mb-1.5 block text-xs font-semibold text-ink">
                  3. Activity
                </span>
                <div className="flex flex-wrap gap-1.5">
                  {ACTIVITY_TAGS.map((act) => (
                    <button
                      key={act}
                      type="button"
                      onClick={() => setTargetActivity(act)}
                      aria-pressed={targetActivity === act}
                      className={`min-h-[36px] rounded-lg border px-2.5 py-1.5 text-xs font-semibold transition ${
                        targetActivity === act
                          ? 'border-brand bg-brand/15 text-ink'
                          : 'border-line bg-raised text-ink-muted hover:border-line-strong hover:text-ink'
                      }`}
                    >
                      {act}
                    </button>
                  ))}
                </div>
              </div>

              {/* Live Preview */}
              <div className="rounded-xl border border-line bg-recess p-3 text-xs text-ink-muted">
                <p className="text-[11px] font-semibold uppercase tracking-wider text-ink-dim">Preview</p>
                <p className="mt-1 leading-relaxed">
                  &ldquo;Looking for{' '}
                  <strong className="font-semibold text-ink">
                    {targetCharacter.trim() || '[Character]'}
                  </strong>{' '}
                  at <strong className="font-semibold text-ink">{effectiveLocation}</strong> for{' '}
                  <strong className="font-semibold text-ink">{targetActivity}</strong>&rdquo;
                </p>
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
        </div>
      </div>

      {/* Right 7 Cols: Filterable Live Meetup Board */}
      <div className="space-y-4 lg:col-span-7">
        {/* Pinned announcements: one compact strip so meetup cards stay above the fold */}
        {pinnedAnnouncements.length > 0 && (
          <section className="overflow-hidden rounded-xl border border-line border-l-[3px] border-l-gold bg-surface">
            <button
              type="button"
              onClick={() => setPinnedExpanded((prev) => !prev)}
              aria-expanded={pinnedExpanded}
              aria-controls="pinned-announcements"
              className="flex min-h-[44px] w-full items-center gap-2 px-3.5 py-2 text-left text-xs transition hover:bg-raised/60"
            >
              <Megaphone className="h-3.5 w-3.5 shrink-0 text-gold" />
              <span className="shrink-0 font-semibold text-ink tabular-nums">
                {pinnedAnnouncements.length} Pinned{' '}
                {pinnedAnnouncements.length === 1 ? 'Announcement' : 'Announcements'}
              </span>
              <span className="min-w-0 flex-1 truncate text-ink-dim">
                {pinnedExpanded ? '' : pinnedAnnouncements[0].announcement_text}
              </span>
              <span className="inline-flex shrink-0 items-center gap-1 font-medium text-ink-muted">
                <span aria-hidden="true">&bull;</span>
                {pinnedExpanded ? 'Collapse' : 'Expand'}
                <ChevronDown
                  className={`h-3.5 w-3.5 transition-transform ${pinnedExpanded ? 'rotate-180' : ''}`}
                />
              </span>
            </button>
            {pinnedExpanded && (
              <div id="pinned-announcements" className="divide-y divide-line border-t border-line">
                {pinnedAnnouncements.map((msg) => (
                  <div key={msg.id} className="px-3.5 py-3">
                    {renderAnnouncementBody(msg)}
                  </div>
                ))}
              </div>
            )}
          </section>
        )}

        {/* Filters Bar */}
        {showMeetupFilters && (
          <div className="rounded-2xl border border-line bg-surface p-4">
            <div className="mb-2.5 flex items-center justify-between">
              <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-ink">
                <Filter className="h-3.5 w-3.5 text-ink-muted" />
                Filter Meetups
              </span>
              {(characterFilter || locationFilter !== 'ALL' || activityFilter !== 'ALL') && (
                <button
                  type="button"
                  onClick={() => {
                    setCharacterFilter('');
                    setLocationFilter('ALL');
                    setActivityFilter('ALL');
                  }}
                  className="text-xs font-semibold text-brand-hover hover:underline"
                >
                  Reset
                </button>
              )}
            </div>

            <div className="grid gap-2 sm:grid-cols-3">
              <div className="relative">
                <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-ink-dim" />
                <input
                  type="text"
                  value={characterFilter}
                  onChange={(e) => setCharacterFilter(e.target.value)}
                  placeholder="Character..."
                  className="tm-input min-h-[40px] w-full py-2 pl-8 pr-8 text-xs"
                />
                {characterFilter && (
                  <button
                    type="button"
                    onClick={() => setCharacterFilter('')}
                    className="absolute right-1.5 top-1/2 flex h-7 w-7 -translate-y-1/2 items-center justify-center rounded-md text-ink-dim hover:text-ink"
                    aria-label="Clear character filter"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                )}
              </div>

              <select
                value={locationFilter}
                onChange={(e) => setLocationFilter(e.target.value)}
                className="tm-input min-h-[40px] px-3 py-2 text-xs"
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
                className="tm-input min-h-[40px] px-3 py-2 text-xs"
              >
                <option value="ALL">All Activities</option>
                {ACTIVITY_TAGS.map((act) => (
                  <option key={act} value={act}>
                    {act}
                  </option>
                ))}
              </select>
            </div>
          </div>
        )}

        {/* Feed Messages */}
        <div className="space-y-3">
          {feedMessages.length === 0 ? (
            <div className="rounded-2xl border border-dashed border-line py-10 text-center text-xs text-ink-muted">
              {isEventArchived && meetupPostCount === 0
                ? 'No meetup posts were made during this event.'
                : 'No matching meetup requests yet.'}
            </div>
          ) : (
            feedMessages.map((msg) => {
              if (msg.message_type === 'admin_announcement') {
                return (
                  <article
                    key={msg.id}
                    className="rounded-2xl border border-line border-l-[3px] border-l-gold bg-surface p-4"
                  >
                    {renderAnnouncementBody(msg)}
                  </article>
                );
              }

              const isInterested = currentUser
                ? msg.interested_user_ids.includes(currentUser.id)
                : false;
              const roleLabel =
                msg.sender_role === 'merchant'
                  ? 'Booth'
                  : msg.sender_role === 'organizer'
                    ? 'Organizer'
                    : 'Attendee';

              return (
                <article
                  key={msg.id}
                  className="rounded-2xl border border-line bg-surface p-4 transition hover:border-line-strong"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2 text-xs">
                      <span className="text-sm font-semibold text-ink">
                        {msg.sender_username}
                      </span>
                      <span className="text-ink-dim" aria-hidden="true">
                        &middot;
                      </span>
                      <span className="font-medium text-ink-muted">{roleLabel}</span>
                    </div>
                    <span className="text-[11px] text-ink-dim tabular-nums">
                      {new Date(msg.created_at).toLocaleTimeString('id-ID', {
                        hour: '2-digit',
                        minute: '2-digit',
                      })}
                    </span>
                  </div>

                  <p className="mt-2.5 text-sm leading-relaxed text-ink-muted">
                    Looking for{' '}
                    <span className="inline-flex items-center gap-1 rounded-lg border border-line bg-raised px-2 py-0.5 font-semibold text-ink">
                      <Sparkles className="h-3 w-3 text-ink-muted" />
                      {msg.target_character}
                    </span>{' '}
                    at{' '}
                    <span className="inline-flex items-center gap-1 rounded-lg border border-line bg-raised px-2 py-0.5 font-medium text-ink">
                      <MapPin className="h-3 w-3 text-ink-muted" />
                      {msg.target_location}
                    </span>{' '}
                    for{' '}
                    <span className="inline-flex items-center gap-1 rounded-lg border border-line bg-raised px-2 py-0.5 font-medium text-ink">
                      <Tag className="h-3 w-3 text-ink-muted" />
                      {msg.target_activity}
                    </span>
                  </p>

                  <div className="mt-3 flex items-center justify-between gap-2 border-t border-line pt-2.5">
                    <span className="inline-flex items-center gap-1 text-xs text-ink-dim tabular-nums">
                      <Users className="h-3.5 w-3.5" />
                      {msg.interested_user_ids.length} interested
                    </span>
                    <button
                      type="button"
                      disabled={!canPostToEvent}
                      onClick={() => void handleToggleInterested(msg)}
                      aria-pressed={isInterested}
                      className={`inline-flex min-h-[38px] items-center gap-1.5 rounded-xl border px-3 py-1.5 text-xs font-semibold transition disabled:opacity-50 ${
                        isInterested
                          ? 'border-brand/60 bg-brand/15 text-ink'
                          : 'border-line bg-raised text-ink-muted hover:border-line-strong hover:text-ink'
                      }`}
                    >
                      <UserCheck className="h-3.5 w-3.5" />
                      <span>{isInterested ? 'Interested ✓' : "I'm Interested"}</span>
                    </button>
                  </div>
                </article>
              );
            })
          )}
        </div>
      </div>
    </div>
  );
};
