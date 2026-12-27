import React, { useId, useState } from 'react';
import { Check, Copy, Eye, EyeOff, KeyRound, Pencil, RefreshCw, X } from 'lucide-react';
import { IdrInput } from '../../../components/IdrInput';
import { ModalShell } from '../../../components/ModalShell';
import { useCopyFeedback } from '../../../lib/useCopyFeedback';
import { randomVoidPin } from '../../../lib/voidPin';
import type { Event } from '../../../types/types';
import {
  EVENT_DESCRIPTION_MAX_LENGTH,
  EVENT_NAME_MAX_LENGTH,
  eventChanges,
  eventDraft,
  hasVoidPin,
  VOID_PIN_MAX_DIGITS,
  type EventChanges,
  type EventDraft,
} from '../eventEdit';
import { EVENT_TIME_MAX_LENGTH, VENUE_LOCATION_MAX_LENGTH } from '../eventSchedule';
import { CheckInModeField } from './CheckInModeField';
import { EventBannerField } from './EventBannerField';

const LABEL = 'mb-1 block text-xs font-semibold text-ink-soft';
const HINT = 'mt-1 text-[11px] leading-snug text-ink-muted';
const FIELD = 'tm-input min-h-[44px] w-full px-3 py-2 text-base sm:text-sm';

interface VoidPinFieldProps {
  event: Event;
  value: string;
  onChange: (pin: string) => void;
}

