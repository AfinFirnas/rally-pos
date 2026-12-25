import React, { memo, useEffect } from 'react';
import { BadgeCheck, Check, Copy, Maximize2, ScanLine, X } from 'lucide-react';
import { QrImage } from '../QrImage';

/** The event's pass code, or the account's permanent User QR (open events). */
export type VisitorQrKind = 'pass' | 'user';

const QR_TEXT: Record<VisitorQrKind, { hint: string; label: string; copy: string; copied: string }> = {
  pass: {
    hint: 'Show at booths',
    label: 'Your Event Pass ID',
    copy: 'Copy Event Pass ID',
    copied: 'Copied Pass ID',
  },
  user: {
    hint: 'Same code at every event',
    label: 'Your User QR',
    copy: 'Copy User QR code',
    copied: 'Copied User QR code',
  },
};

interface VisitorQrCardProps {
  kind: VisitorQrKind;
  qrCode: string;
  /** Checked in with a ticket. */
  verified: boolean;
  copiedQr: boolean;
  onCopyQr: () => void;
  onOpenEnlargedQr: () => void;
  onOpenScanReceipt: () => void;
}

export const VisitorQrCard: React.FC<VisitorQrCardProps> = memo(({
  kind,
  qrCode,
  verified,
  copiedQr,
  onCopyQr,
  onOpenEnlargedQr,
  onOpenScanReceipt,
}) => (
  <section className="relative overflow-hidden rounded-2xl border border-accent-500/40 bg-surface bg-gradient-to-r from-accent-950/75 via-surface to-surface p-3.5 shadow-md sm:p-5">
    <span className="sky-strip" aria-hidden="true" />
    <div className="flex items-center gap-3.5 sm:gap-5">
      <button
        type="button"
        onClick={onOpenEnlargedQr}
        className="group relative shrink-0 rounded-xl bg-white p-2 transition-transform active:scale-[0.98]"
        aria-label="Enlarge Visitor Checkout QR"
      >
        <QrImage value={qrCode} size={84} level="M" bgColor="#ffffff" fgColor="#0f172a" />
        <span className="mt-1 flex items-center justify-center gap-1 text-[10px] font-bold text-ink-dim group-hover:text-accent-600">
          <Maximize2 className="h-2.5 w-2.5" />
          Enlarge
        </span>
      </button>

      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs">
          <span className="font-semibold text-brand-highlight">Visitor Checkout QR</span>
          <span className="hidden text-ink-dim sm:inline" aria-hidden="true">
            &middot;
          </span>
          <span className="hidden text-ink-muted sm:inline">{QR_TEXT[kind].hint}</span>
          {verified && (
            <span className="inline-flex items-center gap-1 rounded-full bg-accent-soft px-2 py-0.5 text-[11px] font-bold text-accent-strong">
              <BadgeCheck className="h-3.5 w-3.5" aria-hidden="true" />
              Verified Attendee
            </span>
          )}
        </div>

        <p className="mt-1 text-[11px] font-medium text-ink-muted">{QR_TEXT[kind].label}</p>
        <p
          className={`truncate font-mono font-extrabold text-ink tabular-nums sm:text-2xl sm:tracking-widest ${
            kind === 'user' ? 'text-base tracking-wide' : 'text-xl tracking-widest'
          }`}
        >
          {qrCode}
        </p>

        <div className="mt-2.5 flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={onCopyQr}
            className="inline-flex min-h-[38px] items-center gap-1.5 rounded-xl border border-line-strong bg-recess/90 px-3 py-1.5 text-xs font-semibold text-ink transition hover:border-accent-400 hover:bg-raised"
          >
            {copiedQr ? (
              <>
                <Check className="h-3.5 w-3.5 text-success-400" />
                <span className="text-success-300">Copied</span>
              </>
            ) : (
              <>
                <Copy className="h-3.5 w-3.5 text-brand-highlight" />
                <span>Copy ID</span>
              </>
            )}
          </button>

          <button
            type="button"
            onClick={onOpenEnlargedQr}
            className="inline-flex min-h-[38px] items-center gap-1.5 rounded-xl bg-brand px-3 py-1.5 text-xs font-bold text-on-brand transition hover:bg-brand-hover"
          >
            <Maximize2 className="h-3.5 w-3.5" />
            <span>Full Brightness QR</span>
          </button>

          <button
            type="button"
            onClick={onOpenScanReceipt}
            className="inline-flex min-h-[38px] items-center gap-1.5 rounded-xl border border-line-strong bg-recess/90 px-3 py-1.5 text-xs font-semibold text-ink transition hover:border-accent-400 hover:bg-raised"
          >
            <ScanLine className="h-3.5 w-3.5 text-brand-highlight" aria-hidden="true" />
            <span>Scan QR</span>
          </button>
        </div>
      </div>
    </div>
  </section>
));
VisitorQrCard.displayName = 'VisitorQrCard';

interface EnlargedQrModalProps {
  isOpen: boolean;
  kind: VisitorQrKind;
  eventName: string;
  qrCode: string;
  copiedQr: boolean;
  onCopyQr: () => void;
  onClose: () => void;
}

export const EnlargedQrModal: React.FC<EnlargedQrModalProps> = ({
  isOpen,
  kind,
  eventName,
  qrCode,
  copiedQr,
  onCopyQr,
  onClose,
}) => {
  useEffect(() => {
    if (!isOpen) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isOpen, onClose]);

  if (!isOpen) return null;

  return (
    <div
      className="motion-fade fixed inset-0 z-50 flex items-center justify-center bg-scrim/95 p-4"
      onClick={onClose}
      role="dialog"
      aria-modal="true"
      aria-label="Full brightness Visitor Checkout QR"
    >
      <div
        className="motion-panel w-full max-w-sm rounded-3xl border border-slate-200/20 bg-white p-6 text-center text-slate-950 shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between">
          <div className="text-left">
            <p className="text-xs font-bold text-accent-600">Visitor Checkout QR</p>
            <p className="text-xs font-medium text-slate-500">{eventName}</p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="flex min-h-[44px] min-w-[44px] items-center justify-center rounded-xl text-slate-500 transition hover:bg-slate-100 hover:text-slate-900"
            aria-label="Close enlarged QR"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        <div className="mx-auto my-4 inline-block rounded-2xl border border-slate-200 bg-white p-4">
          <QrImage value={qrCode} size={236} level="M" bgColor="#ffffff" fgColor="#020617" />
        </div>

        <p className="text-xs font-medium text-slate-500">{QR_TEXT[kind].label}</p>
        <p
          className={`mt-0.5 font-mono font-extrabold text-slate-950 tabular-nums ${
            kind === 'user' ? 'text-xl tracking-wide' : 'text-2xl tracking-widest'
          }`}
        >
          {qrCode}
        </p>

        <button
          type="button"
          onClick={onCopyQr}
          className="mt-4 inline-flex min-h-[44px] w-full items-center justify-center gap-2 rounded-xl bg-slate-900 px-4 py-2.5 text-xs font-bold text-white transition hover:bg-slate-800"
        >
          {copiedQr ? (
            <>
              <Check className="h-4 w-4 text-emerald-400" />
              <span>{QR_TEXT[kind].copied}</span>
            </>
          ) : (
            <>
              <Copy className="h-4 w-4" />
              <span>{QR_TEXT[kind].copy}</span>
            </>
          )}
        </button>
      </div>
    </div>
  );
};