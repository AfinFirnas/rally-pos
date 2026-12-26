import React, { useEffect, useMemo, useState } from 'react';
import { AlertTriangle, ArrowRight, Shield } from 'lucide-react';
import { useApp } from '../../../context/AppContext';
import { pickDefaultAdminEventId } from '../../../lib/adminDefaults';
import { FlaggedQueuePanel } from '../../sales/organizer/FlaggedQueuePanel';
import { MasterLedgerPanel } from '../../sales/organizer/MasterLedgerPanel';
import { useFlaggedQueue } from '../../sales/organizer/useFlaggedQueue';
import { useMasterLedger } from '../../sales/organizer/useMasterLedger';
import { OrganizerStoragePanel } from '../../digital/organizer/OrganizerStoragePanel';
import { TicketingIntegrationPanel } from '../components/TicketingIntegrationPanel';
import { isBountiesEnabled } from '../../../lib/bounties';
import type { AdminFeedback } from './admin/adminFeedback';
import { AdminTabs, type AdminTab } from './admin/AdminTabs';
import { HiddenBountyPanel } from './admin/HiddenBountyPanel';
import { LifecycleTab } from './admin/LifecycleTab';
import { RadarTab } from './admin/RadarTab';
import { TicketCodesTab } from './admin/TicketCodesTab';
import { useBounties } from './admin/useBounties';
import { useLifecycleTools } from './admin/useLifecycleTools';
import { useTicketCodes } from './admin/useTicketCodes';

/**
 * Organizer Console. The page owns the selected event, the active tab and
 * the toast / error banner; each tab's state lives in a hook called here (so
 * it survives tab switches) and its markup in ./admin or features/sales/organizer.
 */
