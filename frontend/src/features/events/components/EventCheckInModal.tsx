import React, { useEffect, useMemo, useState } from 'react';
import { ArrowRight, BadgeCheck, CheckCircle2, ScanLine, ShieldCheck, Ticket, X } from 'lucide-react';
import { FullScreenQrScannerModal } from '../../../components/FullScreenQrScannerModal';
import { type JoinEventResult, useApp } from '../../../context/AppContext';
import { findUserBooth, findUserBrands } from '../../../lib/booths';
import { soundFeedback } from '../../../lib/soundFeedback';
import { apiClient, ApiHttpError } from '../../../services/apiClient';
import { extractTicketCodeFromQr } from '../ticketQr';
import { holderPillLabel } from '../ticketVerification';
import { DemoTicketPills } from './DemoTicketPills';
import type { Event } from '../../../types/types';

interface EventCheckInModalProps {
  event: Event | null;
  isOpen: boolean;
  onClose?: () => void;
  onSuccessEnter?: (eventId: string, result: JoinEventResult) => void;
  closeLabel?: string;
}

function humanizeCheckInError(rawMessage: string): string {
  const lower = rawMessage.toLowerCase();
  if (lower.includes('already been claimed')) {
    return 'This Event Ticket Code has already been claimed by another visitor.';
  }
  if (lower.includes('invalid for')) {
    return 'That Event Ticket Code is not valid for this event. Check the code printed on your ticket.';
  }
  if (lower.includes('only active events')) {
    return 'Check-in is closed because this event has already ended.';
  }
  if (lower.includes('enter your ticket')) {
    return 'Please enter your Event Ticket Code to check in.';
  }
  return rawMessage.replace(/Ticket UID/gi, 'Event Ticket Code');
}

function isBoothNumberConflict(err: unknown): boolean {
  return err instanceof ApiHttpError && err.status === 409;
}