/** The current PIN (hidden until asked for) and a new one to replace it with. */
const VoidPinField: React.FC<VoidPinFieldProps> = ({ event, value, onChange }) => {
  const id = useId();
  const isSet = hasVoidPin(event);
  const [rotating, setRotating] = useState(!isSet);
  const [revealed, setRevealed] = useState(false);

  return (
    <section aria-labelledby={`${id}-title`} className="rounded-xl border border-line bg-recess/60 p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0">
          <h3 id={`${id}-title`} className="flex items-center gap-1.5 text-xs font-semibold text-ink-soft">
            <KeyRound className="h-3.5 w-3.5 text-ink-muted" aria-hidden="true" />
            Global Void PIN
          </h3>
          <p className="mt-0.5 flex items-center gap-1.5 text-sm text-ink">
            {isSet ? (
              <>
                Set
                <code className="font-mono text-ink-muted">{revealed ? event.admin_void_pin : '••••••'}</code>
                {event.admin_void_pin && (
                  <button
                    type="button"
                    onClick={() => setRevealed((shown) => !shown)}
                    aria-label={revealed ? 'Hide the current Void PIN' : 'Show the current Void PIN'}
                    aria-pressed={revealed}
                    className="flex h-8 w-8 items-center justify-center rounded-lg text-ink-muted hover:bg-raised hover:text-ink"
                  >
                    {revealed ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                  </button>
                )}
              </>
            ) : (
              'Not set'
            )}
          </p>
        </div>
        {isSet && (
          <button
            type="button"
            aria-expanded={rotating}
            onClick={() => {
              setRotating((open) => !open);
              onChange('');
            }}
            className="tm-btn-secondary min-h-[40px] px-3 py-2 text-xs"
          >
            <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
            {rotating ? 'Keep current PIN' : 'Rotate PIN'}
          </button>
        )}
      </div>

      {rotating && (
        <div className="mt-3">
          <label htmlFor={`${id}-pin`} className={LABEL}>
            New Void PIN
          </label>
          <div className="flex gap-2">
            <input
              id={`${id}-pin`}
              type="text"
              inputMode="numeric"
              autoComplete="off"
              maxLength={VOID_PIN_MAX_DIGITS}
              value={value}
              onChange={(e) => onChange(e.target.value.replace(/[^0-9]/g, ''))}
              placeholder="4 to 6 digits"
              className={`${FIELD} min-w-0 flex-1 font-mono tabular-nums`}
            />
            <button
              type="button"
              onClick={() => onChange(randomVoidPin())}
              className="tm-btn-secondary min-h-[44px] shrink-0 px-3 text-xs"
            >
              Generate
            </button>
          </div>
          <p className={HINT}>
            {isSet
              ? 'Leave blank to keep the current PIN. The old PIN stops working as soon as you save.'
              : 'Booths need this PIN to void a sale.'}
          </p>
        </div>
      )}
    </section>
  );
};

export interface EditEventFormProps {
  event: Event;
  draft: EventDraft;
  onChange: (draft: EventDraft) => void;
  formId: string;
  onSubmit: (e: React.FormEvent) => void;
  disabled?: boolean;
  /** The Event Banner section. It saves on its own, not with the form. */
  banner?: React.ReactNode;
}

/** Every setting an organizer may change on an existing event. */
export const EditEventForm: React.FC<EditEventFormProps> = ({
  event,
  draft,
  onChange,
  formId,
  onSubmit,
  disabled = false,
  banner,
}) => {
  const set = (changes: Partial<EventDraft>) => onChange({ ...draft, ...changes });
  const field = (name: string) => `${formId}-${name}`;

  return (
    <form id={formId} onSubmit={onSubmit} noValidate>
      <fieldset disabled={disabled} className="min-w-0 space-y-4">
        <div>
          <label htmlFor={field('title')} className={LABEL}>
            Event Title
          </label>
          <input
            id={field('title')}
            type="text"
            maxLength={EVENT_NAME_MAX_LENGTH}
            value={draft.name}
            onChange={(e) => set({ name: e.target.value })}
            className={FIELD}
          />
        </div>

        <div>
          <label htmlFor={field('description')} className={LABEL}>
            Description
          </label>
          <textarea
            id={field('description')}
            rows={3}
            maxLength={EVENT_DESCRIPTION_MAX_LENGTH}
            value={draft.description}
            onChange={(e) => set({ description: e.target.value })}
            className={FIELD}
          />
        </div>

        {banner}

        <div className="grid gap-4 sm:grid-cols-2">
          <div className="min-w-0">
            <label htmlFor={field('start')} className={LABEL}>
              Start Date
            </label>
            <input
              id={field('start')}
              type="date"
              value={draft.startDate}
              onChange={(e) => set({ startDate: e.target.value })}
              className={FIELD}
            />
          </div>
          <div className="min-w-0">
            <label htmlFor={field('end')} className={LABEL}>
              End Date <span className="font-normal text-ink-muted">(multi-day only)</span>
            </label>
            <input
              id={field('end')}
              type="date"
              min={draft.startDate || undefined}
              value={draft.endDate}
              onChange={(e) => set({ endDate: e.target.value })}
              className={FIELD}
            />
          </div>
          <div className="min-w-0">
            <label htmlFor={field('time')} className={LABEL}>
              Event Time
            </label>
            <input
              id={field('time')}
              type="text"
              maxLength={EVENT_TIME_MAX_LENGTH}
              value={draft.eventTime}
              onChange={(e) => set({ eventTime: e.target.value })}
              placeholder="10:00 – 18:00 WIB"
              className={FIELD}
            />
          </div>
          <div className="min-w-0">
            <label htmlFor={field('venue')} className={LABEL}>
              Venue
            </label>
            <input
              id={field('venue')}
              type="text"
              maxLength={VENUE_LOCATION_MAX_LENGTH}
              value={draft.venue}
              onChange={(e) => set({ venue: e.target.value })}
              className={FIELD}
            />
          </div>
        </div>

        <div>
          <label htmlFor={field('min-spend')} className={LABEL}>
            Min Spend / Stamp (Rp)
          </label>
          <IdrInput
            id={field('min-spend')}
            value={draft.minSpendIdr}
            onValueChange={(minSpendIdr) => set({ minSpendIdr })}
            aria-describedby={field('min-spend-hint')}
            className="min-h-[44px] rounded-xl"
            inputClassName="!text-base font-semibold sm:!text-sm"
          />
          <p id={field('min-spend-hint')} className={HINT}>
            Counts for sales from now on. Stamps visitors already have stay.
          </p>
        </div>

        <CheckInModeField
          name={field('check-in-mode')}
          value={draft.checkInMode}
          onChange={(checkInMode) => set({ checkInMode })}
          disabled={disabled}
        />

        <VoidPinField event={event} value={draft.newVoidPin} onChange={(newVoidPin) => set({ newVoidPin })} />
      </fieldset>
    </form>
  );
};

interface EditEventModalProps {
  /** Up to date, so a new banner shows. The other fields keep what the form opened with. */
  event: Event;
  onClose: () => void;
  /** Saves the changed fields; rejects with the message to show. */
  onSave: (changes: EventChanges) => Promise<void>;
  /** Both save right away and reject with the message to show. */
  onUploadBanner: (file: File) => Promise<void>;
  onRemoveBanner: () => Promise<void>;
}

/** Mounted while an event is being edited. */
export const EditEventModal: React.FC<EditEventModalProps> = ({
  event,
  onClose,
  onSave,
  onUploadBanner,
  onRemoveBanner,
}) => {
  const formId = useId();
  // A live update of the event must not overwrite a half-typed form.
  const [opened] = useState(event);
  const [draft, setDraft] = useState(() => eventDraft(event));
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [bannerBusy, setBannerBusy] = useState<'uploading' | 'removing' | null>(null);
  const [bannerError, setBannerError] = useState<string | null>(null);

  const changeBanner = async (busy: 'uploading' | 'removing', change: () => Promise<void>) => {
    setBannerError(null);
    setBannerBusy(busy);
    try {
      await change();
    } catch (err) {
      setBannerError(err instanceof Error ? err.message : 'The banner could not be saved.');
    } finally {
      setBannerBusy(null);
    }
  };

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (saving || bannerBusy) return;
    setError(null);
    setSaving(true);
    try {
      const changes = eventChanges(opened, draft);
      if (Object.keys(changes).length > 0) await onSave(changes);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not save the event.');
      setSaving(false);
    }
  };

  return (
    <ModalShell
      isOpen
      onClose={onClose}
      title="Edit Event"
      subtitle={opened.name}
      icon={<Pencil className="h-4 w-4" />}
      widthClass="max-w-xl"
      footer={
        <div className="space-y-3">
          {error && (
            <p
              role="alert"
              className="rounded-xl border border-danger-500/40 bg-danger-500/15 px-3 py-2 text-xs font-semibold text-danger-200"
            >
              {error}
            </p>
          )}
          <div className="flex justify-end gap-2">
            <button type="button" onClick={onClose} className="tm-btn-secondary min-h-[44px] px-4 text-sm">
              Cancel
            </button>
            <button
              type="submit"
              form={formId}
              disabled={saving || bannerBusy !== null}
              className="tm-btn-primary min-h-[44px] flex-1 px-5 text-sm sm:flex-none"
            >
              {saving ? 'Saving…' : 'Save Changes'}
            </button>
          </div>
        </div>
      }
    >
      <EditEventForm
        event={opened}
        draft={draft}
        onChange={setDraft}
        formId={formId}
        onSubmit={(e) => void submit(e)}
        disabled={saving}
        banner={
          <EventBannerField
            event={event}
            onPick={(file) => void changeBanner('uploading', () => onUploadBanner(file))}
            onRemove={() => void changeBanner('removing', onRemoveBanner)}
            busy={bannerBusy}
            error={bannerError}
            note="Saved right away, without Save Changes."
          />
        }
      />
    </ModalShell>
  );
};

