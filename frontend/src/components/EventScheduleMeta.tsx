import React from 'react';
import { CalendarDays, Clock, MapPin } from 'lucide-react';
import { getEventScheduleParts, hasEventSchedule } from '../features/events/eventSchedule';
import type { Event } from '../types/types';

interface EventScheduleMetaProps {
  event: Pick<Event, 'start_date' | 'end_date' | 'event_time' | 'venue_location'>;
  className?: string;
}

/**
 * Compact date · time · venue row (migration 008). Parts that are not set are
 * left out; renders nothing when the event has no schedule at all. Text uses
 * ink-muted (AA on every Sky Hours surface); icons are decorative.
 */
export const EventScheduleMeta: React.FC<EventScheduleMetaProps> = ({ event, className = '' }) => {
  const parts = getEventScheduleParts(event);
  if (!hasEventSchedule(parts)) return null;

  const items: Array<{ key: string; icon: React.ReactNode; label: string; text: string }> = [];
  if (parts.date) {
    items.push({ key: 'date', icon: <CalendarDays className="h-3.5 w-3.5" />, label: 'Date', text: parts.date });
  }
  if (parts.time) {
    items.push({ key: 'time', icon: <Clock className="h-3.5 w-3.5" />, label: 'Time', text: parts.time });
  }
  if (parts.location) {
    items.push({ key: 'location', icon: <MapPin className="h-3.5 w-3.5" />, label: 'Location', text: parts.location });
  }

  return (
    <dl className={`flex flex-wrap items-center gap-x-3.5 gap-y-1 text-xs text-ink-muted ${className}`}>
      {items.map((item) => (
        <div key={item.key} className="flex min-w-0 items-center gap-1">
          <dt className="shrink-0 text-ink-dim">
            <span aria-hidden="true">{item.icon}</span>
            <span className="sr-only">{item.label}</span>
          </dt>
          <dd className="min-w-0 truncate">{item.text}</dd>
        </div>
      ))}
    </dl>
  );
};
