import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import {
  AlertTriangle,
  Award,
  BadgeCheck,
  CloudOff,
  CheckCircle2,
  Loader2,
  ReceiptText,
  Ticket,
  TimerOff,
} from 'lucide-react';
import { useApp } from '../../../context/AppContext';
import { EventCheckInModal } from '../../events/components/EventCheckInModal';
import { useJoinSync } from '../../events/useJoinSync';
import { TransactionItemsList } from '../components/TransactionItemsList';
import { formatIdr } from '../ledgerEngine';
import { formatPoints } from '../scoring';
import { stripCheckInPrefix, CHECK_IN_REQUIRED_PREFIX } from '../walkUp';
import { upsertById } from '../../../lib/booths';
import { soundFeedback } from '../../../lib/soundFeedback';
import { ApiHttpError } from '../../../services/api/http';
import { PackUnlockedBanner } from '../../digital/components/PackUnlockedBanner';
import type { ClaimOrderResponse } from '../salesContracts';
import { claimsApi } from '../claimsApi';
import {
  holderPillLabel,
  TICKET_PREFIX,
  TICKET_SERVICE_UNAVAILABLE_MESSAGE,
} from '../../events/ticketVerification';

type ClaimState =
  | { kind: 'loading' }
  | { kind: 'success'; res: ClaimOrderResponse }
  | { kind: 'check_in'; message: string; eventName: string | null }
  | { kind: 'ticket'; unavailable: boolean; message: string }
  | { kind: 'error'; status: number; message: string };

function eventNameFromCheckIn(message: string): string | null {
  const match = /Check in to (.+?) with your Event Ticket Code/.exec(message);
  return match ? match[1] : null;
}

/**
 * /claim/:token — a visitor scanned a walk-up sale's Claim Receipt QR.
 * Signed-out visitors come back here after login (RequireAuth keeps the path
 * in ?redirect=). The claim is a single POST; the token is single-use.
 */
