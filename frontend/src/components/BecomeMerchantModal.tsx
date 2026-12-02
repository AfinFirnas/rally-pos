import React, { useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { CheckCircle2, Store, Ticket, X } from 'lucide-react';
import { useApp } from '../context/AppContext';
import { findUserBrands } from '../lib/booths';
import { soundFeedback } from '../lib/soundFeedback';
import { DemoTicketPills } from './DemoTicketPills';

interface BecomeMerchantModalProps {
  isOpen: boolean;
  onClose: () => void;
}

export const BecomeMerchantModal: React.FC<BecomeMerchantModalProps> = ({
  isOpen,
  onClose,
}) => {
  const { currentUser, dataset, becomeMerchant } = useApp();
  const navigate = useNavigate();

  const activeEvents = useMemo(
    () => dataset.events.filter((e) => e.status === 'active'),
    [dataset.events]
  );

  const [selectedEventId, setSelectedEventId] = useState<string>(
    () => activeEvents[0]?.id ?? ''
  );
  // A returning merchant's booth reuses their global brand + menu (fields shown read-only).
  const existingBrand = useMemo(
    () => (currentUser ? findUserBrands(dataset, currentUser.id)[0] ?? null : null),
    [dataset, currentUser]
  );
  const [brandName, setBrandName] = useState(existingBrand?.brand_name ?? '');
  const [boothNumber, setBoothNumber] = useState('');
  const [bio, setBio] = useState(existingBrand?.description ?? '');
  const [ticketUid, setTicketUid] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  if (!isOpen || !currentUser) return null;

  const targetEventId = selectedEventId || activeEvents[0]?.id || '';

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!targetEventId) {
      setError('No active event is currently open for booth setup.');
      return;
    }
    if (!existingBrand && brandName.trim().length < 2) {
      setError('Please enter a Booth or Brand Name (at least 2 characters).');
      return;
    }
    if (!ticketUid.trim()) {
      setError('Please enter your Booth Event Ticket Code.');
      return;
    }

    setError(null);
    setSubmitting(true);
    try {
      await soundFeedback.unlockAudioContext();
      await becomeMerchant({
        brandName: existingBrand ? undefined : brandName.trim(),
        bio: existingBrand ? undefined : bio.trim(),
        ticketUid: ticketUid.trim(),
        eventId: targetEventId,
        boothNumber: boothNumber.trim(),
      });
      await soundFeedback.playSuccessChime();
      onClose();
      navigate(`/event/${targetEventId}`);
    } catch (err) {
      await soundFeedback.playErrorTone();
      const raw = err instanceof Error ? err.message : 'Unable to activate booth access.';
      setError(raw.replace(/Ticket UID/gi, 'Event Ticket Code'));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      className="motion-fade fixed inset-0 z-50 flex items-end justify-center bg-scrim/70 p-0 backdrop-blur-sm sm:items-center sm:p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="become-merchant-title"
    >
      <div className="motion-panel w-full max-w-lg rounded-t-3xl border border-line bg-surface p-6 shadow-2xl sm:rounded-2xl">
        <div className="flex items-start justify-between gap-3">
          <div className="flex items-center gap-3">
            <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-success-500/20 text-success-300 ring-1 ring-success-500/30">
              <Store className="h-5 w-5" />
            </div>
            <div>
              <h2 id="become-merchant-title" className="text-lg font-bold text-ink">
                Register as Tenant
              </h2>
              <p className="text-xs text-ink-muted">
                Link your Booth Event Ticket Code to open your Tenant POS terminal.
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={onClose}
            className="flex min-h-[44px] min-w-[44px] items-center justify-center rounded-xl text-ink-muted transition hover:bg-raised hover:text-ink"
            aria-label="Close modal"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        {error && (
          <div
            role="alert"
            className="mt-4 rounded-xl border border-danger-500/40 bg-danger-500/15 px-3.5 py-2.5 text-xs font-medium text-danger-200"
          >
            {error}
          </div>
        )}

        <form onSubmit={handleSubmit} noValidate className="mt-5 space-y-4">
          <div>
            <label
              htmlFor="merchant-event"
              className="mb-1.5 block text-xs font-semibold text-ink"
            >
              Active Event
            </label>
            <select
              id="merchant-event"
              value={targetEventId}
              onChange={(e) => setSelectedEventId(e.target.value)}
              className="min-h-[44px] w-full rounded-xl border border-line-strong bg-recess px-3.5 py-2.5 text-sm text-ink focus:border-success-500 focus:outline-none"
            >
              {activeEvents.length === 0 ? (
                <option value="">No active events available</option>
              ) : (
                activeEvents.map((ev) => (
                  <option key={ev.id} value={ev.id}>
                    {ev.name}
                  </option>
                ))
              )}
            </select>
          </div>

          <div className="grid gap-3 sm:grid-cols-3">
            <div className="sm:col-span-2">
              <label
                htmlFor="merchant-brand"
                className="mb-1.5 block text-xs font-semibold text-ink"
              >
                Booth / Circle Name
              </label>
              <input
                id="merchant-brand"
                type="text"
                value={brandName}
                readOnly={Boolean(existingBrand)}
                aria-describedby={existingBrand ? 'merchant-brand-reuse' : undefined}
                onChange={(e) => {
                  setBrandName(e.target.value);
                  if (error) setError(null);
                }}
                placeholder="e.g. Tsukimi Doujin Circle"
                className="min-h-[44px] w-full rounded-xl border border-line-strong bg-recess px-3.5 py-2.5 text-sm text-ink placeholder-ink-dim focus:border-success-500 focus:outline-none"
              />
            </div>
            <div>
              <label
                htmlFor="merchant-booth-num"
                className="mb-1.5 block text-xs font-semibold text-ink"
              >
                Booth No.
              </label>
              <input
                id="merchant-booth-num"
                type="text"
                value={boothNumber}
                onChange={(e) => setBoothNumber(e.target.value.toUpperCase())}
                placeholder="e.g. E-04"
                className="min-h-[44px] w-full rounded-xl border border-line-strong bg-recess px-3.5 py-2.5 text-sm uppercase text-ink placeholder-ink-dim focus:border-success-500 focus:outline-none"
              />
            </div>
          </div>

          <div>
            <label
              htmlFor="merchant-bio"
              className="mb-1.5 block text-xs font-semibold text-ink"
            >
              Booth Summary
            </label>
            <textarea
              id="merchant-bio"
              rows={2}
              value={bio}
              readOnly={Boolean(existingBrand)}
              onChange={(e) => setBio(e.target.value)}
              placeholder="Artbooks, holo keychains, acrylic standees & commissions..."
              className="w-full rounded-xl border border-line-strong bg-recess px-3.5 py-2 text-sm text-ink placeholder-ink-dim focus:border-success-500 focus:outline-none"
            />
            {existingBrand && (
              <p id="merchant-brand-reuse" className="mt-1.5 text-[11px] text-success-300">
                Your existing brand and its saved menu will be reused for this event. Edit them
                anytime in Booth Setup.
              </p>
            )}
          </div>

          <div>
            <label
              htmlFor="merchant-ticket-uid"
              className="mb-1.5 block text-xs font-semibold text-ink"
            >
              Booth Event Ticket Code
            </label>
            <div className="relative">
              <Ticket className="pointer-events-none absolute left-3.5 top-1/2 h-4 w-4 -translate-y-1/2 text-ink-dim" />
              <input
                id="merchant-ticket-uid"
                type="text"
                value={ticketUid}
                onChange={(e) => {
                  setTicketUid(e.target.value.toUpperCase());
                  if (error) setError(null);
                }}
                placeholder="Booth ticket code from the organizer"
                className="min-h-[44px] w-full rounded-xl border border-line-strong bg-recess py-2.5 pl-10 pr-10 font-mono text-sm uppercase text-ink placeholder-ink-dim focus:border-success-500 focus:outline-none"
              />
              {ticketUid && (
                <button
                  type="button"
                  onClick={() => setTicketUid('')}
                  className="absolute right-1.5 top-1/2 flex h-9 w-9 -translate-y-1/2 items-center justify-center rounded-lg text-ink-muted hover:bg-raised hover:text-ink"
                  aria-label="Clear booth ticket code"
                >
                  <X className="h-4 w-4" />
                </button>
              )}
            </div>
            <DemoTicketPills
              eventId={targetEventId}
              role="merchant"
              className="mt-2"
              onPick={(code) => {
                setTicketUid(code);
                if (error) setError(null);
              }}
            />
          </div>

          <div className="flex items-start gap-2 rounded-xl border border-line bg-recess/70 p-3 text-xs text-ink-soft">
            <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-success-400" />
            <span>
              Registering as a tenant enables the{' '}
              <strong className="text-ink">Visitor / Tenant</strong> switcher in your top bar so
              you can manage booth sales and still collect stamps around the hall.
            </span>
          </div>

          <div className="flex items-center justify-end gap-2 pt-2">
            <button
              type="button"
              onClick={onClose}
              className="min-h-[44px] rounded-xl border border-line-strong px-4 py-2 text-xs font-semibold text-ink-soft hover:bg-raised"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={submitting || !targetEventId}
              className="tm-disabled inline-flex min-h-[44px] items-center gap-2 rounded-xl bg-success-600 px-5 py-2 text-xs font-bold text-on-brand shadow-lg shadow-success-500/20 transition hover:bg-success-500"
            >
              <Store className="h-3.5 w-3.5" />
              <span>{submitting ? 'Registering...' : 'Register as Tenant'}</span>
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};