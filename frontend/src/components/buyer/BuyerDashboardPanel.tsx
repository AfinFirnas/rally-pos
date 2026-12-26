import React, { useCallback, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { ArrowRight, QrCode } from 'lucide-react';
import { useSession } from '../../context/AppContext';
import { PackUnlockedBanner } from '../../features/digital/components/PackUnlockedBanner';
import { hasFreshPack } from '../../features/digital/packUnlocks';
import { isOpenEvent, isVerifiedAttendee } from '../../features/events/attendance';
import {
  buildLeaderboardEntries,
  canRankEvent,
  computeLeaderboardStanding,
  eventSpendIdr,
} from '../../features/sales/eventStandings';
import { buildEventBooths } from '../../lib/booths';
import { useCopyFeedback } from '../../lib/useCopyFeedback';
import { useDeadlineClock } from '../../lib/useNow';
import type { ClientDataset, Event, EventBooth, EventParticipant } from '../../types/types';
import { BoothDetailsModal } from './BoothDetailsModal';
import { BuyerMetricsGrid } from './BuyerMetricsGrid';
import { OpenEventNotice } from './OpenEventNotice';
import { PurchaseHistorySection } from './PurchaseHistorySection';
import { ScanReceiptModal } from './ScanReceiptModal';
import { StampPassportSection } from './StampPassportSection';
import { EnlargedQrModal, VisitorQrCard } from './VisitorQrCard';
import { coldBountyEndsAt, isColdBountyActive, type AlbumFilter } from './buyerUtils';

interface BuyerDashboardPanelProps {
  event: Event;
  participant: EventParticipant | null;
  dataset: ClientDataset;
  /** The account's permanent code, for open events. */
  userQrCode: string;
  /** Opens the ticket check-in. */
  onAddTicket: () => void;
}

const COPY_FEEDBACK_MS = 1800;

export const BuyerDashboardPanel: React.FC<BuyerDashboardPanelProps> = ({
  event,
  participant,
  dataset,
  userQrCode,
  onAddTicket,
}) => {
  const { isDemoMode } = useSession();
  const [albumFilter, setAlbumFilter] = useState<AlbumFilter>('all');
  const { copiedKey, copy } = useCopyFeedback(COPY_FEEDBACK_MS);
  const copiedQr = copiedKey !== null;
  const [enlargedQrOpen, setEnlargedQrOpen] = useState(false);
  const [scanReceiptOpen, setScanReceiptOpen] = useState(false);
  const [selectedBooth, setSelectedBooth] = useState<EventBooth | null>(null);

  const eventBooths = useMemo(
    () =>
      buildEventBooths(
        { tenants: dataset.tenants, tenant_events: dataset.tenant_events },
        event.id
      ).sort((a, b) => a.booth_number.localeCompare(b.booth_number)),
    [dataset.tenants, dataset.tenant_events, event.id]
  );

  // Moves on only when a Gold Spotlight ends; the countdowns tick on their own.
  const nowMs = useDeadlineClock(
    useMemo(
      () => eventBooths.map(coldBountyEndsAt).filter((ms): ms is number => ms !== null),
      [eventBooths]
    )
  );
  const spotlightBoothIds = useMemo(
    () => new Set(eventBooths.filter((booth) => isColdBountyActive(booth, nowMs)).map((b) => b.id)),
    [eventBooths, nowMs]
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

  const standing = useMemo(() => {
    const source = {
      event_participants: dataset.event_participants,
      stamps: dataset.stamps,
      transactions: dataset.transactions,
    };
    if (!participant || !canRankEvent(source, event.id, isDemoMode)) return null;
    return computeLeaderboardStanding(
      buildLeaderboardEntries(source, event.id, () => 'Visitor'),
      participant.id
    );
  }, [dataset.event_participants, dataset.stamps, dataset.transactions, event.id, participant, isDemoMode]);

  const filteredBooths = useMemo(() => {
    return eventBooths.filter((booth) => {
      const unlocked = stampedBoothIds.has(booth.id);
      if (albumFilter === 'unlocked') return unlocked;
      if (albumFilter === 'remaining') return !unlocked;
      if (albumFilter === 'bounty') return spotlightBoothIds.has(booth.id);
      return true;
    });
  }, [eventBooths, stampedBoothIds, albumFilter, spotlightBoothIds]);

  const open = isOpenEvent(event);
  // Open events use the User QR, which stays the same before and after joining.
  const qrKind = open && userQrCode ? 'user' : 'pass';
  const qrCode = qrKind === 'user' ? userQrCode : participant?.qr_code;
  const verified = participant ? isVerifiedAttendee(participant, dataset.ticket_uids) : false;
  const handleCopyQr = useCallback(() => {
    if (qrCode) void copy(qrCode);
  }, [copy, qrCode]);
  const openEnlargedQr = useCallback(() => setEnlargedQrOpen(true), []);
  const openScanReceipt = useCallback(() => setScanReceiptOpen(true), []);

  if (!qrCode && open && event.status === 'active') {
    // Only an API from before the User QR (migration 017) leaves it out.
    return (
      <p role="status" className="rounded-2xl border border-line bg-surface/95 p-8 text-center text-sm text-ink-muted">
        Your QR is not available right now. No check-in is needed: ask the booth for a Claim QR when you pay.
      </p>
    );
  }
  if (!qrCode || (!participant && event.status !== 'active')) {
    return (
      <div className="rounded-2xl border border-line bg-surface/95 p-8 text-center">
        <QrCode className="mx-auto h-10 w-10 text-ink-dim" />
        <h2 className="mt-3 text-lg font-bold text-ink">Event Pass Inactive</h2>
        <p className="mx-auto mt-1 max-w-sm text-xs text-ink-muted">
          {event.status === 'active'
            ? 'This event needs a ticket. Check in with your Event Ticket Code to receive your Visitor Checkout QR and Stamp #1.'
            : 'You did not take part in this event. Join a live one to start collecting stamps.'}
        </p>
        <Link
          to="/events"
          className="tm-btn-primary mx-auto mt-5 min-h-[44px] w-full max-w-xs gap-2 px-5 py-2.5 text-sm sm:w-auto"
        >
          <span>{event.status === 'active' ? 'Check In on Events' : 'Browse Events'}</span>
          <ArrowRight className="h-4 w-4" aria-hidden="true" />
        </Link>
      </div>
    );
  }

  return (
    <div className="space-y-5">
      <VisitorQrCard
        kind={qrKind}
        qrCode={qrCode}
        verified={verified}
        copiedQr={copiedQr}
        onCopyQr={handleCopyQr}
        onOpenEnlargedQr={openEnlargedQr}
        onOpenScanReceipt={openScanReceipt}
      />

      {open && event.status === 'active' && (
        <OpenEventNotice joined={Boolean(participant)} verified={verified} onAddTicket={onAddTicket} />
      )}

      {hasFreshPack(participantTxs, Date.now()) && <PackUnlockedBanner />}

      {participant && (
        <BuyerMetricsGrid
          standing={standing}
          totalSpendIdr={
            standing?.targetEntry?.total_spend_idr ?? eventSpendIdr(participant, participantTxs)
          }
          stampsCount={participantStamps.length}
          totalStampSlots={eventBooths.length + 1}
        />
      )}

      <StampPassportSection
        event={event}
        eventBooths={eventBooths}
        filteredBooths={filteredBooths}
        stampedBoothIds={stampedBoothIds}
        spotlightBoothIds={spotlightBoothIds}
        joined={Boolean(participant)}
        checkInStamp={checkInStamp}
        albumFilter={albumFilter}
        onFilterChange={setAlbumFilter}
        onSelectBooth={setSelectedBooth}
      />

      {participant && (
        <PurchaseHistorySection transactions={participantTxs} boothById={boothById} />
      )}

      <EnlargedQrModal
        isOpen={enlargedQrOpen}
        kind={qrKind}
        eventName={event.name}
        qrCode={qrCode}
        copiedQr={copiedQr}
        onCopyQr={handleCopyQr}
        onClose={() => setEnlargedQrOpen(false)}
      />

      <BoothDetailsModal
        event={event}
        booth={selectedBooth}
        unlocked={selectedBooth ? stampedBoothIds.has(selectedBooth.id) : false}
        inSpotlight={selectedBooth ? spotlightBoothIds.has(selectedBooth.id) : false}
        onClose={() => setSelectedBooth(null)}
      />

      <ScanReceiptModal isOpen={scanReceiptOpen} onClose={() => setScanReceiptOpen(false)} />
    </div>
  );
};