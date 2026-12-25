import React, { memo } from 'react';
import { MapPin, Megaphone, Pin, Tag, Timer, UserCheck, XCircle } from 'lucide-react';
import {
  canCloseMeetup,
  formatMeetupCountdown,
  isCountdownUrgent,
  meetupMsLeft,
} from '../../lib/meetupTimers';
import { useNow } from '../../lib/useNow';
import type { EventChatMessage } from '../../types/types';
import { UserAvatar } from '../UserAvatar';
import { ROLE_META, formatClock } from './meetupBoardConstants';

interface InterestedPillProps {
  msg: EventChatMessage;
  currentUserId: string | undefined;
  disabled: boolean;
  onToggle: (msg: EventChatMessage) => void;
}

const InterestedPill: React.FC<InterestedPillProps> = ({
  msg,
  currentUserId,
  disabled,
  onToggle,
}) => {
  const isInterested = currentUserId ? msg.interested_user_ids.includes(currentUserId) : false;

  return (
    <button
      type="button"
      disabled={disabled}
      onClick={() => onToggle(msg)}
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

/** The only part of a card that ticks. */
const MeetupCountdownBadge: React.FC<{ msg: EventChatMessage }> = ({ msg }) => {
  const nowMs = useNow(Boolean(msg.expires_at));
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

interface MeetupCardProps {
  msg: EventChatMessage;
  avatarSrc: string | null | undefined;
  currentUserId: string | undefined;
  viewerIsOrganizer: boolean;
  isEventArchived: boolean;
  canPostToEvent: boolean;
  isFresh: boolean;
  isClosing: boolean;
  isConfirmingClose: boolean;
  onToggleInterested: (msg: EventChatMessage) => void;
  onCloseMeetup: (msg: EventChatMessage) => void;
}

export const MeetupCard: React.FC<MeetupCardProps> = memo(({
  msg,
  avatarSrc,
  currentUserId,
  viewerIsOrganizer,
  isEventArchived,
  canPostToEvent,
  isFresh,
  isClosing,
  isConfirmingClose,
  onToggleInterested,
  onCloseMeetup,
}) => {
  const isOwnPost = Boolean(currentUserId && msg.sender_user_id === currentUserId);
  const canClose = !isEventArchived && canCloseMeetup(msg, currentUserId, viewerIsOrganizer);
  const role = ROLE_META[msg.sender_role] ?? ROLE_META.buyer;

  return (
    <article
      data-meetup-id={msg.id}
      aria-label={`Meetup by ${msg.sender_username}`}
      className={`rounded-2xl border border-line bg-surface px-3.5 py-3 transition-colors hover:border-line-strong ${
        isFresh ? 'motion-enter' : ''
      } ${isClosing ? 'opacity-60' : ''}`}
    >
      <header className="flex items-center gap-2">
        <UserAvatar
          name={msg.sender_username}
          src={avatarSrc}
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
        <MeetupCountdownBadge msg={msg} />
      </header>

      <p className="mt-2 text-[14px] leading-relaxed text-ink-muted [overflow-wrap:anywhere]">
        Looking for <strong className="font-semibold text-ink">{msg.target_character}</strong>
        {msg.target_activity && (
          <>
            {' '}
            for <strong className="font-semibold text-ink">{msg.target_activity}</strong>
          </>
        )}
        {msg.target_location && (
          <>
            {' '}
            at <strong className="font-semibold text-ink">{msg.target_location}</strong>
          </>
        )}
        .
      </p>

      <footer className="mt-2.5 flex flex-wrap items-center gap-x-2 gap-y-2">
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
          {!isOwnPost && (
            <InterestedPill
              msg={msg}
              currentUserId={currentUserId}
              disabled={!canPostToEvent}
              onToggle={onToggleInterested}
            />
          )}
          {isOwnPost && canClose && (
            <span
              className="inline-flex min-h-[36px] items-center gap-1 rounded-full border border-line bg-recess px-2.5 text-xs font-semibold text-ink-muted tabular-nums"
              title="People interested in your meetup"
            >
              <UserCheck className="h-3.5 w-3.5" aria-hidden="true" />
              {msg.interested_user_ids.length}
            </span>
          )}
          {canClose && (
            <button
              type="button"
              disabled={isClosing}
              onClick={() => onCloseMeetup(msg)}
              aria-label={isConfirmingClose ? 'Confirm: close and delete this meetup' : 'Close Meetup'}
              className={`inline-flex min-h-[36px] items-center gap-1.5 rounded-full border px-3 py-1 text-xs font-semibold transition disabled:opacity-50 ${
                isConfirmingClose
                  ? 'border-danger/60 bg-danger/10 text-danger-300'
                  : 'border-line bg-raised text-ink-muted hover:border-danger/50 hover:text-danger-300'
              }`}
            >
              <XCircle className="h-3.5 w-3.5" aria-hidden="true" />
              <span>
                {isClosing ? 'Closing...' : isConfirmingClose ? 'Confirm close?' : 'Close Meetup'}
              </span>
            </button>
          )}
        </div>
      </footer>
    </article>
  );
});
MeetupCard.displayName = 'MeetupCard';

interface AnnouncementContentProps {
  msg: EventChatMessage;
  currentUserId: string | undefined;
  canPostToEvent: boolean;
  onToggleInterested: (msg: EventChatMessage) => void;
}

export const AnnouncementContent: React.FC<AnnouncementContentProps> = ({
  msg,
  currentUserId,
  canPostToEvent,
  onToggleInterested,
}) => (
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
      <div className="ml-auto shrink-0">
        <InterestedPill
          msg={msg}
          currentUserId={currentUserId}
          disabled={!canPostToEvent}
          onToggle={onToggleInterested}
        />
      </div>
    </div>
  </>
);