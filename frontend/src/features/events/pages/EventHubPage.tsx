import React, { useEffect, useMemo, useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import {
  Archive,
  ArrowLeft,
  BarChart3,
  CheckCircle2,
  CreditCard,
  Gift,
  HeartHandshake,
  Lock,
  MessageSquare,
  QrCode,
  Settings2,
  Sparkles,
  Store,
  Ticket,
  Trophy,
  Volume2,
  VolumeX,
} from 'lucide-react';
import { useApp, type JoinEventParams } from '../../../context/AppContext';
import { buildEventBooths, findUserBooth, findUserBrands } from '../../../lib/booths';
import type { Tenant } from '../../../types/types';
import { soundFeedback } from '../../../lib/soundFeedback';
import { usePosPreference } from '../../../lib/posPreferences';
import { isOpenEvent } from '../attendance';
import { EventCheckInModal } from '../components/EventCheckInModal';
import { BuyerDashboardPanel } from '../../../components/buyer/BuyerDashboardPanel';
import { ViewBoundary } from '../../../components/ViewBoundary';
import { WorkspaceBottomTabs, WorkspaceTopTabs, type WorkspaceTab } from '../../../components/WorkspaceTabs';
import { isOrganizer } from '../../identity/roles';
import { countActiveMeetups } from '../../../lib/meetupTimers';
import { lazyView, preloadWhenIdle } from '../../../lib/lazyView';
import { loadQrScanner } from '../../../lib/qrScanner';
import { useDeadlineClock } from '../../../lib/useNow';
import { useEventLiveRefresh } from '../../../lib/useEventLiveRefresh';
import type { EventChatMessage } from '../../../types/types';
import { LockCashierModal } from '../../cashier/components/LockCashierModal';
import { DemoTicketPills } from '../components/DemoTicketPills';

// One download per tab. My Pass is the tab most people land on, so it stays in
// the hub's own code.
const EventLeaderboardPanel = lazyView(() =>
  import('../../../components/event/EventLeaderboardPanel').then((m) => m.EventLeaderboardPanel)
);
const EventGroupChatPanel = lazyView(() =>
  import('../../../components/event/EventGroupChatPanel').then((m) => m.EventGroupChatPanel)
);
const MerchantPosTerminal = lazyView(() =>
  import('../../sales/components/MerchantPosTerminal').then((m) => m.MerchantPosTerminal)
);
const BoothSetupPanel = lazyView(() =>
  import('../../sales/components/BoothSetupPanel').then((m) => m.BoothSetupPanel)
);
const BoothSupportersPanel = lazyView(() =>
  import('../../sales/components/BoothSupportersPanel').then((m) => m.BoothSupportersPanel)
);
const BoothAnalyticsPanel = lazyView(() =>
  import('../../sales/components/BoothAnalyticsPanel').then((m) => m.BoothAnalyticsPanel)
);

type HubTab =
  | 'buyer_dashboard'
  | 'merchant_pos'
  | 'merchant_analytics'
  | 'merchant_supporters'
  | 'merchant_setup'
  | 'leaderboard'
  | 'chat';

/** Active meetups right now. Re-renders its caller when one ends, not every second. */
function useActiveMeetupCount(messages: EventChatMessage[], eventId: string): number {
  const nowMs = useDeadlineClock(
    useMemo(
      () => messages.flatMap((m) => (m.expires_at ? [Date.parse(m.expires_at)] : [])),
      [messages]
    )
  );
  return useMemo(() => countActiveMeetups(messages, eventId, nowMs), [messages, eventId, nowMs]);
}

/** "Meetups (N)": active meetup posts only (closed / expired excluded). */
const MeetupsTabLabel: React.FC<{ messages: EventChatMessage[]; eventId: string }> = ({
  messages,
  eventId,
}) => {
  return <>Meetups ({useActiveMeetupCount(messages, eventId)})</>;
};

/** Compact live-count badge for the mobile bottom tab bar (hidden at zero). */
const MeetupsCountBadge: React.FC<{ messages: EventChatMessage[]; eventId: string }> = ({
  messages,
  eventId,
}) => {
  const count = useActiveMeetupCount(messages, eventId);
  if (count === 0) return null;
  return (
    <span className="absolute -right-2.5 -top-1.5 min-w-[16px] rounded-full bg-brand px-1 text-center text-[10px] font-semibold leading-4 text-on-brand tabular-nums">
      {count > 99 ? '99+' : count}
      <span className="sr-only"> active meetups</span>
    </span>
  );
};

const NO_MESSAGES: EventChatMessage[] = [];

export const EventHubPage: React.FC = () => {
  const { eventId } = useParams<{ eventId: string }>();
  const [searchParams] = useSearchParams();
  const navigate = useNavigate();
  const {
    currentUser,
    activeViewMode,
    dataset,
    updateDataset,
    setActiveEventId,
    joinEventWithTicketUid,
    isDemoMode,
    lockCashierMode,
  } = useApp();

  const liveDataset = dataset;
  const [checkInModalOpen, setCheckInModalOpen] = useState(true);
  // Open events: checking in with a ticket is optional, so it never opens by itself.
  const [ticketModalOpen, setTicketModalOpen] = useState(false);
  const [lockModalOpen, setLockModalOpen] = useState(false);
  // Shared with Settings and the sound engine (localStorage-backed).
  const [soundMuted, setSoundMuted] = usePosPreference('soundMuted');

  useEffect(() => {
    if (eventId) {
      setActiveEventId(eventId);
      setCheckInModalOpen(true);
      setTicketModalOpen(false);
    }
  }, [eventId, setActiveEventId]);

  const updateLiveDataset = updateDataset;

  const leaderboardRefreshToken = useEventLiveRefresh(eventId, Boolean(currentUser) && !isDemoMode);

  const requestedTab = searchParams.get('tab');
  const [activeTab, setActiveTab] = useState<HubTab>(() => {
    if (requestedTab === 'leaderboard') return 'leaderboard';
    if (requestedTab === 'chat') return 'chat';
    return activeViewMode === 'merchant' ? 'merchant_pos' : 'buyer_dashboard';
  });

  useEffect(() => {
    if (requestedTab === 'leaderboard') {
      setActiveTab('leaderboard');
    } else if (requestedTab === 'chat') {
      setActiveTab('chat');
    }
  }, [requestedTab]);

  useEffect(() => {
    setActiveTab((prev) => {
      if (activeViewMode === 'merchant') {
        return prev === 'buyer_dashboard' ? 'merchant_pos' : prev;
      }
      if (
        prev === 'merchant_pos' ||
        prev === 'merchant_analytics' ||
        prev === 'merchant_supporters' ||
        prev === 'merchant_setup'
      ) {
        return 'buyer_dashboard';
      }
      return prev;
    });
  }, [activeViewMode]);

  const event = useMemo(
    () => liveDataset.events.find((e) => e.id === eventId) ?? null,
    [liveDataset.events, eventId]
  );

  const participant = useMemo(() => {
    if (!currentUser || !event) return null;
    return (
      liveDataset.event_participants.find(
        (p) => p.event_id === event.id && p.user_id === currentUser.id
      ) ?? null
    );
  }, [liveDataset.event_participants, currentUser, event]);

  // Only the two tables a booth is made of, so a sale or a chat message does not
  // hand every tab a new booth.
  const { tenants, tenant_events: tenantEvents } = liveDataset;
  const boothSource = useMemo(() => ({ tenants, tenant_events: tenantEvents }), [tenants, tenantEvents]);
  const currentUserId = currentUser?.id ?? null;
  const activeId = event?.id ?? null;

  // This user's booth at this event (tenant_events row joined with its global brand)
  const booth = useMemo(
    () => (currentUserId && activeId ? findUserBooth(boothSource, activeId, currentUserId) : null),
    [boothSource, currentUserId, activeId]
  );

  const boothBrand = booth ? (tenants.find((t) => t.id === booth.tenant_id) ?? null) : null;

  // Brand reused when this user registers a booth for an event they haven't joined yet
  const reusableBrand = useMemo<Tenant | null>(
    () => (currentUserId ? (findUserBrands(boothSource, currentUserId)[0] ?? null) : null),
    [boothSource, currentUserId]
  );

  const eventBooths = useMemo(
    () => (activeId ? buildEventBooths(boothSource, activeId) : []),
    [boothSource, activeId]
  );

  const participantStamps = useMemo(() => {
    if (!event || !participant) return [];
    return liveDataset.stamps.filter(
      (s) => s.event_id === event.id && s.participant_id === participant.id
    );
  }, [liveDataset.stamps, event, participant]);

  // The other tabs of this workspace, once the open one is up. A booth can then
  // switch tabs and scan while the venue Wi-Fi is down.
  const isTenantView = activeViewMode === 'merchant';
  useEffect(
    () =>
      preloadWhenIdle([
        ...(isTenantView
          ? [
              MerchantPosTerminal.preload,
              loadQrScanner,
              BoothSupportersPanel.preload,
              BoothSetupPanel.preload,
              BoothAnalyticsPanel.preload,
            ]
          : []),
        EventLeaderboardPanel.preload,
        EventGroupChatPanel.preload,
      ]),
    [isTenantView]
  );

  if (!event) {
    return (
      <div className="mx-auto max-w-2xl px-4 py-12 text-center">
        <h1 className="text-xl font-bold text-ink">Event Not Found</h1>
        <p className="mt-2 text-sm text-ink-muted">
          This event may have ended or the link is no longer valid.
        </p>
        <Link
          to="/events"
          className="tm-btn-primary mt-5 min-h-[44px] px-4 py-2 text-xs"
        >
          <ArrowLeft className="h-4 w-4" />
          Back to Events
        </Link>
      </div>
    );
  }

  const isEnrolled = Boolean(participant || booth || isOrganizer(currentUser));
  // Posts are for people who joined; everybody else reads the announcements.
  const meetupMessages = isEnrolled ? liveDataset.event_chat_messages : NO_MESSAGES;
  const meetupsTab: WorkspaceTab<HubTab> = {
    id: 'chat',
    label: <MeetupsTabLabel messages={meetupMessages} eventId={event.id} />,
    shortLabel: 'Meetups',
    Icon: MessageSquare,
    badge: <MeetupsCountBadge messages={meetupMessages} eventId={event.id} />,
  };

  if (!isEnrolled && event.status === 'active' && !isOpenEvent(event)) {
    return (
      <div className="mx-auto max-w-lg px-4 py-10">
        <div className="rounded-2xl border border-line bg-surface p-6 text-center">
          <Ticket className="mx-auto h-10 w-10 text-ink-muted" />
          <p className="mt-3 text-xs font-semibold text-ink-muted">Event Check-In</p>
          <h1 className="mt-1 text-2xl font-semibold text-ink">{event.name}</h1>
          <p className="mt-2 text-sm text-ink-muted">{event.description}</p>
          <div className="mt-6 flex flex-col gap-2.5 sm:flex-row sm:justify-center">
            <button
              type="button"
              onClick={() => setCheckInModalOpen(true)}
              className="tm-btn-primary min-h-[44px] gap-2 px-5 py-2.5 text-sm"
            >
              <Ticket className="h-4 w-4" />
              <span>Enter Event Ticket Code</span>
            </button>
            <button
              type="button"
              onClick={() => navigate('/events')}
              className="tm-btn-ghost min-h-[44px] gap-2 px-4 py-2.5 text-sm"
            >
              <ArrowLeft className="h-4 w-4" />
              <span>All Events</span>
            </button>
          </div>
        </div>

        <EventCheckInModal
          event={event}
          isOpen={checkInModalOpen}
          onClose={() => setCheckInModalOpen(false)}
          onSuccessEnter={() => setCheckInModalOpen(false)}
          closeLabel="Dismiss"
        />
      </div>
    );
  }

  const isPosView = activeTab === 'merchant_pos' && activeViewMode === 'merchant';
  const isMerchantView = isTenantView;
  const hubTabs: Array<WorkspaceTab<HubTab>> = isMerchantView
    ? [
        { id: 'merchant_pos', label: 'POS', shortLabel: 'POS', Icon: CreditCard },
        { id: 'merchant_analytics', label: 'Analytics', shortLabel: 'Analytics', Icon: BarChart3 },
        { id: 'merchant_supporters', label: 'Supporters', shortLabel: 'Fans', Icon: HeartHandshake },
        { id: 'merchant_setup', label: 'Booth Setup', shortLabel: 'Setup', Icon: Settings2 },
        { id: 'leaderboard', label: 'Leaderboard', shortLabel: 'Ranks', Icon: Trophy },
        meetupsTab,
      ]
    : [
        { id: 'buyer_dashboard', label: 'My Pass', shortLabel: 'My Pass', Icon: QrCode },
        { id: 'leaderboard', label: 'Leaderboard', shortLabel: 'Ranks', Icon: Trophy },
        meetupsTab,
      ];
  const hubNavLabel = isMerchantView ? 'Booth workspace sections' : 'Event hub sections';
  const showBoothBadge = Boolean(booth && isMerchantView);
  const toggleSoundMute = () => {
    setSoundMuted(!soundMuted);
  };

  return (
    // pb-24 below md clears the fixed bottom tab bar (56px + safe area). The
    // Meetups board fills the viewport itself, so it only needs to clear the bar.
    <div
      className={
        activeTab === 'chat'
          ? 'pb-[calc(3.5rem+env(safe-area-inset-bottom)+0.75rem)] md:pb-4'
          : 'pb-24 md:pb-10'
      }
    >
      {/* Bar 2: unified event sub-nav (~48px) */}
      <div className="sticky top-0 md:top-[52px] z-30 border-b border-line sky-chrome">
        <div className="mx-auto flex max-w-7xl flex-wrap items-center gap-x-4 px-4 lg:flex-nowrap">
          {/* Left: back + event name + booth badge */}
          <div className="order-1 flex h-12 min-w-0 flex-1 items-center gap-2 lg:flex-none">
            <Link
              to="/events"
              className="inline-flex min-w-0 items-center gap-1.5 text-sm font-semibold text-ink transition hover:text-brand-highlight"
              title="Back to Events"
            >
              <ArrowLeft className="h-4 w-4 shrink-0 text-ink-muted" />
              <span className="truncate lg:max-w-[220px]">{event.name}</span>
            </Link>
            {event.status !== 'active' && (
              <span className="inline-flex shrink-0 items-center gap-1 rounded-md border border-line bg-raised px-1.5 py-0.5 text-[10px] font-medium text-ink-muted">
                <Archive className="h-3 w-3" />
                Past
              </span>
            )}
            {showBoothBadge && booth && (
              <span
                className="shrink-0 rounded-md border border-line bg-raised px-1.5 py-0.5 font-mono text-[11px] font-semibold text-ink tabular-nums"
                title={booth.brand_name}
              >
                Booth {booth.booth_number}
              </span>
            )}
            {!isMerchantView && participant && (
              <span
                className="hidden shrink-0 rounded-md border border-line bg-raised px-1.5 py-0.5 font-mono text-[11px] font-semibold text-ink-muted tabular-nums sm:inline"
                title={isOpenEvent(event) ? 'Stamps collected' : 'Your Event Pass ID · stamps collected'}
              >
                {isOpenEvent(event) ? 'Stamps' : participant.qr_code} · {participantStamps.length}/
                {eventBooths.length + 1}
              </span>
            )}
          </div>

          {/* Center: underline tabs (one neutral style, indigo underline when active).
              Below md these move to the fixed bottom tab bar. */}
          <WorkspaceTopTabs
            className="no-scrollbar order-3 -mx-4 hidden w-[calc(100%+2rem)] items-center overflow-x-auto border-t border-line px-2 md:flex lg:order-2 lg:mx-0 lg:w-auto lg:flex-1 lg:justify-center lg:border-t-0 lg:px-0"
            tabs={hubTabs}
            active={activeTab}
            onSelect={setActiveTab}
            label={hubNavLabel}
          />

          {/* Right: gamified booth signals, Cashier Mode + sound toggle */}
          <div className="order-2 flex h-12 shrink-0 items-center gap-2 lg:order-3">
            {showBoothBadge && booth?.is_cold_bounty && (
              <span className="hidden items-center gap-1 rounded-full border border-gold/40 bg-gold/10 px-2 py-0.5 text-[11px] font-semibold text-gold-ink sm:inline-flex">
                <Sparkles className="h-3 w-3" />
                Gold Spotlight
              </span>
            )}
            {showBoothBadge && booth?.is_hidden_bounty && (
              <span className="inline-flex items-center gap-1 rounded-full border border-gold/40 bg-gold/10 px-2 py-0.5 text-[11px] font-semibold text-gold-ink">
                <Gift className="h-3 w-3" />
                <span className="hidden sm:inline">Hidden Bounty</span>
              </span>
            )}
            {showBoothBadge && (
              <button
                type="button"
                onClick={() => setLockModalOpen(true)}
                className="tm-btn-secondary min-h-[34px] whitespace-nowrap px-2.5 text-xs"
                title="Hand this device to a booth helper"
                aria-label="Lock Cashier Mode"
              >
                <Lock className="h-3.5 w-3.5" aria-hidden="true" />
                <span className="sm:hidden">Lock</span>
                <span className="hidden sm:inline lg:hidden xl:inline">Lock Cashier Mode</span>
                <span className="hidden lg:inline xl:hidden">Lock</span>
              </button>
            )}
            <button
              type="button"
              onClick={toggleSoundMute}
              className="flex h-8 w-8 items-center justify-center rounded-lg text-ink-muted transition hover:bg-raised hover:text-ink"
              title={soundMuted ? 'Unmute POS Chimes' : 'Mute POS Chimes'}
              aria-label={soundMuted ? 'Unmute POS Chimes' : 'Mute POS Chimes'}
              aria-pressed={soundMuted}
            >
              {soundMuted ? <VolumeX className="h-4 w-4" /> : <Volume2 className="h-4 w-4" />}
            </button>
          </div>
        </div>
      </div>

      {/* Active Workspace Tab Panels */}
      <div className={`mx-auto max-w-7xl px-4 ${isPosView ? 'pt-3' : 'pt-5'}`}>
        <ViewBoundary resetKey={activeTab}>
          {activeTab === 'buyer_dashboard' && activeViewMode === 'buyer' && (
            <BuyerDashboardPanel
              event={event}
              participant={participant}
              dataset={liveDataset}
              userQrCode={currentUser?.user_qr_code ?? ''}
              onAddTicket={() => setTicketModalOpen(true)}
            />
          )}

          {activeTab === 'merchant_pos' && activeViewMode === 'merchant' && (
            booth ? (
              <MerchantPosTerminal
                event={event}
                booth={booth}
                dataset={liveDataset}
                onDatasetChange={updateLiveDataset}
              />
            ) : (
              <MissingEventBoothNotice
                eventName={event.name}
                eventId={event.id}
                existingBrand={reusableBrand}
                onJoinBooth={joinEventWithTicketUid}
              />
            )
          )}

          {activeTab === 'merchant_analytics' && activeViewMode === 'merchant' && (
            booth ? (
              <BoothAnalyticsPanel event={event} booth={booth} dataset={liveDataset} />
            ) : (
              <MissingEventBoothNotice
                eventName={event.name}
                eventId={event.id}
                existingBrand={reusableBrand}
                onJoinBooth={joinEventWithTicketUid}
              />
            )
          )}

          {activeTab === 'merchant_supporters' && activeViewMode === 'merchant' && (
            booth ? (
              <BoothSupportersPanel
                booth={booth}
                onDatasetChange={updateLiveDataset}
                refreshToken={leaderboardRefreshToken}
              />
            ) : (
              <MissingEventBoothNotice
                eventName={event.name}
                eventId={event.id}
                existingBrand={reusableBrand}
                onJoinBooth={joinEventWithTicketUid}
              />
            )
          )}

          {activeTab === 'merchant_setup' && activeViewMode === 'merchant' && (
            booth && boothBrand ? (
              <BoothSetupPanel
                brand={boothBrand}
                atEvent={{ event, booth }}
                dataset={liveDataset}
                onDatasetChange={updateLiveDataset}
              />
            ) : (
              <MissingEventBoothNotice
                eventName={event.name}
                eventId={event.id}
                existingBrand={reusableBrand}
                onJoinBooth={joinEventWithTicketUid}
              />
            )
          )}

          {activeTab === 'leaderboard' && (
            <EventLeaderboardPanel
              event={event}
              dataset={liveDataset}
              currentParticipantId={participant?.id}
              refreshToken={leaderboardRefreshToken}
            />
          )}

          {activeTab === 'chat' && (
            <EventGroupChatPanel
              event={event}
              dataset={liveDataset}
              onDatasetChange={updateLiveDataset}
            />
          )}
        </ViewBoundary>
      </div>

      <EventCheckInModal
        event={event}
        isOpen={ticketModalOpen}
        onClose={() => setTicketModalOpen(false)}
        onSuccessEnter={() => setTicketModalOpen(false)}
      />

      <WorkspaceBottomTabs tabs={hubTabs} active={activeTab} onSelect={setActiveTab} label={hubNavLabel} />

      {booth && (
        <LockCashierModal
          isOpen={lockModalOpen}
          onClose={() => setLockModalOpen(false)}
          boothName={booth.brand_name}
          onLock={(pin) => lockCashierMode(event.id, pin)}
        />
      )}
    </div>
  );
};

const MissingEventBoothNotice: React.FC<{
  eventName: string;
  eventId: string;
  /** Returning merchants reuse this brand + menu; only new merchants name a brand. */
  existingBrand: Tenant | null;
  onJoinBooth: (params: JoinEventParams) => Promise<unknown>;
}> = ({ eventName, eventId, existingBrand, onJoinBooth }) => {
  const [uid, setUid] = useState('');
  const [boothName, setBoothName] = useState('');
  const [boothNumber, setBoothNumber] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  const handleLinkBooth = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!uid.trim()) {
      setError('Please enter your Booth Event Ticket Code.');
      return;
    }
    if (!existingBrand && boothName.trim().length < 2) {
      setError('Please enter a Brand Name (at least 2 characters).');
      return;
    }

    setError(null);
    setLoading(true);
    try {
      await onJoinBooth({
        eventId,
        uidCode: uid.trim(),
        brandName: existingBrand ? undefined : boothName.trim(),
        boothNumber: boothNumber.trim(),
      });
      await soundFeedback.playSuccessChime();
    } catch (err) {
      await soundFeedback.playErrorTone();
      const raw = err instanceof Error ? err.message : 'Unable to link booth.';
      setError(raw.replace(/Ticket UID/gi, 'Event Ticket Code'));
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="mx-auto max-w-lg rounded-2xl border border-line bg-surface p-6">
      <div className="flex items-center gap-2 text-ink-muted">
        <Store className="h-5 w-5" />
        <h2 className="text-lg font-bold text-ink">Link Booth for {eventName}</h2>
      </div>
      <p className="mt-1 text-xs text-ink-muted">
        You haven&apos;t registered a booth in this event yet. Enter the Booth Event Ticket
        Code you received from the organizer.
      </p>
      {error && (
        <div
          role="alert"
          className="mt-3 rounded-xl border border-danger/40 bg-danger/10 px-3 py-2 text-xs text-ink"
        >
          {error}
        </div>
      )}
      <form onSubmit={handleLinkBooth} noValidate className="mt-4 space-y-3">
        <input
          type="text"
          value={uid}
          onChange={(e) => {
            setUid(e.target.value.toUpperCase());
            if (error) setError(null);
          }}
          placeholder="Booth Event Ticket Code"
          className="tm-input min-h-[44px] w-full px-3.5 py-2 font-mono text-sm uppercase"
        />
        {existingBrand && (
          <p className="text-xs text-ink-muted">
            Your booth will use your brand{' '}
            <span className="font-semibold text-ink">{existingBrand.brand_name}</span>{' '}
            and its saved menu.
          </p>
        )}
        <div className="grid gap-2 sm:grid-cols-3">
          {!existingBrand && (
            <input
              type="text"
              value={boothName}
              onChange={(e) => {
                setBoothName(e.target.value);
                if (error) setError(null);
              }}
              placeholder="Brand Name"
              aria-label="Brand Name"
              className="tm-input min-h-[44px] sm:col-span-2 px-3.5 py-2 text-xs"
            />
          )}
          <input
            type="text"
            value={boothNumber}
            onChange={(e) => setBoothNumber(e.target.value.toUpperCase())}
            placeholder="No. (E-04)"
            aria-label="Booth Number"
            className="tm-input min-h-[44px] px-3.5 py-2 text-xs uppercase"
          />
        </div>
        <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
          <DemoTicketPills
            eventId={eventId}
            role="merchant"
            onPick={(code) => {
              setUid(code);
              if (error) setError(null);
            }}
          />
          <button
            type="submit"
            disabled={loading}
            className="tm-btn-primary min-h-[44px] px-4 py-2 text-xs"
          >
            <CheckCircle2 className="h-3.5 w-3.5" />
            {loading ? 'Linking...' : 'Open Booth POS'}
          </button>
        </div>
      </form>
    </div>
  );
};