import React, { useState } from 'react';
import { Megaphone, Send, X } from 'lucide-react';
import { useSession } from '../../context/AppContext';
import { isOrganizer } from '../../features/identity/roles';
import {
  MEETUP_DURATION_DEFAULT_MINUTES,
  MEETUP_DURATION_MAX_MINUTES,
  MEETUP_DURATION_MIN_MINUTES,
  MEETUP_DURATION_PRESETS,
  clampMeetupDuration,
} from '../../lib/meetupTimers';
import { soundFeedback } from '../../lib/soundFeedback';
import { apiClient } from '../../services/apiClient';
import type { ChatSenderRole, EventChatMessage } from '../../types/types';
import {
  ACTIVITY_TAGS,
  PILL_ACTIVE,
  PILL_BASE,
  PILL_IDLE,
  POPULAR_CHARACTER_CHIPS,
  formatPresetLabel,
} from './meetupBoardConstants';

interface MeetupComposerFormProps {
  eventId: string;
  canPostToEvent: boolean;
  isEventArchived: boolean;
  /** Visitors join this event by buying, without a ticket code. */
  openEntry: boolean;
  locationOptions: readonly string[];
  senderRole: ChatSenderRole;
  onMessageCreated: (msg: EventChatMessage, isMeetup: boolean) => void;
}

export const MeetupComposerForm: React.FC<MeetupComposerFormProps> = ({
  eventId,
  canPostToEvent,
  isEventArchived,
  openEntry,
  locationOptions,
  senderRole,
  onMessageCreated,
}) => {
  const { currentUser } = useSession();
  const viewerIsOrganizer = isOrganizer(currentUser);

  const [composerMode, setComposerMode] = useState<'announcement' | 'looking_for'>(() =>
    viewerIsOrganizer ? 'announcement' : 'looking_for'
  );
  const [targetCharacter, setTargetCharacter] = useState('');
  const [targetLocation, setTargetLocation] = useState('');
  const [targetActivity, setTargetActivity] = useState<string>(ACTIVITY_TAGS[0]);
  const [durationChoice, setDurationChoice] = useState<number | 'custom'>(
    MEETUP_DURATION_DEFAULT_MINUTES
  );
  const [customMinutesRaw, setCustomMinutesRaw] = useState('');
  const [announcementText, setAnnouncementText] = useState('');
  const [pinAnnouncement, setPinAnnouncement] = useState(true);
  const [postingError, setPostingError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const effectiveLocation = locationOptions.includes(targetLocation)
    ? targetLocation
    : locationOptions[0] ?? '';

  const effectiveDuration =
    durationChoice === 'custom' ? clampMeetupDuration(customMinutesRaw) : durationChoice;

  const clearError = () => {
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
      const { message } = await apiClient.createMeetupMessage(
        eventId,
        {
          message_type: 'admin_announcement',
          announcement_text: cleanText,
          is_pinned: pinAnnouncement,
          sender_role: 'organizer',
        },
        currentUser
      );
      setAnnouncementText('');
      onMessageCreated(message, false);
      await soundFeedback.playTapTick();
    } catch (err) {
      setPostingError(err instanceof Error ? err.message : 'Unable to post announcement.');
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
      const { message } = await apiClient.createMeetupMessage(
        eventId,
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
      setTargetCharacter('');
      onMessageCreated(message, true);
      await soundFeedback.playTapTick();
    } catch (err) {
      setPostingError(err instanceof Error ? err.message : 'Unable to post meetup request.');
    } finally {
      setSubmitting(false);
    }
  };

  return (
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
            : openEntry
              ? 'Meetups open with your first purchase at a booth, or when you check in with a ticket.'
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
                clearError();
              }}
              placeholder="Share stage schedules, Gold Spotlight alerts, or closing reminders..."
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
          <div>
            <label htmlFor="chat-character" className="mb-1.5 block text-xs font-semibold text-ink">
              1. Cosplayer / Character
            </label>
            <div className="relative">
              <input
                id="chat-character"
                type="text"
                value={targetCharacter}
                onChange={(e) => {
                  setTargetCharacter(e.target.value);
                  clearError();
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

            <div className="no-scrollbar mt-2 flex gap-1.5 overflow-x-auto">
              {POPULAR_CHARACTER_CHIPS.map((char) => {
                const isSelected = targetCharacter.trim().toLowerCase() === char.toLowerCase();
                return (
                  <button
                    key={char}
                    type="button"
                    onClick={() => {
                      setTargetCharacter(char);
                      clearError();
                    }}
                    aria-pressed={isSelected}
                    className={`${PILL_BASE} shrink-0 whitespace-nowrap px-2.5 py-1.5 ${
                      isSelected ? PILL_ACTIVE : PILL_IDLE
                    }`}
                  >
                    {char}
                  </button>
                );
              })}
            </div>
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div className="min-w-0">
              <label htmlFor="chat-location" className="mb-1.5 block text-xs font-semibold text-ink">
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
              <span id="chat-duration-label" className="mb-1.5 block text-xs font-semibold text-ink">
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
                      clearError();
                    }}
                    className={`${PILL_BASE} min-w-0 px-1 tabular-nums ${
                      durationChoice === minutes ? PILL_ACTIVE : PILL_IDLE
                    }`}
                  >
                    {formatPresetLabel(minutes)}
                  </button>
                ))}
                <label
                  className={`${PILL_BASE} flex min-w-0 items-center ${
                    durationChoice === 'custom' ? PILL_ACTIVE : PILL_IDLE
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
                      clearError();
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

          <div>
            <span className="mb-1.5 block text-xs font-semibold text-ink">4. Activity</span>
            <div className="flex flex-wrap gap-1.5">
              {ACTIVITY_TAGS.map((act) => (
                <button
                  key={act}
                  type="button"
                  onClick={() => setTargetActivity(act)}
                  aria-pressed={targetActivity === act}
                  className={`${PILL_BASE} px-2.5 py-1.5 ${
                    targetActivity === act ? PILL_ACTIVE : PILL_IDLE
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
};