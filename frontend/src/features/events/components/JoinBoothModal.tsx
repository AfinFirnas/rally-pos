import React, { useMemo, useState } from 'react';
import { Store, Ticket, X } from 'lucide-react';
import { useApp } from '../../../context/AppContext';
import { findUserBrands } from '../../../lib/booths';
import { soundFeedback } from '../../../lib/soundFeedback';
import { ApiHttpError } from '../../../services/apiClient';
import { DemoTicketPills } from './DemoTicketPills';
import { ModalShell } from '../../../components/ModalShell';
import type { Event } from '../../../types/types';

interface JoinBoothModalProps {
  event: Event | null;
  onClose: () => void;
  onJoined: (eventId: string) => void;
}

const inputClass =
  'min-h-[44px] w-full rounded-xl border border-line-strong bg-recess px-3.5 py-2.5 text-sm uppercase text-ink placeholder-ink-dim placeholder:normal-case focus:border-brand focus:outline-none';

/**
 * Phase 11 per-event booth check-in. The Tenant brand (menu, QRIS, summary)
 * already exists on the account, so only the event-specific details are asked:
 * the organizer's Booth Event Ticket Code and the Booth No.
 */
export const JoinBoothModal: React.FC<JoinBoothModalProps> = ({ event, onClose, onJoined }) => {
  if (!event) return null;
  return <JoinBoothForm key={event.id} event={event} onClose={onClose} onJoined={onJoined} />;
};

