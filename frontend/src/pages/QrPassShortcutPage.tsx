import React, { useMemo } from 'react';
import { Link, useParams } from 'react-router-dom';
import { QRCodeSVG } from 'qrcode.react';
import { ArrowRight, QrCode } from 'lucide-react';
import { useApp } from '../context/AppContext';
import { formatPoints, participantPoints } from '../features/sales/scoring';

export const QrPassShortcutPage: React.FC = () => {
  const { code } = useParams<{ code: string }>();
  const { dataset } = useApp();
  const normalizedCode = (code ?? '').trim().toUpperCase();

  const match = useMemo(() => {
    const participant = dataset.event_participants.find(
      (p) => p.qr_code.toUpperCase() === normalizedCode
    );
    if (!participant) return null;
    const event = dataset.events.find((e) => e.id === participant.event_id);
    const user = dataset.users.find((u) => u.id === participant.user_id);
    const stampsCount = dataset.stamps.filter(
      (s) => s.event_id === participant.event_id && s.participant_id === participant.id
    ).length;
    const points = participantPoints(participant, event, dataset.transactions);
    return { participant, event, user, stampsCount, points };
  }, [dataset, normalizedCode]);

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
      <div className="rounded-3xl border border-accent-500/35 bg-surface/95 p-6 text-center shadow-2xl">
        <p className="text-xs font-semibold text-brand-highlight">
          {match.event?.name ?? 'Visitor Checkout QR'}
        </p>
        <h1 className="mt-2 text-xl font-extrabold text-ink">
          {match.user?.username ?? 'Visitor'}
        </h1>
        <p className="mt-1 text-xs text-ink-muted tabular-nums">
          Leaderboard:{' '}
          <strong className="text-warning-300">{formatPoints(match.points)}</strong>{' '}
          &middot; {match.stampsCount} Stamps
        </p>
        <div className="mx-auto my-5 inline-block rounded-2xl bg-white p-4">
          <QRCodeSVG value={match.participant.qr_code} size={200} level="M" />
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