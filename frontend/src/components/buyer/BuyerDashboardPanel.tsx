import React, { useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { ArrowRight, QrCode } from 'lucide-react';
import { PackUnlockedBanner } from '../../features/digital/components/PackUnlockedBanner';
import { hasFreshPack } from '../../features/digital/packUnlocks';
import { leaderboardHandle } from '../../features/identity/accountSettings';
import { buildEventBooths } from '../../lib/booths';
import { useCopyFeedback } from '../../lib/useCopyFeedback';
import type { ClientDataset, Event, EventBooth, EventParticipant } from '../../types/types';
import { BoothDetailsModal } from './BoothDetailsModal';
import { BuyerMetricsGrid, StreakBanner } from './BuyerMetricsGrid';
import { PurchaseHistorySection } from './PurchaseHistorySection';
import { ScanReceiptModal } from './ScanReceiptModal';
import { StampPassportSection } from './StampPassportSection';
import { EnlargedQrModal, VisitorQrCard } from './VisitorQrCard';
import {
  computeEventStanding,
  computeStreakInfo,
  getColdBountyState,
  useLiveClock,
  type AlbumFilter,
} from './buyerUtils';

interface BuyerDashboardPanelProps {
  event: Event;
  participant: EventParticipant | null;
  dataset: ClientDataset;
}

const COPY_FEEDBACK_MS = 1800;

export const BuyerDashboardPanel: React.FC<BuyerDashboardPanelProps> = ({
  event,
  participant,
  dataset,
}) => {
  const [albumFilter, setAlbumFilter] = useState<AlbumFilter>('all');
  const { copiedKey, copy } = useCopyFeedback(COPY_FEEDBACK_MS);
  const copiedQr = copiedKey !== null;
  const [enlargedQrOpen, setEnlargedQrOpen] = useState(false);
  const [scanReceiptOpen, setScanReceiptOpen] = useState(false);
  const [selectedBooth, setSelectedBooth] = useState<EventBooth | null>(null);

  const eventBooths = useMemo(
    () =>
      buildEventBooths(dataset, event.id).sort((a, b) =>
        a.booth_number.localeCompare(b.booth_number)
      ),
    [dataset, event.id]
  );

  const hasLiveCountdown = useMemo(() => {
    const hasStreakTimer = Boolean(participant?.streak_expires_at);
    const hasBountyTimer = eventBooths.some(
      (booth) => booth.is_cold_bounty && Boolean(booth.cold_bounty_expires_at)
    );
    return hasStreakTimer || hasBountyTimer;
  }, [participant?.streak_expires_at, eventBooths]);

  const nowMs = useLiveClock(hasLiveCountdown);

  const userNameMap = useMemo(
    () => new Map(dataset.users.map((u) => [u.id, leaderboardHandle(u)])),
    [dataset.users]
  );

  const boothById = useMemo(
    () => new Map(eventBooths.map((booth) => [booth.id, booth])),
    [eventBooths]
  );

  const participantStamps = useMemo(() => {
    if (!participant) return [];
    return dataset.stamps.filter(
      (stamp) => stamp.event_id === event.id && stamp.participant_id === participant.id
    );
  }, [dataset.stamps, event.id, participant]);

  const checkInStamp = useMemo(
    () => participantStamps.find((stamp) => stamp.stamp_type === 'checkin') ?? null,
    [participantStamps]
  );

  const stampedBoothIds = useMemo(
    () =>
      new Set(
        participantStamps
          .filter((stamp) => stamp.stamp_type === 'booth' && stamp.tenant_event_id !== null)
          .map((stamp) => stamp.tenant_event_id as string)
      ),
    [participantStamps]
  );

  const participantTxs = useMemo(() => {
    if (!participant) return [];
    return dataset.transactions
      .filter((tx) => tx.event_id === event.id && tx.participant_id === participant.id)
      .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at));
  }, [dataset.transactions, event.id, participant]);

  const standing = useMemo(
    () => computeEventStanding(dataset, event.id, userNameMap, participant?.id),
    [dataset, event.id, userNameMap, participant?.id]
  );

  const streakInfo = useMemo(
    () => computeStreakInfo(participant, participantTxs, nowMs),
    [participant, participantTxs, nowMs]
  );

  const filteredBooths = useMemo(() => {
    return eventBooths.filter((booth) => {
      const unlocked = stampedBoothIds.has(booth.id);
      if (albumFilter === 'unlocked') return unlocked;
      if (albumFilter === 'remaining') return !unlocked;
      if (albumFilter === 'bounty') return getColdBountyState(booth, nowMs).isActive;
      return true;
    });
  }, [eventBooths, stampedBoothIds, albumFilter, nowMs]);

  const selectedBoothBounty = useMemo(
    () =>
      selectedBooth
        ? getColdBountyState(selectedBooth, nowMs)
        : { isActive: false, remainingMs: null },
    [selectedBooth, nowMs]
  );

  const handleCopyQr = () => {
    if (participant) void copy(participant.qr_code);
  };

  if (!participant) {
    return (
      <div className="rounded-2xl border border-line bg-surface/95 p-8 text-center">
        <QrCode className="mx-auto h-10 w-10 text-ink-dim" />
        <h2 className="mt-3 text-lg font-bold text-ink">Event Pass Inactive</h2>
        <p className="mx-auto mt-1 max-w-sm text-xs text-ink-muted">
          Complete Event Check-In with your Event Ticket Code to receive your Visitor Checkout QR
          and Stamp #1.
        </p>
        <Link
          to="/events"
          className="tm-btn-primary mx-auto mt-5 min-h-[44px] w-full max-w-xs gap-2 px-5 py-2.5 text-sm sm:w-auto"
        >
          <span>Check In on Events</span>
          <ArrowRight className="h-4 w-4" aria-hidden="true" />
        </Link>
      </div>
    );
  }

  return (
    <div className="space-y-5">
      <VisitorQrCard
        qrCode={participant.qr_code}
        copiedQr={copiedQr}
        onCopyQr={handleCopyQr}
        onOpenEnlargedQr={() => setEnlargedQrOpen(true)}
        onOpenScanReceipt={() => setScanReceiptOpen(true)}
      />

      {hasFreshPack(participantTxs, Date.now()) && <PackUnlockedBanner />}

      <BuyerMetricsGrid
        participant={participant}
        standing={standing}
        stampsCount={participantStamps.length}
        totalStampSlots={eventBooths.length + 1}
      />

      <StreakBanner streakInfo={streakInfo} />

      <StampPassportSection
        event={event}
        eventBooths={eventBooths}
        filteredBooths={filteredBooths}
        stampedBoothIds={stampedBoothIds}
        checkInStamp={checkInStamp}
        albumFilter={albumFilter}
        nowMs={nowMs}
        onFilterChange={setAlbumFilter}
        onSelectBooth={setSelectedBooth}
      />

      <PurchaseHistorySection event={event} transactions={participantTxs} boothById={boothById} />

      <EnlargedQrModal
        isOpen={enlargedQrOpen}
        eventName={event.name}
        qrCode={participant.qr_code}
        copiedQr={copiedQr}
        onCopyQr={handleCopyQr}
        onClose={() => setEnlargedQrOpen(false)}
      />

      <BoothDetailsModal
        event={event}
        booth={selectedBooth}
        unlocked={selectedBooth ? stampedBoothIds.has(selectedBooth.id) : false}
        bounty={selectedBoothBounty}
        onClose={() => setSelectedBooth(null)}
      />

      <ScanReceiptModal isOpen={scanReceiptOpen} onClose={() => setScanReceiptOpen(false)} />
    </div>
  );
};