const JoinBoothForm: React.FC<{
  event: Event;
  onClose: () => void;
  onJoined: (eventId: string) => void;
}> = ({ event, onClose, onJoined }) => {
  const { currentUser, dataset, joinEventAsBooth } = useApp();
  const brands = useMemo(
    () => (currentUser ? findUserBrands(dataset, currentUser.id) : []),
    [dataset, currentUser]
  );
  const [tenantId, setTenantId] = useState(() => brands[0]?.id ?? '');
  const [ticketCode, setTicketCode] = useState('');
  const [boothNumber, setBoothNumber] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [boothError, setBoothError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const brand = brands.find((b) => b.id === tenantId) ?? brands[0] ?? null;
  const menuCount = brand
    ? dataset.tenant_items.filter((i) => i.tenant_id === brand.id && i.is_active).length
    : 0;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!ticketCode.trim()) {
      setError('Please enter the Booth Event Ticket Code from the organizer.');
      document.getElementById('join-booth-code')?.focus();
      return;
    }
    if (!boothNumber.trim()) {
      setBoothError('Please enter your Booth No. (e.g. E-04).');
      document.getElementById('join-booth-number')?.focus();
      return;
    }
    setError(null);
    setBoothError(null);
    setSubmitting(true);
    try {
      await soundFeedback.unlockAudioContext();
      await joinEventAsBooth({
        eventId: event.id,
        ticketUid: ticketCode,
        boothNumber,
        tenantId: brand?.id,
      });
      await soundFeedback.playSuccessChime();
      onJoined(event.id);
    } catch (err) {
      await soundFeedback.playErrorTone();
      const raw = err instanceof Error ? err.message : 'Unable to check your booth in.';
      const message = raw.replace(/Ticket UID/gi, 'Event Ticket Code');
      // 409 on the booth number ("Booth A-01 is already taken") belongs to that field.
      if (err instanceof ApiHttpError && err.status === 409 && /booth (no\.|number)|already taken/i.test(raw)) {
        setBoothError(message);
      } else {
        setError(message);
      }
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <ModalShell
      isOpen
      onClose={onClose}
      title="Join as Booth"
      subtitle={event.name}
      icon={<Store className="h-4 w-4" />}
      footer={
        <div className="flex items-center justify-end gap-2">
          <button
            type="button"
            onClick={onClose}
            className="min-h-[44px] rounded-xl border border-line-strong px-4 py-2 text-xs font-semibold text-ink-soft hover:bg-raised"
          >
            Cancel
          </button>
          <button
            type="submit"
            form="join-booth-form"
            disabled={submitting || !brand}
            className="tm-disabled inline-flex min-h-[44px] items-center gap-2 rounded-xl bg-brand px-5 py-2 text-xs font-bold text-on-brand transition hover:bg-brand-hover"
          >
            <Store className="h-3.5 w-3.5" aria-hidden="true" />
            <span>{submitting ? 'Checking in…' : 'Check In Booth'}</span>
          </button>
        </div>
      }
    >
      {brand && (
        <div className="mb-4 rounded-xl border border-line bg-recess px-3.5 py-2.5 text-xs text-ink-muted">
          {brands.length > 1 ? (
            <>
              <label htmlFor="join-booth-brand" className="mb-1 block font-semibold text-ink">
                Tenant brand
              </label>
              <select
                id="join-booth-brand"
                value={brand.id}
                onChange={(e) => setTenantId(e.target.value)}
                className="tm-input min-h-[40px] w-full px-2.5 text-sm"
              >
                {brands.map((b) => (
                  <option key={b.id} value={b.id}>
                    {b.brand_name}
                  </option>
                ))}
              </select>
            </>
          ) : (
            <p className="font-semibold text-ink">{brand.brand_name}</p>
          )}
          <p className="mt-1">
            Reuses your saved menu ({menuCount} {menuCount === 1 ? 'item' : 'items'})
            {brand.qris_payload ? ', QRIS' : ''} and booth summary.
          </p>
        </div>
      )}

      {error && (
        <div
          role="alert"
          className="mb-4 rounded-xl border border-danger/40 bg-danger/10 px-3.5 py-2.5 text-xs font-medium text-ink"
        >
          {error}
        </div>
      )}

      <form id="join-booth-form" onSubmit={handleSubmit} noValidate className="space-y-4">
        <div>
          <label htmlFor="join-booth-code" className="mb-1.5 block text-xs font-semibold text-ink">
            Booth Event Ticket Code
          </label>
          <div className="relative">
            <Ticket
              className="pointer-events-none absolute left-3.5 top-1/2 h-4 w-4 -translate-y-1/2 text-ink-dim"
              aria-hidden="true"
            />
            <input
              id="join-booth-code"
              type="text"
              value={ticketCode}
              autoComplete="off"
              onChange={(e) => {
                setTicketCode(e.target.value.toUpperCase());
                if (error) setError(null);
              }}
              placeholder="From the organizer"
              className={`${inputClass} pl-10 pr-10 font-mono`}
            />
            {ticketCode && (
              <button
                type="button"
                onClick={() => setTicketCode('')}
                className="absolute right-1.5 top-1/2 flex h-9 w-9 -translate-y-1/2 items-center justify-center rounded-lg text-ink-muted hover:bg-raised hover:text-ink"
                aria-label="Clear booth ticket code"
              >
                <X className="h-4 w-4" />
              </button>
            )}
          </div>
          <DemoTicketPills
            eventId={event.id}
            role="merchant"
            className="mt-2"
            onPick={(code) => {
              setTicketCode(code);
              setError(null);
            }}
          />
        </div>

        <div>
          <label htmlFor="join-booth-number" className="mb-1.5 block text-xs font-semibold text-ink">
            Booth No.
          </label>
          <input
            id="join-booth-number"
            type="text"
            value={boothNumber}
            maxLength={20}
            autoComplete="off"
            aria-invalid={Boolean(boothError)}
            aria-describedby={boothError ? 'join-booth-number-error' : undefined}
            onChange={(e) => {
              setBoothNumber(e.target.value.toUpperCase());
              if (boothError) setBoothError(null);
            }}
            placeholder="e.g. E-04"
            className={inputClass}
          />
          {boothError && (
            <p id="join-booth-number-error" role="alert" className="mt-1.5 text-[11px] font-medium text-danger">
              {boothError}
            </p>
          )}
        </div>
      </form>
    </ModalShell>
  );
};
