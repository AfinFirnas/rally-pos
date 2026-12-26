import React, { useEffect, useMemo, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { ArrowRight, QrCode } from 'lucide-react';
import { useApp } from '../context/AppContext';
import { eventSpendIdr } from '../features/sales/eventStandings';
import { formatIdr } from '../features/sales/ledgerEngine';
import type { ParticipantLookupResponse } from '../features/events/eventContracts';
import { ticketingApi } from '../features/events/ticketingApi';
import { QrImage } from '../components/QrImage';

/** Booth owners do not hold visitors' codes: ask the server at their live events. */
function useBoothPassLookup(code: string, eventIds: string[], skip: boolean): ParticipantLookupResponse | null {
  const [found, setFound] = useState<ParticipantLookupResponse | null>(null);
  const eventKey = eventIds.join(',');
  useEffect(() => {
    setFound(null);
    if (skip || !code || !eventKey) return undefined;
    let cancelled = false;
    void (async () => {
      for (const eventId of eventKey.split(',')) {
        const res = await ticketingApi.lookupParticipantForPos(eventId, code).catch(() => null);
        if (cancelled) return;
        if (res?.participant) return setFound(res);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [code, eventKey, skip]);
  return found;
}

export const QrPassShortcutPage: React.FC = () => {
  const { code } = useParams<{ code: string }>();
  const { dataset, currentUser } = useApp();
  const normalizedCode = (code ?? '').trim().toUpperCase();

  const known = useMemo(
    () => dataset.event_participants.find((p) => p.qr_code && p.qr_code.toUpperCase() === normalizedCode),
    [dataset.event_participants, normalizedCode]
  );
  const boothEventIds = useMemo(() => {
    const live = new Set(dataset.events.filter((e) => e.status === 'active').map((e) => e.id));
    const myBrands = new Set(
      dataset.tenants.filter((t) => currentUser && t.owner_user_id === currentUser.id).map((t) => t.id)
    );
    const mine = dataset.tenant_events.filter((b) => myBrands.has(b.tenant_id));
    return [...new Set(mine.map((b) => b.event_id))].filter((id) => live.has(id));
  }, [currentUser, dataset.events, dataset.tenant_events, dataset.tenants]);
  const lookedUp = useBoothPassLookup(normalizedCode, boothEventIds, Boolean(known));

  const match = useMemo(() => {
    const participant = known ?? lookedUp?.participant;
    if (!participant) return null;
    const event = dataset.events.find((e) => e.id === participant.event_id);
    const username =
      dataset.users.find((u) => u.id === participant.user_id)?.username ?? lookedUp?.username;
    const stampsCount =
      participant.stamps_count ??
      dataset.stamps.filter(
        (s) => s.event_id === participant.event_id && s.participant_id === participant.id
      ).length;
    const totalSpendIdr = eventSpendIdr(participant, dataset.transactions);
    return { participant, event, username, stampsCount, totalSpendIdr };
  }, [dataset, known, lookedUp]);

  if (!match && currentUser?.user_qr_code && currentUser.user_qr_code.toUpperCase() === normalizedCode) {
    return (
      <div className="mx-auto max-w-md px-4 py-10">
        <div className="rounded-3xl border border-accent-500/35 bg-surface p-6 text-center shadow-md">
          <h1 className="text-xl font-extrabold text-ink">{currentUser.username}</h1>
          <div className="mx-auto my-5 inline-block rounded-2xl bg-white p-4">
            <QrImage value={normalizedCode} size={200} level="M" />
          </div>
          <p className="text-[11px] font-medium text-ink-muted">Your User QR</p>
          <p className="mt-0.5 font-mono text-xl font-extrabold tracking-wide text-brand-highlight">
            {normalizedCode}
          </p>
          <p className="mt-3 text-xs text-ink-muted">
            Show it when you buy at a booth. Your first purchase adds you to the event, no check-in needed.
          </p>
          <Link to="/events" className="tm-btn-primary mt-5 min-h-[44px] w-full px-4 text-xs">
            Browse Events
          </Link>
        </div>
      </div>
    );
  }

  if (!match) {
    return (
      <div className="mx-auto max-w-md px-4 py-14 text-center">
        <QrCode className="mx-auto h-10 w-10 text-ink-dim" />
        <h1 className="mt-3 text-xl font-bold text-ink">Event Pass Not Found</h1>
        <p className="mt-1 text-xs text-ink-muted">
          No pass matched ID <code className="text-brand-highlight">{normalizedCode}</code>.
        </p>
        <Link
          to="/events"
          className="mt-4 inline-flex min-h-[44px] items-center gap-1.5 rounded-xl bg-brand px-4 py-2 text-xs font-bold text-on-brand"
        >
          Browse Events
        </Link>
      </div>
    );
  }

  return (
    <div className="mx-auto max-w-md px-4 py-10">
      <div className="rounded-3xl border border-accent-500/35 bg-surface p-6 text-center shadow-md">
        <p className="text-xs font-semibold text-brand-highlight">
          {match.event?.name ?? 'Visitor Checkout QR'}
        </p>
        <h1 className="mt-2 text-xl font-extrabold text-ink">
          {match.username ?? 'Visitor'}
        </h1>
        <p className="mt-1 text-xs text-ink-muted tabular-nums">
          Event spend:{' '}
          <strong className="text-ink">{formatIdr(match.totalSpendIdr)}</strong>{' '}
          &middot; {match.stampsCount} Stamps
        </p>
        <div className="mx-auto my-5 inline-block rounded-2xl bg-white p-4">
          <QrImage value={match.participant.qr_code} size={200} level="M" />
        </div>
        <p className="text-[11px] font-medium text-ink-muted">Your Event Pass ID</p>
        <p className="mt-0.5 font-mono text-2xl font-extrabold tracking-widest text-brand-highlight tabular-nums">
          {match.participant.qr_code}
        </p>
        {match.event && (
          <Link
            to={`/event/${match.event.id}`}
            className="mt-5 flex min-h-[44px] w-full items-center justify-center gap-2 rounded-xl bg-brand px-4 py-2.5 text-xs font-bold text-on-brand hover:bg-brand-hover"
          >
            <span>Open {match.event.name}</span>
            <ArrowRight className="h-4 w-4" />
          </Link>
        )}
      </div>
    </div>
  );
};