/** The PIN that was just saved, to pass on to the booths. Shown until dismissed. */
export const NewVoidPinBanner: React.FC<{ eventName: string; pin: string; onDismiss: () => void }> = ({
  eventName,
  pin,
  onDismiss,
}) => {
  const { copiedKey, copy } = useCopyFeedback();
  return (
    <div
      role="status"
      data-testid="new-void-pin"
      className="mb-3 flex flex-wrap items-center gap-3 rounded-xl border border-success-500/40 bg-success-500/10 px-3 py-2.5"
    >
      <div className="min-w-0 flex-1 basis-48">
        <p className="text-xs font-semibold text-ink">New Void PIN for {eventName}</p>
        <p className="mt-0.5 text-[11px] text-ink-muted">Tell your booths. The old PIN no longer works.</p>
      </div>
      <code className="font-mono text-xl font-semibold tabular-nums tracking-widest text-ink">{pin}</code>
      <div className="flex items-center gap-1">
        <button
          type="button"
          onClick={() => void copy(pin)}
          className="tm-btn-secondary min-h-[40px] px-3 text-xs"
          aria-label={`Copy the new Void PIN for ${eventName}`}
        >
          {copiedKey ? <Check className="h-4 w-4" aria-hidden="true" /> : <Copy className="h-4 w-4" aria-hidden="true" />}
          {copiedKey ? 'Copied' : 'Copy'}
        </button>
        <button
          type="button"
          onClick={onDismiss}
          aria-label="Dismiss the new Void PIN"
          className="flex h-10 w-10 items-center justify-center rounded-lg text-ink-muted hover:bg-raised hover:text-ink"
        >
          <X className="h-4 w-4" />
        </button>
      </div>
    </div>
  );
};