export const ClaimReceiptPage: React.FC = () => {
  const { token = '' } = useParams<{ token: string }>();
  const { currentUser, dataset, updateDataset } = useApp();
  const syncAfterClaim = useJoinSync();
  const [state, setState] = useState<ClaimState>({ kind: 'loading' });
  const [checkInOpen, setCheckInOpen] = useState(false);
  const attemptedRef = useRef<string | null>(null);

  const runClaim = useCallback(async () => {
    if (!currentUser) return;
    setState({ kind: 'loading' });
    try {
      const res = await claimsApi.claimOrder(token, currentUser.id);
      syncAfterClaim(res.event_id, Boolean(res.joined_event), () =>
        updateDataset((prev) => ({
          ...prev,
          transactions: upsertById(prev.transactions, res.transaction),
          event_participants: upsertById(prev.event_participants, res.participant),
          stamps:
            res.unlocked_stamp && !prev.stamps.some((s) => s.id === res.unlocked_stamp!.id)
              ? [...prev.stamps, res.unlocked_stamp]
              : prev.stamps,
        }))
      );
      setState({ kind: 'success', res });
      if (res.newly_claimed) {
        if (res.hidden_bounty_triggered) await soundFeedback.playBountyFanfare(false);
        else await soundFeedback.playSuccessChime(false);
      }
    } catch (err) {
      const status = err instanceof ApiHttpError ? err.status : 0;
      const message = err instanceof Error ? err.message : 'Could not claim this receipt.';
      if (status === 428 || message.startsWith(CHECK_IN_REQUIRED_PREFIX)) {
        setState({
          kind: 'check_in',
          message: stripCheckInPrefix(message),
          eventName: eventNameFromCheckIn(message),
        });
        return;
      }
      if (message.startsWith(TICKET_PREFIX)) {
        setState({ kind: 'ticket', unavailable: false, message: message.slice(TICKET_PREFIX.length) });
        return;
      }
      if (message === TICKET_SERVICE_UNAVAILABLE_MESSAGE) {
        setState({ kind: 'ticket', unavailable: true, message });
        return;
      }
      setState({ kind: 'error', status, message });
    }
  }, [currentUser, token, updateDataset, syncAfterClaim]);

  // One POST per token (StrictMode double-mount safe).
  useEffect(() => {
    if (!currentUser || attemptedRef.current === token) return;
    attemptedRef.current = token;
    void runClaim();
  }, [currentUser, token, runClaim]);

  const checkInEvent =
    state.kind === 'check_in' && state.eventName
      ? dataset.events.find((e) => e.name === state.eventName) ?? null
      : null;

  return (
    <div className="mx-auto max-w-md px-4 py-8">
      <div className="rounded-2xl border border-line bg-surface p-5 shadow-xl">
        <div className="flex items-center gap-2 text-ink-muted">
          <ReceiptText className="h-5 w-5" aria-hidden="true" />
          <h1 className="text-base font-semibold text-ink">Claim Receipt</h1>
        </div>

        {state.kind === 'loading' && (
          <p role="status" className="mt-6 flex items-center justify-center gap-2 py-8 text-sm text-ink-muted">
            <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
            Claiming your receipt…
          </p>
        )}

        {state.kind === 'success' && <ClaimSuccess res={state.res} />}

        {state.kind === 'check_in' && (
          <div role="alert" className="mt-4 space-y-3">
            <p className="flex items-start gap-2 text-sm text-ink">
              <Ticket className="mt-0.5 h-4 w-4 shrink-0 text-brand-highlight" aria-hidden="true" />
              {state.message}
            </p>
            <div className="flex flex-wrap gap-2">
              {checkInEvent ? (
                <button
                  type="button"
                  onClick={() => setCheckInOpen(true)}
                  className="tm-btn-primary min-h-[44px] flex-1 px-4 text-sm"
                >
                  Check in now
                </button>
              ) : (
                <Link to="/events" className="tm-btn-primary min-h-[44px] flex-1 px-4 text-sm">
                  Find the event
                </Link>
              )}
              <button
                type="button"
                onClick={() => void runClaim()}
                className="tm-btn-secondary min-h-[44px] px-4 text-sm"
              >
                Try again
              </button>
            </div>
          </div>
        )}

        {state.kind === 'ticket' && (
          <div role="alert" className="mt-4 space-y-3">
            <p className="flex items-center gap-2 text-sm font-semibold text-ink">
              {state.unavailable ? (
                <CloudOff className="h-4 w-4 shrink-0 text-ink-muted" aria-hidden="true" />
              ) : (
                <Ticket className="h-4 w-4 shrink-0 text-danger" aria-hidden="true" />
              )}
              {state.unavailable ? 'Ticket check temporarily unavailable' : 'Ticket not verified'}
            </p>
            <p className="text-sm text-ink">{state.message}</p>
            {state.unavailable ? (
              <p className="rounded-xl border border-line bg-raised px-3 py-2 text-xs text-ink">
                Your Claim QR is still valid. Nothing was claimed yet, so you can retry in a moment.
              </p>
            ) : (
              <p className="text-xs text-ink-muted">
                The receipt stays unclaimed. Ask the organizer's help desk to check your ticket.
              </p>
            )}
            <div className="flex flex-wrap gap-2">
              {state.unavailable && (
                <button
                  type="button"
                  onClick={() => void runClaim()}
                  className="tm-btn-primary min-h-[44px] flex-1 px-4 text-sm"
                >
                  Retry
                </button>
              )}
              <Link to="/events" className="tm-btn-secondary min-h-[44px] flex-1 px-4 text-sm">
                Browse events
              </Link>
            </div>
          </div>
        )}

        {state.kind === 'error' && (
          <div role="alert" className="mt-4 space-y-3">
            <p className="flex items-start gap-2 text-sm text-ink">
              {state.status === 410 ? (
                <TimerOff className="mt-0.5 h-4 w-4 shrink-0 text-ink-muted" aria-hidden="true" />
              ) : (
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-danger" aria-hidden="true" />
              )}
              {state.message}
            </p>
            <div className="flex flex-wrap gap-2">
              <Link to="/events" className="tm-btn-secondary min-h-[44px] flex-1 px-4 text-sm">
                Browse events
              </Link>
              {(state.status === 0 || state.status >= 500) && (
                <button
                  type="button"
                  onClick={() => void runClaim()}
                  className="tm-btn-primary min-h-[44px] px-4 text-sm"
                >
                  Retry
                </button>
              )}
            </div>
          </div>
        )}
      </div>

      <EventCheckInModal
        event={checkInEvent}
        isOpen={checkInOpen && Boolean(checkInEvent)}
        onClose={() => setCheckInOpen(false)}
        onSuccessEnter={() => {
          setCheckInOpen(false);
          void runClaim();
        }}
        closeLabel="Cancel"
      />
    </div>
  );
};

