import React, { useEffect, useRef, useState } from 'react';
import { QRCodeSVG } from 'qrcode.react';
import { CheckCircle2, Copy, Link2, ReceiptText, RefreshCw, RotateCcw, TimerOff } from 'lucide-react';
import { ModalShell } from '../../../components/ModalShell';
import { formatIdr } from '../ledgerEngine';
import { claimUrl, formatCountdown, secondsUntil } from '../walkUp';

export interface WalkUpClaimState {
  transactionId: string;
  token: string;
  expiresAt: string;
  amountIdr: number;
  /** Public handle of the visitor who claimed it (live SSE / Demo relay). */
  claimedBy: string | null;
}

interface ClaimReceiptModalProps {
  claim: WalkUpClaimState | null;
  isOpen: boolean;
  busy: boolean;
  error: string | null;
  onDone: () => void;
  /** Undo a sniped claim (or re-issue an expired QR): fresh 3-minute token. */
  onRevoke: () => void;
}

/**
 * Walk-up sale receipt: a single-use QR the buyer scans to claim the order
 * (Dual-IDR credit + booth stamp). The cashier can tap "Done / Next Customer"
 * at once; the token stays claimable until it expires.
 */
export const ClaimReceiptModal: React.FC<ClaimReceiptModalProps> = ({
  claim,
  isOpen,
  busy,
  error,
  onDone,
  onRevoke,
}) => {
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [copied, setCopied] = useState(false);
  const copiedTimer = useRef<number | undefined>(undefined);

  useEffect(() => {
    if (!isOpen) return undefined;
    setNowMs(Date.now());
    const id = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [isOpen, claim?.token]);

  useEffect(() => () => window.clearTimeout(copiedTimer.current), []);
  useEffect(() => setCopied(false), [claim?.token]);

  if (!claim) return null;

  const url = claimUrl(claim.token);
  const secondsLeft = secondsUntil(claim.expiresAt, nowMs);
  const expired = secondsLeft <= 0 && !claim.claimedBy;
  const claimed = Boolean(claim.claimedBy);

  const copyLink = async () => {
    try {
      await navigator.clipboard.writeText(url);
      setCopied(true);
      window.clearTimeout(copiedTimer.current);
      copiedTimer.current = window.setTimeout(() => setCopied(false), 2000);
    } catch {
      setCopied(false);
    }
  };

  return (
    <ModalShell
      isOpen={isOpen}
      onClose={onDone}
      title="Claim Receipt QR"
      subtitle={`Walk-up sale · ${formatIdr(claim.amountIdr)}`}
      icon={<ReceiptText className="h-4 w-4" />}
      widthClass="max-w-sm"
      footer={
        <button type="button" autoFocus onClick={onDone} className="tm-btn-primary min-h-[44px] w-full text-sm">
          Done / Next Customer
        </button>
      }
    >
      <div className="flex flex-col items-center gap-3">
        <div
          className={`relative rounded-xl bg-white p-3 shadow-sm transition ${
            expired || claimed ? 'opacity-25' : ''
          }`}
          aria-hidden={expired || claimed}
        >
          <QRCodeSVG
            value={url}
            size={200}
            level="M"
            bgColor="#FFFFFF"
            fgColor="#000000"
            marginSize={2}
            title="Claim receipt QR code"
          />
        </div>

        {claimed ? (
          <div role="status" className="flex w-full flex-col items-center gap-2 text-center">
            <p className="inline-flex items-center gap-1.5 text-base font-semibold text-ink">
              <CheckCircle2 className="h-5 w-5 text-money" aria-hidden="true" />
              Claimed by @{claim.claimedBy}
            </p>
            <p className="text-xs text-ink-muted">
              Not the buyer in front of you? Revoke it and show a fresh QR.
            </p>
            <button
              type="button"
              disabled={busy}
              onClick={onRevoke}
              className="tm-btn-secondary min-h-[36px] px-3 text-xs"
            >
              <RotateCcw className="h-3.5 w-3.5" />
              {busy ? 'Revoking…' : 'Revoke'}
            </button>
          </div>
        ) : expired ? (
          <div role="status" className="flex w-full flex-col items-center gap-2 text-center">
            <p className="inline-flex items-center gap-1.5 text-sm font-semibold text-ink">
              <TimerOff className="h-4 w-4 text-ink-muted" aria-hidden="true" />
              Claim QR expired
            </p>
            <button
              type="button"
              disabled={busy}
              onClick={onRevoke}
              className="tm-btn-secondary min-h-[36px] px-3 text-xs"
            >
              <RefreshCw className="h-3.5 w-3.5" />
              {busy ? 'Issuing…' : 'Show a fresh QR'}
            </button>
          </div>
        ) : (
          <>
            <p className="text-center text-xs text-ink-muted">
              Buyer scans with their phone camera to collect the receipt and booth stamp.
            </p>
            <p
              role="timer"
              aria-live="off"
              aria-label={`Expires in ${formatCountdown(secondsLeft)}`}
              className="rounded-full bg-accent-soft px-3 py-1 font-mono text-lg font-semibold tabular-nums text-accent-strong"
            >
              {formatCountdown(secondsLeft)}
            </p>
          </>
        )}

        <div className="flex w-full items-center gap-2 rounded-lg border border-line bg-recess px-2.5 py-1.5">
          <Link2 className="h-3.5 w-3.5 shrink-0 text-ink-dim" aria-hidden="true" />
          <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-ink-muted" title={url}>
            {url}
          </span>
          <button
            type="button"
            onClick={() => void copyLink()}
            className="inline-flex shrink-0 items-center gap-1 rounded-md px-1.5 py-1 text-[11px] font-semibold text-brand-highlight hover:bg-raised"
            aria-label="Copy claim link"
          >
            <Copy className="h-3 w-3" aria-hidden="true" />
            {copied ? 'Copied' : 'Copy'}
          </button>
        </div>
        {error && (
          <p role="alert" className="w-full text-center text-xs font-medium text-danger">
            {error}
          </p>
        )}
      </div>
    </ModalShell>
  );
};