export const AdminCommandPage: React.FC = () => {
  const { dataset: liveDataset } = useApp();

  const [activeTab, setActiveTab] = useState<AdminTab>('radar');
  // Opens on the first live event with booths / sales (see pickDefaultAdminEventId).
  const [selectedEventId, setSelectedEventId] = useState<string>(() =>
    pickDefaultAdminEventId(liveDataset)
  );
  // If the selection disappears (dataset reload, event removed), re-pick.
  useEffect(() => {
    if (!liveDataset.events.some((e) => e.id === selectedEventId)) {
      setSelectedEventId(pickDefaultAdminEventId(liveDataset));
    }
  }, [liveDataset, selectedEventId]);

  const [notice, setNotice] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const selectedEvent = useMemo(
    () =>
      liveDataset.events.find((e) => e.id === selectedEventId) ??
      liveDataset.events[0] ??
      null,
    [liveDataset.events, selectedEventId]
  );

  const showToast = (msg: string) => {
    setErrorMsg(null);
    setNotice(msg);
    window.setTimeout(() => {
      setNotice((prev) => (prev === msg ? null : prev));
    }, 4500);
  };
  const feedback: AdminFeedback = { toast: showToast, error: setErrorMsg };

  const lifecycle = useLifecycleTools({ feedback, onEventCreated: setSelectedEventId });
  const tickets = useTicketCodes({ selectedEvent, feedback });
  const bounties = useBounties({ selectedEvent, feedback });
  const flagged = useFlaggedQueue({ selectedEvent, feedback });
  const ledger = useMasterLedger({ feedback });
  const { flaggedTransactions, flaggedAllEventsCount } = flagged;

  const openFlaggedQueue = () => {
    setActiveTab('ledger');
    window.setTimeout(() => {
      document.getElementById('flagged-activity-queue')?.scrollIntoView({
        behavior: 'smooth',
        block: 'start',
      });
    }, 50);
  };

  const goToTicketGenerator = (eventId: string) => {
    setSelectedEventId(eventId);
    lifecycle.setTicketCtaEventId(null);
    setActiveTab('tickets');
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  const openTicketing = (eventId: string) => {
    setSelectedEventId(eventId);
    setActiveTab('ticketing');
  };

  return (
    <div className="mx-auto max-w-7xl space-y-6 px-4 py-6">
      {/* Header & Target Event Selector */}
      <section className="rounded-2xl border border-warning-500/35 bg-surface bg-gradient-to-br from-surface via-surface to-warning-950/30 p-4 shadow-xl sm:p-6">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div>
            <div className="inline-flex items-center gap-1.5 rounded-full bg-warning-500/20 px-3 py-1 text-xs font-bold uppercase tracking-wider text-warning-300">
              <Shield className="h-3.5 w-3.5" />
              Organizer Command Center
            </div>
            <h1 className="mt-2 text-2xl font-extrabold text-ink sm:text-3xl">
              Live Operations &amp; Master Ledger
            </h1>
          </div>

          <div className="flex flex-wrap items-center gap-3">
            <div>
              <label
                htmlFor="admin-target-event"
                className="mb-1 block text-[10px] font-bold uppercase tracking-wider text-ink-muted"
              >
                Managing Event
              </label>
              <select
                id="admin-target-event"
                value={selectedEvent?.id ?? ''}
                onChange={(e) => setSelectedEventId(e.target.value)}
                className="rounded-xl border border-line-strong bg-recess px-3.5 py-2 text-xs font-semibold text-ink focus:border-warning-400 focus:outline-none"
              >
                {liveDataset.events.map((ev) => (
                  <option key={ev.id} value={ev.id}>
                    {ev.name} ({ev.status.toUpperCase()})
                  </option>
                ))}
              </select>
            </div>
          </div>
        </div>

        <AdminTabs activeTab={activeTab} onSelect={setActiveTab} alertCount={flaggedTransactions.length} />
      </section>

      {/* Unreviewed flagged activity: visible on every tab until handled */}
      {flaggedAllEventsCount > 0 && (
        <div
          role="alert"
          className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border-2 border-danger-500/60 bg-surface tint-danger px-4 py-3"
        >
          <div className="flex items-center gap-3">
            <span className="flex h-9 w-9 items-center justify-center rounded-xl bg-danger-600 text-on-brand">
              <AlertTriangle className="h-5 w-5" />
            </span>
            <div>
              <p className="text-sm font-extrabold text-ink">
                {flaggedTransactions.length > 0
                  ? `${flaggedTransactions.length} flagged ${
                      flaggedTransactions.length === 1 ? 'transaction needs' : 'transactions need'
                    } review in ${selectedEvent?.name ?? 'this event'}`
                  : 'No flagged transactions in this event'}
              </p>
              {flaggedAllEventsCount > flaggedTransactions.length && (
                <p className="text-xs text-danger-200">
                  {flaggedAllEventsCount - flaggedTransactions.length} more in other events
                  (switch &ldquo;Managing Event&rdquo; to review).
                </p>
              )}
            </div>
          </div>
          {flaggedTransactions.length > 0 && (
            <button
              type="button"
              onClick={openFlaggedQueue}
              className="inline-flex items-center gap-1.5 rounded-xl bg-danger-600 px-4 py-2 text-xs font-bold text-on-brand hover:bg-danger-500"
            >
              Review Flagged Activity
              <ArrowRight className="h-3.5 w-3.5" />
            </button>
          )}
        </div>
      )}

      {notice && (
        <div className="rounded-xl border border-success-500/40 bg-success-500/15 px-4 py-3 text-xs font-semibold text-success-200">
          {notice}
        </div>
      )}
      {errorMsg && (
        <div className="rounded-xl border border-danger-500/40 bg-danger-500/15 px-4 py-3 text-xs font-semibold text-danger-200">
          {errorMsg}
        </div>
      )}

      {activeTab === 'radar' && selectedEvent && (
        <RadarTab selectedEvent={selectedEvent} bounties={bounties} onOpenTickets={() => setActiveTab('tickets')} />
      )}

      {activeTab === 'ledger' && selectedEvent && (
        <div className="space-y-6">
          <FlaggedQueuePanel selectedEvent={selectedEvent} queue={flagged} />
          {isBountiesEnabled() && <HiddenBountyPanel bounties={bounties} />}
          <MasterLedgerPanel ledger={ledger} />
        </div>
      )}

      {/* External ticket holder verification (Phase 12) */}
      {activeTab === 'ticketing' && selectedEvent && (
        <TicketingIntegrationPanel key={selectedEvent.id} event={selectedEvent} />
      )}

      {activeTab === 'tickets' && selectedEvent && <TicketCodesTab selectedEvent={selectedEvent} tickets={tickets} />}

      {activeTab === 'lifecycle' && (
        <LifecycleTab lifecycle={lifecycle} onOpenTicketing={openTicketing} goToTicketGenerator={goToTicketGenerator} />
      )}

      {/* Photo pack storage and booth quotas (Phase 17b) */}
      {activeTab === 'storage' && <OrganizerStoragePanel feedback={feedback} />}
    </div>
  );
};