const ClaimSuccess: React.FC<{ res: ClaimOrderResponse }> = ({ res }) => {
  const tx = res.transaction;
  const stampStatus = res.unlocked_stamp
    ? 'Booth stamp unlocked!'
    : res.already_had_stamp
      ? 'You already have this booth’s stamp.'
      : `Spend ${formatIdr(res.stamp_min_spend_idr)} in one order here to earn the stamp.`;

  return (
    <div role="status" className="mt-4 space-y-4">
      <div className="text-center">
        <CheckCircle2 className="mx-auto h-10 w-10 text-money" aria-hidden="true" />
        <p className="mt-2 text-lg font-semibold text-ink">
          {res.newly_claimed ? 'Receipt claimed' : 'Already on your pass'}
        </p>
        <p className="text-xs text-ink-muted">
          {res.brand_name} · Booth {res.booth_number} · {res.event_name}
        </p>
      </div>

      {res.joined_event && (
        <p className="rounded-xl border border-line bg-raised px-3 py-2 text-sm text-ink">
          Welcome to {res.event_name}! This purchase started your stamp passport, no ticket code needed.
        </p>
      )}

      <div className="rounded-xl border border-line bg-recess p-3">
        <div className="flex items-baseline justify-between gap-3">
          <span className="text-xs text-ink-muted">Paid</span>
          <span className="text-xl font-semibold tabular-nums text-ink">
            {formatIdr(tx.actual_amount_idr)}
          </span>
        </div>
        <div className="mt-1 flex items-baseline justify-between gap-3 text-xs">
          <span className="text-ink-muted">Leaderboard points</span>
          <span className="font-semibold tabular-nums text-ink">
            +{formatPoints(res.points_awarded ?? 0)}
            {tx.multiplier_applied > 1 ? ` @ ${tx.multiplier_applied}x` : ''}
          </span>
        </div>
        {tx.items.length > 0 && <TransactionItemsList items={tx.items} className="mt-2" />}
      </div>

      {res.ticket_verification?.allowed && res.ticket_verification.valid && (
        <p className="flex items-center gap-1.5 rounded-full bg-accent-soft px-3 py-1.5 text-xs font-bold text-accent-strong">
          <BadgeCheck className="h-4 w-4 shrink-0" aria-hidden="true" />
          <span className="truncate">{holderPillLabel(res.ticket_verification)}</span>
        </p>
      )}
      {res.ticket_verification?.warning_message && (
        <p className="text-xs text-ink-muted">{res.ticket_verification.warning_message}</p>
      )}

      <div
        className={`flex items-center gap-2 rounded-xl px-3 py-2 text-sm font-medium ${
          res.unlocked_stamp ? 'bg-accent-soft text-accent-strong' : 'border border-line bg-raised text-ink'
        }`}
      >
        <Award className="h-4 w-4 shrink-0" aria-hidden="true" />
        {stampStatus}
      </div>

      {res.hidden_bounty_triggered && (
        <p className="rounded-xl border border-gold/50 bg-gold/15 px-3 py-2 text-sm font-semibold text-gold-ink">
          Hidden bounty hit! Bonus points added.
        </p>
      )}

      {(res.unlocked_albums?.length ?? 0) > 0 && (
        <PackUnlockedBanner titles={res.unlocked_albums?.map((album) => album.title)} />
      )}

      <Link to={`/event/${res.event_id}`} className="tm-btn-primary min-h-[44px] w-full text-sm">
        My Pass
      </Link>
    </div>
  );
};