export const EventCheckInModal: React.FC<EventCheckInModalProps> = ({
  event,
  isOpen,
  onClose,
  onSuccessEnter,
  closeLabel = 'Cancel',
}) => {
  const { currentUser, dataset, joinEventWithTicketUid } = useApp();

  // Returning merchants reuse their global brand (and its menu) for a new event booth.
  const existingBrand = useMemo(
    () => (currentUser ? findUserBrands(dataset, currentUser.id)[0] ?? null : null),
    [dataset, currentUser]
  );

  const [ticketCodeInput, setTicketCodeInput] = useState('');
  const [scannerOpen, setScannerOpen] = useState(false);
  const [boothNameInput, setBoothNameInput] = useState('');
  const [boothNumberInput, setBoothNumberInput] = useState('');
  const [inlineError, setInlineError] = useState<string | null>(null);
  const [boothNumberError, setBoothNumberError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [checkInResult, setCheckInResult] = useState<JoinEventResult | null>(null);
  const [verifierLabel, setVerifierLabel] = useState<string | null>(null);

  // Phase 12: events that verify 3rd-party tickets also accept the external code.
  useEffect(() => {
    if (!isOpen || !event) return;
    let cancelled = false;
    setVerifierLabel(null);
    apiClient
      .getEventTicketing(event.id)
      .then((status) => {
        if (!cancelled && status.enabled) setVerifierLabel(status.provider_label ?? 'the ticketing provider');
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [isOpen, event]);

  useEffect(() => {
    if (isOpen) {
      setTicketCodeInput('');
      setScannerOpen(false);
      setBoothNameInput('');
      setBoothNumberInput('');
      setInlineError(null);
      setBoothNumberError(null);
      setCheckInResult(null);
    }
  }, [isOpen, event?.id]);

  const isMerchantCodePreview = useMemo(() => {
    if (!event || !ticketCodeInput.trim()) return false;
    const normalized = ticketCodeInput.trim().toUpperCase();
    const found = dataset.ticket_uids.find(
      (t) => t.event_id === event.id && t.uid_code.toUpperCase() === normalized
    );
    return found?.role_type === 'merchant' || normalized.includes('SLR');
  }, [event, ticketCodeInput, dataset.ticket_uids]);

  const hasBoothForEvent = useMemo(
    () => Boolean(event && currentUser && findUserBooth(dataset, event.id, currentUser.id)),
    [event, currentUser, dataset]
  );
  const needsMerchantBoothSetup = isMerchantCodePreview && !hasBoothForEvent;

  if (!isOpen || !event) return null;

  const totalStampSlots =
    dataset.tenant_events.filter((te) => te.event_id === event.id).length + 1;
  const needsBrandName = needsMerchantBoothSetup && !existingBrand;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleanCode = ticketCodeInput.trim().toUpperCase();
    if (!cleanCode) {
      setInlineError('Please enter your Event Ticket Code to check in.');
      return;
    }
    if (needsBrandName && boothNameInput.trim().length < 2) {
      setInlineError('Enter a Brand Name with at least 2 characters.');
      return;
    }
    if (needsMerchantBoothSetup && !boothNumberInput.trim()) {
      setBoothNumberError('Enter a Booth Number to register your booth.');
      return;
    }

    setInlineError(null);
    setBoothNumberError(null);
    setSubmitting(true);
    try {
      await soundFeedback.unlockAudioContext();
      const result = await joinEventWithTicketUid({
        eventId: event.id,
        uidCode: cleanCode,
        brandName: needsBrandName ? boothNameInput.trim() : undefined,
        boothNumber: needsMerchantBoothSetup
          ? boothNumberInput.trim()
          : undefined,
      });
      await soundFeedback.playSuccessChime();
      setCheckInResult(result);
    } catch (err) {
      await soundFeedback.playErrorTone();
      const raw = err instanceof Error ? err.message : 'Unable to verify Event Ticket Code.';
      if (isBoothNumberConflict(err)) {
        setBoothNumberError(raw);
        document.getElementById('check-in-booth-number')?.focus();
      } else {
        setInlineError(humanizeCheckInError(raw));
      }
    } finally {
      setSubmitting(false);
    }
  };

  const handleScanned = (text: string): string | null => {
    const code = extractTicketCodeFromQr(text);
    if (!code) return "That QR code doesn't look like an event ticket.";
    setTicketCodeInput(code.toUpperCase());
    setInlineError(null);
    setScannerOpen(false);
    void soundFeedback.playTapTick();
    return null;
  };

  return (
    <div
      className="motion-fade fixed inset-0 z-50 flex items-end justify-center bg-scrim/70 p-0 backdrop-blur-sm sm:items-center sm:p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="unified-checkin-title"
    >
      <div className="motion-panel w-full max-w-md rounded-t-3xl border border-line bg-surface p-6 shadow-2xl sm:rounded-2xl">
        <div className="flex items-start justify-between gap-3">
          <div>
            <p className="text-xs font-semibold text-brand-highlight">Event Check-In</p>
            <h2
              id="unified-checkin-title"
              className="mt-0.5 text-lg font-bold text-ink"
            >
              {event.name}
            </h2>
          </div>
          {onClose && (
            <button
              type="button"
              onClick={onClose}
              className="flex min-h-[44px] min-w-[44px] items-center justify-center rounded-xl text-ink-muted transition hover:bg-raised hover:text-ink"
              aria-label="Close check-in dialog"
            >
              <X className="h-5 w-5" />
            </button>
          )}
        </div>

        {checkInResult ? (
          <div className="mt-5 space-y-4">
            <div className="rounded-2xl border border-success-500/35 bg-success-500/10 p-4 text-center">
              <CheckCircle2 className="mx-auto h-10 w-10 text-success-400" />
              <h3 className="mt-2 text-base font-bold text-ink">
                Checked In &amp; Stamp #1 Unlocked
              </h3>
              <p className="mt-1 text-xs text-success-200">
                Your event passport is ready ({1}/{totalStampSlots} stamps collected).
              </p>
            </div>

            {checkInResult.participant.holder_name && (
              <p className="flex items-center justify-center gap-1.5 rounded-full bg-accent-soft px-3 py-1.5 text-xs font-bold text-accent-strong">
                <BadgeCheck className="h-4 w-4 shrink-0" aria-hidden="true" />
                <span className="truncate">
                  {holderPillLabel({
                    holder_name: checkInResult.participant.holder_name,
                    ticket_tier: checkInResult.participant.ticket_tier ?? null,
                    external_event_title: null,
                  })}
                </span>
              </p>
            )}

            <div className="rounded-xl border border-line bg-recess p-4 text-center">
              <p className="text-xs font-medium text-ink-muted">Your Event Pass ID</p>
              <p className="mt-1 font-mono text-2xl font-extrabold tracking-widest text-brand-highlight tabular-nums">
                {checkInResult.participant.qr_code}
              </p>
              {checkInResult.tenant && checkInResult.tenantEvent && (
                <p className="mt-2 text-xs text-success-300">
                  Booth Activated: <strong>{checkInResult.tenant.brand_name}</strong> (
                  {checkInResult.tenantEvent.booth_number})
                  {!checkInResult.isNewBrand && ' · your saved menu is ready'}
                </p>
              )}
            </div>

            <button
              type="button"
              onClick={() => onSuccessEnter?.(event.id, checkInResult)}
              className="flex min-h-[44px] w-full items-center justify-center gap-2 rounded-xl bg-brand px-4 py-2.5 text-sm font-bold text-on-brand transition hover:bg-brand-hover"
            >
              <span>Open My Pass</span>
              <ArrowRight className="h-4 w-4" />
            </button>
          </div>
        ) : (
          <form onSubmit={handleSubmit} noValidate className="mt-5 space-y-4">
            {inlineError && (
              <div
                role="alert"
                className="rounded-xl border border-danger-500/40 bg-danger-500/15 px-3.5 py-2.5 text-xs font-medium text-danger-200"
              >
                {inlineError}
              </div>
            )}

            <div>
              <label
                htmlFor="unified-ticket-code-input"
                className="mb-1.5 block text-xs font-semibold text-ink"
              >
                Event Ticket Code
              </label>
              <button
                type="button"
                onClick={() => {
                  void soundFeedback.unlockAudioContext();
                  setScannerOpen(true);
                }}
                className="mb-2 flex min-h-[44px] w-full items-center justify-center gap-2 rounded-xl border border-accent-500/40 bg-recess px-4 py-2 text-xs font-bold text-ink transition hover:border-accent-400 hover:bg-raised"
              >
                <ScanLine className="h-4 w-4 text-brand-highlight" aria-hidden="true" />
                <span>Scan Ticket QR</span>
              </button>
              <div className="relative">
                <Ticket className="pointer-events-none absolute left-3.5 top-1/2 h-4 w-4 -translate-y-1/2 text-ink-dim" />
                <input
                  id="unified-ticket-code-input"
                  type="text"
                  value={ticketCodeInput}
                  onChange={(e) => {
                    setTicketCodeInput(e.target.value.toUpperCase());
                    if (inlineError) setInlineError(null);
                  }}
                  placeholder="Enter your Event Ticket Code"
                  className="min-h-[44px] w-full rounded-xl border border-line-strong bg-recess py-2.5 pl-10 pr-10 font-mono text-sm uppercase text-ink placeholder-ink-dim focus:border-accent-500 focus:outline-none"
                />
                {ticketCodeInput && (
                  <button
                    type="button"
                    onClick={() => setTicketCodeInput('')}
                    className="absolute right-1.5 top-1/2 flex h-9 w-9 -translate-y-1/2 items-center justify-center rounded-lg text-ink-muted hover:bg-raised hover:text-ink"
                    aria-label="Clear ticket code"
                  >
                    <X className="h-4 w-4" />
                  </button>
                )}
              </div>

              {verifierLabel && (
                <p className="mt-2 flex items-start gap-1.5 text-[11px] text-ink-muted">
                  <ShieldCheck className="mt-0.5 h-3.5 w-3.5 shrink-0 text-brand-highlight" aria-hidden="true" />
                  <span>
                    Tickets are verified live with <strong className="text-ink">{verifierLabel}</strong>. You can
                    enter the ticket code from your {verifierLabel.split(' (')[0]} ticket.
                  </span>
                </p>
              )}

              <DemoTicketPills
                eventId={event.id}
                className="mt-2.5"
                onPick={(code) => {
                  setTicketCodeInput(code);
                  setInlineError(null);
                }}
              />
            </div>

            {needsMerchantBoothSetup && (
              <div className="space-y-2.5 rounded-xl border border-success-500/30 bg-success-500/10 p-3.5">
                <p className="text-xs font-semibold text-success-200">
                  {existingBrand ? 'New Booth for Your Brand' : 'New Tenant Booth'}
                </p>
                {existingBrand && (
                  <p className="text-[11px] text-success-100/80">
                    This booth will use <strong>{existingBrand.brand_name}</strong> and its saved
                    menu. Just pick a booth number for {event.name}.
                  </p>
                )}
                <div className="grid gap-2 sm:grid-cols-3">
                  {!existingBrand && (
                    <>
                      <label className="sr-only" htmlFor="check-in-booth-name">
                        Brand Name
                      </label>
                      <input
                        id="check-in-booth-name"
                        type="text"
                        value={boothNameInput}
                        onChange={(e) => setBoothNameInput(e.target.value)}
                        placeholder="Brand Name"
                        required
                        className="min-h-[44px] sm:col-span-2 rounded-lg border border-line-strong bg-recess px-3 py-2 text-xs text-ink placeholder-ink-dim focus:border-success-500 focus:outline-none"
                      />
                    </>
                  )}
                  <label className="sr-only" htmlFor="check-in-booth-number">
                    Booth Number
                  </label>
                  <input
                    id="check-in-booth-number"
                    type="text"
                    value={boothNumberInput}
                    onChange={(e) => {
                      setBoothNumberInput(e.target.value.toUpperCase());
                      if (boothNumberError) setBoothNumberError(null);
                    }}
                    placeholder="Booth No. (E-04)"
                    required
                    aria-invalid={boothNumberError ? true : undefined}
                    aria-describedby={boothNumberError ? 'check-in-booth-number-error' : undefined}
                    className={`min-h-[44px] rounded-lg border bg-recess px-3 py-2 text-xs uppercase text-ink placeholder-ink-dim focus:outline-none ${
                      boothNumberError
                        ? 'border-danger-500 focus:border-danger-400'
                        : 'border-line-strong focus:border-success-500'
                    }`}
                  />
                </div>
                {boothNumberError && (
                  <p
                    id="check-in-booth-number-error"
                    role="alert"
                    className="text-xs font-medium text-danger-300"
                  >
                    {boothNumberError}
                  </p>
                )}
              </div>
            )}

            <p className="text-xs leading-relaxed text-ink-muted">
              Checking in generates your <span className="font-mono text-brand-highlight">EV-XXXXXX</span>{' '}
              Visitor Checkout QR, unlocks Stamp #1, and opens the Meetup board &amp; Leaderboard.
            </p>

            <div className="flex items-center justify-end gap-2 pt-1">
              {onClose && (
                <button
                  type="button"
                  onClick={onClose}
                  className="min-h-[44px] rounded-xl border border-line-strong px-4 py-2 text-xs font-semibold text-ink-soft transition hover:bg-raised"
                >
                  {closeLabel}
                </button>
              )}
              <button
                type="submit"
                disabled={submitting}
                className="tm-disabled inline-flex min-h-[44px] items-center gap-2 rounded-xl bg-brand px-5 py-2 text-xs font-bold text-on-brand transition hover:bg-brand-hover"
              >
                <span>{submitting ? 'Checking In...' : 'Complete Check-In'}</span>
                <ArrowRight className="h-4 w-4" />
              </button>
            </div>
          </form>
        )}
      </div>

      <FullScreenQrScannerModal
        isOpen={scannerOpen && !checkInResult}
        title="Scan Ticket QR"
        onClose={() => setScannerOpen(false)}
        onDecode={handleScanned}
      />
    </div>
  );
};
