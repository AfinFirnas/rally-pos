import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  Archive,
  ArrowRight,
  CheckCircle2,
  ChevronDown,
  Copy,
  Download,
  Eye,
  EyeOff,
  FileSpreadsheet,
  Info,
  Flame,
  Gift,
  KeyRound,
  MapPin,
  Play,
  Plus,
  Radar,
  RotateCcw,
  Search,
  Shield,
  ShieldAlert,
  ShieldCheck,
  Shuffle,
  Sparkles,
  Ticket,
  Upload,
  X,
  Zap,
} from 'lucide-react';
import { DEFAULT_MEETUP_LOCATIONS } from '../types/types';
import { useApp } from '../context/AppContext';
import { EventScheduleMeta } from '../components/EventScheduleMeta';
import { formatIdr, parseIdrInput } from '../lib/ledgerEngine';
import { buildBoothMap, buildEventBooths, isOrganizerOwnedBooth, upsertById } from '../lib/booths';
import { pickDefaultAdminEventId } from '../lib/adminDefaults';
import { TransactionItemsList } from '../components/TransactionItemsList';
import { TicketingIntegrationPanel } from '../components/admin/TicketingIntegrationPanel';
import { CreateEventTicketingSection } from '../components/admin/CreateEventTicketingSection';
import {
  buildCreateEventTicketingInput,
  EMPTY_CREATE_EVENT_TICKETING,
  TICKETING_BADGE_LABELS,
  type CreateEventTicketingDraft,
} from '../lib/createEventTicketing';
import type { TicketingConfigInput } from '../lib/ticketVerification';
import {
  defaultTicketRole,
  eventTicketCta,
  eventTicketSummary,
  externalTicketingProviderName,
  ticketCodesExternalBanner,
} from '../lib/externalTicketingUi';
import { UNCLAIMED_LABEL, WALK_UP_LABEL } from '../lib/walkUp';
import { soundFeedback } from '../lib/soundFeedback';
import { apiClient, LEDGER_DEFAULT_LIMIT, type LedgerEntry } from '../services/apiClient';
import type {
  ClientDataset,
  Event,
  TicketRoleType,
  Transaction,
} from '../types/types';

type AdminTab = 'lifecycle' | 'tickets' | 'ticketing' | 'radar' | 'bounty_fraud';


function csvEscape(value: string | number | boolean | null | undefined): string {
  const str = value === null || value === undefined ? '' : String(value);
  if (/[",\n\r]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

export const AdminCommandPage: React.FC = () => {
  const {
    currentUser,
    dataset,
    updateDataset,
    createEvent: createEventAction,
    updateEventMeetupLocations,
  } = useApp();
  const liveDataset = dataset;

  const updateLiveDataset = (updater: (prev: ClientDataset) => ClientDataset) => {
    updateDataset(updater);
  };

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
  const [nowMs, setNowMs] = useState<number>(() => Date.now());

  useEffect(() => {
    const id = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, []);

  // Create Event Form State
  const [newEventName, setNewEventName] = useState('');
  const [newEventDesc, setNewEventDesc] = useState('');
  const [newEventMinSpend, setNewEventMinSpend] = useState('20000');
  const [newEventPin, setNewEventPin] = useState('123456');
  const [newEventStartDate, setNewEventStartDate] = useState('');
  const [newEventEndDate, setNewEventEndDate] = useState('');
  const [newEventTime, setNewEventTime] = useState('');
  const [newEventVenue, setNewEventVenue] = useState('');
  // Phase 15: optional 3rd-party ticketing API, saved with the new event.
  const [newEventTicketing, setNewEventTicketing] = useState<CreateEventTicketingDraft>(EMPTY_CREATE_EVENT_TICKETING);
  const [newMeetupLocations, setNewMeetupLocations] = useState<string[]>([
    ...DEFAULT_MEETUP_LOCATIONS,
  ]);
  const [newMeetupLocationInput, setNewMeetupLocationInput] = useState('');
  const [meetupLocationsDraft, setMeetupLocationsDraft] = useState<string[]>([
    ...DEFAULT_MEETUP_LOCATIONS,
  ]);
  const [meetupLocationInput, setMeetupLocationInput] = useState('');
  const [savingMeetupLocations, setSavingMeetupLocations] = useState(false);
  const [creatingEvent, setCreatingEvent] = useState(false);
  // Existing-event meetup locations are edited inside that event's card only.
  const [editingMeetupEventId, setEditingMeetupEventId] = useState<string | null>(null);
  const [revealedPinEventIds, setRevealedPinEventIds] = useState<Set<string>>(() => new Set());
  // Event that was just created/started: its card offers "Generate ticket codes".
  const [ticketCtaEventId, setTicketCtaEventId] = useState<string | null>(null);

  // Ticket UID Generator & CSV State
  const [ticketRole, setTicketRole] = useState<TicketRoleType>('buyer');
  const [ticketBatchCount, setTicketBatchCount] = useState(5);
  const [ticketSearch, setTicketSearch] = useState('');
  const [csvBulkText, setCsvBulkText] = useState('');
  const [copiedTicketId, setCopiedTicketId] = useState<string | null>(null);

  // Cold-Booth Bounty Selection (max 3 booths)
  const [selectedColdBoothIds, setSelectedColdBoothIds] = useState<string[]>([]);
  const [coldMultiplierInput, setColdMultiplierInput] = useState('1.25');

  // Master Ledger Filters
  const [ledgerEventFilter, setLedgerEventFilter] = useState<string>('ALL');
  const [ledgerStatusFilter, setLedgerStatusFilter] = useState<
    'all' | 'completed' | 'voided' | 'flagged'
  >('all');
  const [ledgerSearch, setLedgerSearch] = useState('');
  // Server-paginated ledger view (GET /api/organizer/ledger, keyset cursor).
  const [ledgerEntries, setLedgerEntries] = useState<LedgerEntry[]>([]);
  const [ledgerTotal, setLedgerTotal] = useState(0);
  const [ledgerCursor, setLedgerCursor] = useState<string | null>(null);
  const [ledgerHasMore, setLedgerHasMore] = useState(false);
  const [ledgerLoading, setLedgerLoading] = useState(false);
  const [ledgerError, setLedgerError] = useState<string | null>(null);
  const [ledgerQuery, setLedgerQuery] = useState('');

  const selectedEvent = useMemo(
    () =>
      liveDataset.events.find((e) => e.id === selectedEventId) ??
      liveDataset.events[0] ??
      null,
    [liveDataset.events, selectedEventId]
  );

  const userMap = useMemo(
    () => new Map(liveDataset.users.map((u) => [u.id, u])),
    [liveDataset.users]
  );

  const eventTickets = useMemo(() => {
    if (!selectedEvent) return [];
    const q = ticketSearch.trim().toLowerCase();
    return liveDataset.ticket_uids
      .filter((t) => t.event_id === selectedEvent.id)
      .filter((t) => {
        if (!q) return true;
        const claimer = t.claimed_by_user_id
          ? userMap.get(t.claimed_by_user_id)?.username.toLowerCase() ?? ''
          : '';
        return t.uid_code.toLowerCase().includes(q) || claimer.includes(q);
      })
      .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at));
  }, [liveDataset.ticket_uids, selectedEvent, ticketSearch, userMap]);

  // Floor Traffic Radar: prioritize booths with the fewest unique buyers.
  // Organizer-owned booths (e.g. Event HQ) are never boost / bounty targets.
  const { radarBooths, organizerBooths } = useMemo(() => {
    if (!selectedEvent) return { radarBooths: [], organizerBooths: [] };
    const all = buildEventBooths(liveDataset, selectedEvent.id);
    const isOrgBooth = (b: (typeof all)[number]) =>
      isOrganizerOwnedBooth(b, liveDataset.tenants, userMap);
    return {
      radarBooths: all
        .filter((b) => !isOrgBooth(b))
        .sort((a, b) => {
          const buyerDifference = a.total_buyers - b.total_buyers;
          if (buyerDifference !== 0) {
            return buyerDifference;
          }
          return a.event_sales_idr - b.event_sales_idr;
        }),
      organizerBooths: all.filter(isOrgBooth),
    };
  }, [liveDataset, selectedEvent, userMap]);

  const ticketCountByEvent = useMemo(() => {
    const counts = new Map<string, number>();
    for (const t of liveDataset.ticket_uids) {
      counts.set(t.event_id, (counts.get(t.event_id) ?? 0) + 1);
    }
    return counts;
  }, [liveDataset.ticket_uids]);

  const boothCodeCountByEvent = useMemo(() => {
    const counts = new Map<string, number>();
    for (const t of liveDataset.ticket_uids) {
      if (t.role_type !== 'merchant') continue;
      counts.set(t.event_id, (counts.get(t.event_id) ?? 0) + 1);
    }
    return counts;
  }, [liveDataset.ticket_uids]);

  // External ticketing (KYUUCON / custom / mock): visitors are verified live,
  // so the Ticket Codes generator defaults to Booth codes for that event.
  const selectedExternalProvider = externalTicketingProviderName(selectedEvent);
  useEffect(() => {
    setTicketRole(defaultTicketRole(selectedExternalProvider));
  }, [selectedEvent?.id, selectedExternalProvider]);

  // tenant_events.id -> booth joined with its brand (for ledger / fraud rows)
  const boothMap = useMemo(() => buildBoothMap(liveDataset), [liveDataset]);

  const flaggedTransactions = useMemo(() => {
    if (!selectedEvent) return [];
    return liveDataset.transactions
      .filter((tx) => tx.event_id === selectedEvent.id && tx.is_flagged)
      .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at));
  }, [liveDataset.transactions, selectedEvent]);

  const flaggedAllEventsCount = useMemo(
    () => liveDataset.transactions.filter((tx) => tx.is_flagged).length,
    [liveDataset.transactions]
  );

  const masterLedgerRows = useMemo(() => {
    const q = ledgerSearch.trim().toLowerCase();
    const eventMap = new Map(liveDataset.events.map((e) => [e.id, e]));
    const participantMap = new Map(liveDataset.event_participants.map((p) => [p.id, p]));

    return liveDataset.transactions
      .filter((tx) => {
        if (ledgerEventFilter !== 'ALL' && tx.event_id !== ledgerEventFilter) {
          return false;
        }
        if (ledgerStatusFilter === 'completed' && tx.status !== 'completed') return false;
        if (ledgerStatusFilter === 'voided' && tx.status !== 'voided') return false;
        if (ledgerStatusFilter === 'flagged' && !tx.is_flagged) return false;
        return true;
      })
      .map((tx) => {
        const ev = eventMap.get(tx.event_id);
        const booth = boothMap.get(tx.tenant_event_id);
        const part = tx.participant_id ? participantMap.get(tx.participant_id) : undefined;
        const buyer = part ? userMap.get(part.user_id) : undefined;
        const isWalkUp = tx.participant_id === null;
        return {
          tx,
          eventName: ev?.name ?? 'Event',
          boothNumber: booth?.booth_number ?? '-',
          boothName: booth?.brand_name ?? 'Booth',
          itemsLabel: tx.items
            .map((line) => `${line.quantity}x ${line.item_name_snapshot} @ ${line.unit_price_idr}`)
            .join('; '),
          buyerUsername: isWalkUp ? WALK_UP_LABEL : buyer?.username ?? 'Visitor',
          buyerQr: isWalkUp ? UNCLAIMED_LABEL : part?.qr_code ?? '-',
        };
      })
      .filter((row) => {
        if (!q) return true;
        return (
          row.buyerUsername.toLowerCase().includes(q) ||
          row.buyerQr.toLowerCase().includes(q) ||
          row.boothName.toLowerCase().includes(q) ||
          row.boothNumber.toLowerCase().includes(q) ||
          row.eventName.toLowerCase().includes(q)
        );
      })
      .sort((a, b) => Date.parse(b.tx.created_at) - Date.parse(a.tx.created_at));
  }, [
    liveDataset.transactions,
    liveDataset.events,
    liveDataset.tenants,
    liveDataset.event_participants,
    ledgerEventFilter,
    ledgerStatusFilter,
    ledgerSearch,
    userMap,
  ]);

  // Debounce typing so each keystroke is not a request.
  useEffect(() => {
    const id = window.setTimeout(() => setLedgerQuery(ledgerSearch.trim()), 250);
    return () => window.clearTimeout(id);
  }, [ledgerSearch]);

  const ledgerLoadedCount = ledgerEntries.length;
  const ledgerLoadedCountRef = React.useRef(ledgerLoadedCount);
  ledgerLoadedCountRef.current = ledgerLoadedCount;
  const ledgerFilterKey = `${ledgerEventFilter}|${ledgerStatusFilter}|${ledgerQuery}`;
  const ledgerFilterKeyRef = React.useRef(ledgerFilterKey);

  // First page on filter change; on data changes (sale, void, flag dismissed)
  // re-read everything already shown so "Load more" progress is kept.
  useEffect(() => {
    const filtersChanged = ledgerFilterKeyRef.current !== ledgerFilterKey;
    ledgerFilterKeyRef.current = ledgerFilterKey;
    const limit = filtersChanged
      ? LEDGER_DEFAULT_LIMIT
      : Math.min(100, Math.max(LEDGER_DEFAULT_LIMIT, ledgerLoadedCountRef.current));
    let active = true;
    setLedgerLoading(true);
    void apiClient
      .getMasterLedger({
        eventId: ledgerEventFilter === 'ALL' ? null : ledgerEventFilter,
        status: ledgerStatusFilter,
        q: ledgerQuery,
        limit,
      })
      .then((page) => {
        if (!active) return;
        setLedgerEntries(page.entries);
        setLedgerTotal(page.total_count);
        setLedgerCursor(page.next_cursor);
        setLedgerHasMore(page.has_more);
        setLedgerError(null);
      })
      .catch((err: unknown) => {
        if (active) setLedgerError(err instanceof Error ? err.message : 'Could not load the ledger.');
      })
      .finally(() => {
        if (active) setLedgerLoading(false);
      });
    return () => {
      active = false;
    };
  }, [ledgerFilterKey, ledgerEventFilter, ledgerStatusFilter, ledgerQuery, liveDataset.transactions]);

  const loadMoreLedger = async () => {
    if (!ledgerCursor || ledgerLoading) return;
    setLedgerLoading(true);
    try {
      const page = await apiClient.getMasterLedger({
        eventId: ledgerEventFilter === 'ALL' ? null : ledgerEventFilter,
        status: ledgerStatusFilter,
        q: ledgerQuery,
        cursor: ledgerCursor,
      });
      setLedgerEntries((prev) => {
        const seen = new Set(prev.map((e) => e.transaction.id));
        return [...prev, ...page.entries.filter((e) => !seen.has(e.transaction.id))];
      });
      setLedgerTotal(page.total_count);
      setLedgerCursor(page.next_cursor);
      setLedgerHasMore(page.has_more);
      setLedgerError(null);
    } catch (err) {
      setLedgerError(err instanceof Error ? err.message : 'Could not load more ledger rows.');
    } finally {
      setLedgerLoading(false);
    }
  };

  const ledgerPageRows = ledgerEntries.map((entry) => ({
    tx: entry.transaction,
    eventName: entry.event_name,
    boothNumber: entry.booth_number,
    boothName: entry.brand_name,
    buyerUsername: entry.visitor_username,
    buyerQr: entry.visitor_qr,
  }));

  const openFlaggedQueue = () => {
    setActiveTab('bounty_fraud');
    window.setTimeout(() => {
      document.getElementById('flagged-activity-queue')?.scrollIntoView({
        behavior: 'smooth',
        block: 'start',
      });
    }, 50);
  };

  const togglePinReveal = (eventId: string) => {
    setRevealedPinEventIds((prev) => {
      const next = new Set(prev);
      if (next.has(eventId)) next.delete(eventId);
      else next.add(eventId);
      return next;
    });
  };

  const openMeetupEditor = (ev: Event) => {
    if (editingMeetupEventId === ev.id) {
      setEditingMeetupEventId(null);
      return;
    }
    setEditingMeetupEventId(ev.id);
    setMeetupLocationsDraft([...ev.meetup_locations]);
    setMeetupLocationInput('');
  };

  const goToTicketGenerator = (eventId: string) => {
    setSelectedEventId(eventId);
    setTicketCtaEventId(null);
    setActiveTab('tickets');
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  const showToast = (msg: string) => {
    setErrorMsg(null);
    setNotice(msg);
    window.setTimeout(() => {
      setNotice((prev) => (prev === msg ? null : prev));
    }, 4500);
  };

  // --------------------------------------------------------------------------
  // 1. MULTI-EVENT LIFECYCLE HANDLERS
  // --------------------------------------------------------------------------

  const handleCreateEvent = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleanName = newEventName.trim();
    const cleanPin = newEventPin.trim();
    const minSpend = Math.max(0, parseIdrInput(newEventMinSpend));

    if (cleanName.length < 3) {
      setErrorMsg('Event name must be at least 3 characters.');
      return;
    }
    if (cleanPin.length < 4) {
      setErrorMsg('Global Void Admin PIN must be at least 4 characters.');
      return;
    }
    if (newEventEndDate && !newEventStartDate) {
      setErrorMsg('Add a start date before the end date.');
      return;
    }
    if (newEventStartDate && newEventEndDate && newEventEndDate < newEventStartDate) {
      setErrorMsg('End date cannot be before the start date.');
      return;
    }
    let ticketingInput: TicketingConfigInput | null;
    try {
      ticketingInput = buildCreateEventTicketingInput(newEventTicketing);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Check the ticketing API fields.');
      return;
    }

    setCreatingEvent(true);
    setErrorMsg(null);
    try {
      const newEvent = await createEventAction({
        name: cleanName,
        description:
          newEventDesc.trim() || 'Live Dual-IDR POS & Stamp Rally event.',
        min_stamp_spend_idr: minSpend,
        admin_void_pin: cleanPin,
        meetup_locations: newMeetupLocations,
        start_date: newEventStartDate || undefined,
        end_date: newEventEndDate || undefined,
        event_time: newEventTime.trim() || undefined,
        venue_location: newEventVenue.trim() || undefined,
        ticketing_verification: ticketingInput,
      });
      setSelectedEventId(newEvent.id);
      setTicketCtaEventId(newEvent.id);
      setNewEventName('');
      setNewEventDesc('');
      setNewEventStartDate('');
      setNewEventEndDate('');
      setNewEventTime('');
      setNewEventVenue('');
      setNewMeetupLocations([...DEFAULT_MEETUP_LOCATIONS]);
      setNewMeetupLocationInput('');
      setNewEventTicketing(EMPTY_CREATE_EVENT_TICKETING);
      await soundFeedback.playSuccessChime(false);
      showToast(
        newEvent.ticketing_provider_type
          ? `Created draft event "${newEvent.name}" with ${TICKETING_BADGE_LABELS[newEvent.ticketing_provider_type]} ticket verification. Edit it anytime in Ticket Verification.`
          : `Created draft event "${newEvent.name}". Generate its ticket codes, then Start Event to go live.`
      );
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Unable to create event.');
    } finally {
      setCreatingEvent(false);
    }
  };

  const addNewMeetupLocation = () => {
    const location = newMeetupLocationInput.trim();
    if (!location) return;
    setNewMeetupLocations((locations) =>
      locations.some((item) => item.toLowerCase() === location.toLowerCase())
        ? locations
        : [...locations, location]
    );
    setNewMeetupLocationInput('');
  };

  const addMeetupLocation = () => {
    const location = meetupLocationInput.trim();
    if (!location) return;
    setMeetupLocationsDraft((locations) =>
      locations.some((item) => item.toLowerCase() === location.toLowerCase())
        ? locations
        : [...locations, location]
    );
    setMeetupLocationInput('');
  };

  const handleSaveMeetupLocations = async () => {
    if (!editingMeetupEventId) return;
    setSavingMeetupLocations(true);
    setErrorMsg(null);
    try {
      const updatedEvent = await updateEventMeetupLocations(
        editingMeetupEventId,
        meetupLocationsDraft
      );
      setMeetupLocationsDraft(updatedEvent.meetup_locations);
      setEditingMeetupEventId(null);
      showToast(`Meetup locations saved for ${updatedEvent.name}.`);
    } catch (err) {
      setErrorMsg(
        err instanceof Error ? err.message : 'Unable to save meetup locations.'
      );
    } finally {
      setSavingMeetupLocations(false);
    }
  };

  const handleSetEventStatus = async (ev: Event, nextStatus: 'active' | 'archived') => {
    try {
      const { event: updatedEvent, welcome_announcement } =
        await apiClient.updateEventStatus(
          ev.id,
          nextStatus,
          currentUser ?? undefined
        );

      updateLiveDataset((prev) => ({
        ...prev,
        events: prev.events.map((item) =>
          item.id === updatedEvent.id ? updatedEvent : item
        ),
        event_chat_messages: welcome_announcement
          ? [welcome_announcement, ...prev.event_chat_messages]
          : prev.event_chat_messages,
      }));

      await soundFeedback.playTapTick();
      if (nextStatus === 'active') setTicketCtaEventId(updatedEvent.id);
      showToast(
        nextStatus === 'active'
          ? `${ev.name} is now LIVE! Event Hub, POS & Group Chat activated.`
          : `${ev.name} has been archived and final standings locked.`
      );
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Unable to update event status.');
    }
  };

  // --------------------------------------------------------------------------
  // 2. TICKET CODE GENERATOR & CSV BULK IMPORT
  // --------------------------------------------------------------------------

  const handleGenerateTickets = async () => {
    if (!selectedEvent) return;
    const count = Math.max(1, Math.min(50, ticketBatchCount));

    try {
      const { tickets: newRows } = await apiClient.createEventTickets(
        selectedEvent.id,
        { mode: 'generate', role_type: ticketRole, count }
      );

      updateLiveDataset((prev) => ({
        ...prev,
        ticket_uids: [...newRows, ...prev.ticket_uids],
      }));
      await soundFeedback.playTapTick();
      showToast(
        `Generated ${newRows.length} ${ticketRole.toUpperCase()} Event Ticket Code(s) for ${selectedEvent.name}.`
      );
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Unable to generate tickets.');
    }
  };

  const processCsvTicketLines = async (rawText: string) => {
    if (!selectedEvent) return;
    const existingSet = new Set(liveDataset.ticket_uids.map((t) => t.uid_code.toUpperCase()));

    const lines = rawText
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);

    const parsedTickets: Array<{ uid_code: string; role_type: TicketRoleType }> = [];
    for (const line of lines) {
      const [rawCode, rawRole] = line.split(/[,\t;]/).map((s) => s.trim());
      if (!rawCode || rawCode.toLowerCase() === 'uid_code') continue;
      const cleanCode = rawCode.toUpperCase();
      if (existingSet.has(cleanCode)) continue;
      existingSet.add(cleanCode);

      const role: TicketRoleType =
        rawRole?.toLowerCase() === 'merchant' || cleanCode.endsWith('SLR')
          ? 'merchant'
          : 'buyer';

      parsedTickets.push({
        uid_code: cleanCode,
        role_type: role,
      });
    }

    if (parsedTickets.length === 0) {
      setErrorMsg('No new unique Event Ticket Codes found in CSV input.');
      return;
    }

    try {
      const { tickets: createdTickets } = await apiClient.createEventTickets(
        selectedEvent.id,
        { mode: 'import', tickets: parsedTickets }
      );

      updateLiveDataset((prev) => ({
        ...prev,
        ticket_uids: [...createdTickets, ...prev.ticket_uids],
      }));
      setCsvBulkText('');
      await soundFeedback.playTapTick();
      showToast(
        `Imported ${createdTickets.length} Event Ticket Code(s) into ${selectedEvent.name}.`
      );
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to import CSV ticket codes.');
    }
  };

  const handleCsvFileUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const text = await file.text();
    await processCsvTicketLines(text);
    e.target.value = '';
  };

  // --------------------------------------------------------------------------
  // 3. FLOOR TRAFFIC RADAR & COLD-BOOTH BOUNTY (MAX 3 BOOTHS, 30 MIN)
  // --------------------------------------------------------------------------

  const toggleColdBoothSelection = (tenantId: string) => {
    setSelectedColdBoothIds((prev) => {
      if (prev.includes(tenantId)) {
        return prev.filter((id) => id !== tenantId);
      }
      if (prev.length >= 3) {
        setErrorMsg('You can select up to 3 quiet booths at a time for Cold-Booth Bounty.');
        return prev;
      }
      setErrorMsg(null);
      return [...prev, tenantId];
    });
  };

  const handleActivateColdBounty = async () => {
    if (!selectedEvent || selectedColdBoothIds.length === 0) return;
    const parsedMult = Number.parseFloat(coldMultiplierInput);
    const multiplier =
      Number.isFinite(parsedMult) && parsedMult >= 1.05 && parsedMult <= 3.0
        ? Math.round(parsedMult * 100) / 100
        : 1.25;

    try {
      const { tenant_events: updatedBooths, announcement } =
        await apiClient.activateColdBounty(
          selectedEvent.id,
          {
            tenant_event_ids: selectedColdBoothIds,
            multiplier,
            duration_minutes: 30,
          },
          currentUser ?? undefined
        );

      const updatedMap = new Map(updatedBooths.map((te) => [te.id, te]));
      updateLiveDataset((prev) => ({
        ...prev,
        tenant_events: prev.tenant_events.map((te) => updatedMap.get(te.id) ?? te),
        event_chat_messages: announcement
          ? [announcement, ...prev.event_chat_messages]
          : prev.event_chat_messages,
      }));

      setSelectedColdBoothIds([]);
      await soundFeedback.playBountyFanfare(false);
      showToast(
        `Activated 30-min ${multiplier}x Gold Cold-Booth Bounty on ${updatedBooths.length} booth(s)!`
      );
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Unable to activate Cold-Booth Bounty.');
    }
  };

  const handleClearColdBounty = async (tenantEventId: string) => {
    if (!selectedEvent) return;
    try {
      const { tenant_event: updatedBooth } = await apiClient.clearColdBounty(
        selectedEvent.id,
        tenantEventId
      );
      updateLiveDataset((prev) => ({
        ...prev,
        tenant_events: upsertById(prev.tenant_events, updatedBooth),
      }));
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Unable to stop boost.');
    }
  };

  // --------------------------------------------------------------------------
  // 4. HOURLY HIDDEN BOUNTY SCHEDULER, FRAUD QUEUE & MASTER LEDGER CSV
  // --------------------------------------------------------------------------

  const handleToggleHiddenBounty = async (tenantEventId: string, nextValue: boolean) => {
    try {
      const { tenant_event: updatedBooth } = await apiClient.toggleHiddenBounty(
        tenantEventId,
        nextValue
      );
      updateLiveDataset((prev) => ({
        ...prev,
        tenant_events: upsertById(prev.tenant_events, updatedBooth),
      }));
      await soundFeedback.playTapTick();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Unable to toggle hidden bounty.');
    }
  };

  const handleRotateHourlyHiddenBounties = async () => {
    if (!selectedEvent || radarBooths.length === 0) return;
    const targetCount = Math.min(
      radarBooths.length,
      Math.max(3, Math.min(5, Math.ceil(radarBooths.length / 2)))
    );

    try {
      const { tenant_events: rotatedBooths } = await apiClient.rotateHiddenBounties(
        selectedEvent.id,
        targetCount
      );
      const updatedMap = new Map(rotatedBooths.map((te) => [te.id, te]));
      updateLiveDataset((prev) => ({
        ...prev,
        tenant_events: prev.tenant_events.map((te) => updatedMap.get(te.id) ?? te),
      }));

      const activeCount = rotatedBooths.filter((b) => b.is_hidden_bounty).length;
      await soundFeedback.playBountyFanfare(false);
      showToast(
        `Rotated ${activeCount} secret Hourly Hidden Bounty booths for ${selectedEvent.name}!`
      );
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Unable to rotate hidden bounties.');
    }
  };

  const handleDismissFraudFlag = async (txId: string) => {
    try {
      const { transaction: updatedTx } = await apiClient.dismissTransactionFlag(txId);
      updateLiveDataset((prev) => ({
        ...prev,
        transactions: prev.transactions.map((tx) =>
          tx.id === updatedTx.id ? updatedTx : tx
        ),
      }));
      showToast('Flag dismissed after organizer review.');
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Unable to dismiss flag.');
    }
  };

  const handleAdminVoidTransaction = async (tx: Transaction) => {
    const ev = liveDataset.events.find((e) => e.id === tx.event_id);
    if (!ev) return;

    try {
      const reverseRes = await apiClient.reversePosTransaction(
        {
          transaction_id: tx.id,
          admin_void_pin: ev.admin_void_pin,
        },
        currentUser?.id
      );

      updateLiveDataset((prev) => ({
        ...prev,
        transactions: prev.transactions.map((item) =>
          item.id === reverseRes.transaction.id ? reverseRes.transaction : item
        ),
        event_participants: reverseRes.participant
          ? prev.event_participants.map((p) =>
              p.id === reverseRes.participant!.id ? reverseRes.participant! : p
            )
          : prev.event_participants,
        tenant_events: upsertById(prev.tenant_events, reverseRes.tenant_event),
        stamps: reverseRes.reversed_stamp_id
          ? prev.stamps.filter((s) => s.id !== reverseRes.reversed_stamp_id)
          : prev.stamps,
      }));

      showToast(`Voided flagged transaction (${formatIdr(tx.actual_amount_idr)}).`);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Unable to void transaction.');
    }
  };

  const handleExportMasterLedgerCsv = () => {
    const headers = [
      'transaction_id',
      'event_name',
      'created_at',
      'booth_number',
      'booth_name',
      'buyer_username',
      'buyer_qr_code',
      'actual_amount_idr',
      'leaderboard_amount_idr',
      'multiplier_applied',
      'hit_hidden_bounty',
      'hidden_bounty_bonus_idr',
      'status',
      'is_flagged',
      'flag_reason',
      'items',
    ];

    const csvLines = [
      headers.join(','),
      ...masterLedgerRows.map((row) =>
        [
          row.tx.id,
          row.eventName,
          row.tx.created_at,
          row.boothNumber,
          row.boothName,
          row.buyerUsername,
          row.buyerQr,
          row.tx.actual_amount_idr,
          row.tx.leaderboard_amount_idr,
          row.tx.multiplier_applied,
          row.tx.hit_hidden_bounty,
          row.tx.hidden_bounty_bonus_idr,
          row.tx.status,
          row.tx.is_flagged,
          row.tx.flag_reason ?? '',
          row.itemsLabel,
        ]
          .map(csvEscape)
          .join(',')
      ),
    ];

    const blob = new Blob([csvLines.join('\n')], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `rallypos-master-ledger-${new Date().toISOString().slice(0, 10)}.csv`;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
    showToast(`Exported ${masterLedgerRows.length} Dual-IDR ledger row(s) to CSV.`);
  };

  return (
    <div className="mx-auto max-w-7xl space-y-6 px-4 py-6">
      {/* Header & Target Event Selector */}
      <section className="rounded-2xl border border-warning-500/35 bg-surface bg-gradient-to-br from-surface via-surface to-warning-950/30 p-6 shadow-xl">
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

        {/* Sub-navigation Tabs */}
        <div className="mt-5 flex flex-wrap gap-2 border-t border-line pt-4">
          {(
            [
              { id: 'radar', label: 'Floor Traffic Radar & Cold Bounty', icon: Radar },
              {
                id: 'bounty_fraud',
                label: 'Flagged, Bounties & Ledger',
                icon: ShieldAlert,
              },
              { id: 'tickets', label: 'Event Ticket Codes & CSV Import', icon: Ticket },
              { id: 'ticketing', label: 'Ticket Verification', icon: ShieldCheck },
              { id: 'lifecycle', label: 'Multi-Event Lifecycle', icon: Sparkles },
            ] as const
          ).map((tab) => {
            const Icon = tab.icon;
            return (
              <button
                key={tab.id}
                type="button"
                onClick={() => setActiveTab(tab.id)}
                className={`inline-flex items-center gap-2 rounded-xl px-4 py-2 text-xs font-bold transition ${
                  activeTab === tab.id
                    ? 'bg-warning-500 text-on-gold shadow-lg shadow-warning-500/20'
                    : 'border border-line bg-recess/60 text-ink-soft hover:bg-raised'
                }`}
              >
                <Icon className="h-4 w-4" />
                {tab.label}
                {tab.id === 'bounty_fraud' && flaggedTransactions.length > 0 && (
                  <span className="rounded-full bg-danger-600 px-1.5 py-0.5 text-[10px] font-extrabold text-on-brand">
                    {flaggedTransactions.length}
                  </span>
                )}
              </button>
            );
          })}
        </div>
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

      {/* TAB 1: FLOOR TRAFFIC RADAR & COLD-BOOTH BOUNTY SWITCH */}
      {activeTab === 'radar' && selectedEvent && (
        <div className="space-y-6">
          <div className="rounded-2xl border border-line bg-surface/95 p-6 shadow-xl">
            <div className="flex flex-wrap items-center justify-between gap-4">
              <div>
                <h2 className="flex items-center gap-2 text-lg font-bold text-ink">
                  <Radar className="h-5 w-5 text-warning-400" />
                  Floor Traffic Radar &mdash; {selectedEvent.name}
                </h2>
                <p className="mt-1 text-xs text-ink-muted">
                  Sorted from lowest to highest unique visitors. Select up to 3 quiet booths to
                  launch a 30-minute Gold Cold-Booth Bounty.
                </p>
                {organizerBooths.length > 0 && (
                  <p className="mt-1 text-[11px] text-ink-dim">
                    Organizer booths are excluded from boosts and bounties:{' '}
                    {organizerBooths.map((b) => `${b.booth_number} ${b.brand_name}`).join(', ')}.
                  </p>
                )}
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <div className="flex items-center gap-1.5 rounded-xl border border-line-strong bg-recess px-3 py-1.5 text-xs">
                  <span className="text-ink-muted">Boost:</span>
                  <input
                    type="number"
                    step="0.05"
                    min="1.10"
                    max="3.00"
                    value={coldMultiplierInput}
                    onChange={(e) => setColdMultiplierInput(e.target.value)}
                    className="w-14 bg-transparent font-mono font-bold text-warning-300 focus:outline-none"
                  />
                  <span className="text-ink-muted">x</span>
                </div>

                <button
                  type="button"
                  disabled={selectedColdBoothIds.length === 0}
                  onClick={() => void handleActivateColdBounty()}
                  className="tm-disabled inline-flex items-center gap-1.5 rounded-xl bg-warning-500 px-4 py-2 text-xs font-bold text-on-gold shadow-lg shadow-warning-500/20 transition hover:bg-warning-400"
                >
                  <Zap className="h-4 w-4" />
                  Trigger 30m Gold Bounty ({selectedColdBoothIds.length}/3)
                </button>
              </div>
            </div>

            {radarBooths.length === 0 ? (
              <div className="mt-5 flex flex-col items-center rounded-xl border border-dashed border-line bg-recess/60 px-4 py-10 text-center">
                <Radar className="h-8 w-8 text-ink-dim" aria-hidden="true" />
                <p className="mt-2 text-sm font-semibold text-ink">No tenant booths yet</p>
                <p className="mt-1 max-w-md text-xs text-ink-muted">
                  Booths appear here once tenants check in to {selectedEvent.name} with a Booth
                  Event Ticket Code. Generate codes in the Event Ticket Codes tab, or switch
                  &ldquo;Managing Event&rdquo; above.
                </p>
                <button
                  type="button"
                  onClick={() => setActiveTab('tickets')}
                  className="tm-btn-secondary mt-4 min-h-[40px] px-4 py-2 text-xs"
                >
                  <Ticket className="h-4 w-4" aria-hidden="true" />
                  Open Event Ticket Codes
                </button>
              </div>
            ) : (
            <div className="mt-5 overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead>
                  <tr className="border-b border-line text-[11px] uppercase tracking-wider text-ink-muted">
                    <th className="py-2.5 pr-3">Select</th>
                    <th className="py-2.5 pr-3">Booth</th>
                    <th className="py-2.5 pr-3">Total Visitors</th>
                    <th className="py-2.5 pr-3">Real Sales (IDR)</th>
                    <th className="py-2.5 pr-3">Cold-Booth Bounty Status</th>
                    <th className="py-2.5 text-right">Action</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-line/80">
                  {radarBooths.map((booth) => {
                    const checked = selectedColdBoothIds.includes(booth.id);
                    const coldRemainingMs = booth.cold_bounty_expires_at
                      ? Math.max(0, Date.parse(booth.cold_bounty_expires_at) - nowMs)
                      : 0;
                    const isColdActive =
                      booth.is_cold_bounty &&
                      (!booth.cold_bounty_expires_at || coldRemainingMs > 0);

                    return (
                      <tr key={booth.id} className="hover:bg-recess/50">
                        <td className="py-3 pr-3">
                          <input
                            type="checkbox"
                            checked={checked}
                            onChange={() => toggleColdBoothSelection(booth.id)}
                            className="h-4 w-4 rounded border-line-strong bg-recess text-warning-500"
                            aria-label={`Select ${booth.brand_name}`}
                          />
                        </td>
                        <td className="py-3 pr-3">
                          <span className="mr-2 rounded bg-raised px-1.5 py-0.5 font-mono font-bold text-brand-highlight">
                            {booth.booth_number}
                          </span>
                          <span className="font-semibold text-ink">{booth.brand_name}</span>
                        </td>
                        <td className="py-3 pr-3">
                          <span
                            className={`rounded-full px-2.5 py-0.5 font-mono font-bold ${
                              booth.total_buyers <= 2
                                ? 'bg-danger-500/20 text-danger-300'
                                : 'bg-success-500/15 text-success-300'
                            }`}
                          >
                            {booth.total_buyers} {booth.total_buyers === 1 ? 'visitor' : 'visitors'}
                          </span>
                        </td>
                        <td className="py-3 pr-3 font-mono font-semibold text-ink">
                          {formatIdr(booth.event_sales_idr)}
                        </td>
                        <td className="py-3 pr-3">
                          {isColdActive ? (
                            <span className="inline-flex items-center gap-1 rounded-full border border-warning-400/50 bg-warning-500/15 px-2.5 py-0.5 font-bold text-warning-300">
                              <Flame className="h-3 w-3" />
                              {booth.cold_bounty_multiplier ?? selectedEvent.cold_bounty_multiplier}x Gold (
                              {Math.ceil(coldRemainingMs / 60_000)}m left)
                            </span>
                          ) : (
                            <span className="text-ink-dim">Standard 1.0x</span>
                          )}
                        </td>
                        <td className="py-3 text-right">
                          {isColdActive && (
                            <button
                              type="button"
                              onClick={() => void handleClearColdBounty(booth.id)}
                              className="rounded-lg border border-line-strong px-2.5 py-1 text-[11px] font-semibold text-ink-soft hover:bg-raised"
                            >
                              Stop Boost
                            </button>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
            )}
          </div>
        </div>
      )}

      {/* TAB 2: HOURLY HIDDEN BOUNTIES, FRAUD QUEUE & MASTER LEDGER CSV */}
      {activeTab === 'bounty_fraud' && selectedEvent && (
        <div className="space-y-6">
          {/* Flagged Rapid-Fire Fraud Queue */}
          <section
            id="flagged-activity-queue"
            className="scroll-mt-20 rounded-2xl border border-danger-500/30 bg-surface/95 p-6 shadow-xl"
          >
            <h2 className="flex items-center gap-2 text-lg font-bold text-ink">
              <AlertTriangle className="h-5 w-5 text-danger-400" />
              Flagged Activity Queue ({flaggedTransactions.length})
            </h2>
            <p className="mt-1 text-xs text-ink-muted">
              Rapid-fire cross-booth scan anomalies or unusual high-value orders awaiting review.
            </p>

            {flaggedTransactions.length === 0 ? (
              <p className="mt-4 rounded-xl border border-line bg-recess/60 p-4 text-xs text-ink-muted">
                No flagged anomalies in {selectedEvent.name}.
              </p>
            ) : (
              <div className="mt-4 space-y-2.5">
                {flaggedTransactions.map((tx) => {
                  const booth = boothMap.get(tx.tenant_event_id);
                  const part = tx.participant_id
                    ? liveDataset.event_participants.find((p) => p.id === tx.participant_id)
                    : undefined;
                  const buyer = part ? userMap.get(part.user_id) : undefined;
                  const walkUp = tx.participant_id === null;
                  return (
                    <div
                      key={tx.id}
                      className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-danger-500/35 bg-danger-950/20 px-4 py-3 text-xs"
                    >
                      <div>
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="font-bold text-ink">
                            {walkUp
                              ? `${WALK_UP_LABEL} (${UNCLAIMED_LABEL})`
                              : `${buyer?.username ?? 'Visitor'} (${part?.qr_code ?? '-'})`}
                          </span>
                          <span className="text-ink-muted">&rarr;</span>
                          <span className="font-semibold text-brand-highlight">
                            {booth?.booth_number} {booth?.brand_name}
                          </span>
                          <span className="rounded bg-danger-500/20 px-2 py-0.5 font-bold text-danger-200">
                            {tx.flag_reason ?? 'ANOMALY'}
                          </span>
                        </div>
                        <p className="mt-1 text-[11px] text-ink-muted">
                          Actual: {formatIdr(tx.actual_amount_idr)} &middot; Leaderboard:{' '}
                          {formatIdr(tx.leaderboard_amount_idr)} &middot;{' '}
                          {new Date(tx.created_at).toLocaleString('id-ID')}
                        </p>
                      </div>

                      <div className="flex items-center gap-2">
                        <button
                          type="button"
                          onClick={() => void handleDismissFraudFlag(tx.id)}
                          className="rounded-lg border border-line-strong bg-raised px-3 py-1.5 font-semibold text-ink hover:bg-line-strong"
                        >
                          Dismiss Flag
                        </button>
                        {tx.status === 'completed' && (
                          <button
                            type="button"
                            onClick={() => void handleAdminVoidTransaction(tx)}
                            className="tm-btn-danger rounded-lg px-3 py-1.5"
                          >
                            <RotateCcw className="h-3.5 w-3.5" />
                            Void Order
                          </button>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </section>

          {/* Hourly Hidden Bounty Scheduler */}
          <section className="rounded-2xl border border-line bg-surface/95 p-6 shadow-xl">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <h2 className="flex items-center gap-2 text-lg font-bold text-ink">
                  <Gift className="h-5 w-5 text-accent-400" />
                  Hourly Hidden Bounty Scheduler (3–5 Secret Booths)
                </h2>
                <p className="mt-1 text-xs text-ink-muted">
                  Secret booths trigger surprise prize alerts at POS checkout and award +
                  {formatIdr(selectedEvent.hidden_bounty_bonus_idr)} Leaderboard IDR.
                </p>
              </div>

              <button
                type="button"
                onClick={() => void handleRotateHourlyHiddenBounties()}
                className="inline-flex items-center gap-1.5 rounded-xl bg-accent-600 px-4 py-2 text-xs font-bold text-on-brand hover:bg-accent-500"
              >
                <Shuffle className="h-4 w-4" />
                Rotate 3–5 Secret Booths
              </button>
            </div>

            <div className="mt-4 grid gap-2.5 sm:grid-cols-2 lg:grid-cols-4">
              {radarBooths.map((booth) => (
                <button
                  key={booth.id}
                  type="button"
                  onClick={() =>
                    void handleToggleHiddenBounty(booth.id, !booth.is_hidden_bounty)
                  }
                  className={`flex items-center justify-between rounded-xl border p-3 text-left text-xs transition ${
                    booth.is_hidden_bounty
                      ? 'border-accent-400/60 bg-accent-500/15 text-ink'
                      : 'border-line bg-recess/60 text-ink-muted hover:border-line-strong'
                  }`}
                >
                  <div className="min-w-0 pr-2">
                    <span className="font-mono text-[10px] font-bold text-brand-highlight">
                      {booth.booth_number}
                    </span>
                    <p className="truncate font-semibold text-ink">{booth.brand_name}</p>
                  </div>
                  <span
                    className={`shrink-0 rounded-full px-2 py-0.5 text-[10px] font-bold ${
                      booth.is_hidden_bounty
                        ? 'bg-accent-500 text-on-brand'
                        : 'bg-raised text-ink-muted'
                    }`}
                  >
                    {booth.is_hidden_bounty ? 'SECRET ON' : 'OFF'}
                  </span>
                </button>
              ))}
            </div>
          </section>

          {/* Searchable Master Dual-IDR Ledger + CSV Export */}
          <section className="rounded-2xl border border-line bg-surface/95 p-6 shadow-xl">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <h2 className="flex items-center gap-2 text-lg font-bold text-ink">
                  <FileSpreadsheet className="h-5 w-5 text-success-400" />
                  Master Dual-IDR Ledger ({ledgerTotal})
                </h2>
                <p className="mt-1 text-xs text-ink-muted">
                  Full audit log comparing real <code>actual_amount_idr</code> vs boosted{' '}
                  <code>leaderboard_amount_idr</code>.
                </p>
              </div>

              <button
                type="button"
                onClick={handleExportMasterLedgerCsv}
                className="inline-flex items-center gap-1.5 rounded-xl bg-success-600 px-4 py-2 text-xs font-bold text-on-brand hover:bg-success-500"
              >
                <Download className="h-4 w-4" />
                Export CSV
              </button>
            </div>

            <div className="mt-4 grid gap-2 sm:grid-cols-3">
              <div className="relative">
                <Search className="absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-ink-dim" />
                <input
                  type="text"
                  value={ledgerSearch}
                  onChange={(e) => setLedgerSearch(e.target.value)}
                  placeholder="Search visitor, QR, or booth..."
                  className="w-full rounded-xl border border-line-strong bg-recess py-2 pl-8 pr-3 text-xs text-ink"
                />
              </div>
              <select
                value={ledgerEventFilter}
                onChange={(e) => setLedgerEventFilter(e.target.value)}
                className="rounded-xl border border-line-strong bg-recess px-3 py-2 text-xs text-ink"
              >
                <option value="ALL">All Events (Active &amp; Archived)</option>
                {liveDataset.events.map((ev) => (
                  <option key={ev.id} value={ev.id}>
                    {ev.name}
                  </option>
                ))}
              </select>
              <select
                value={ledgerStatusFilter}
                onChange={(e) =>
                  setLedgerStatusFilter(
                    e.target.value as 'all' | 'completed' | 'voided' | 'flagged'
                  )
                }
                className="rounded-xl border border-line-strong bg-recess px-3 py-2 text-xs text-ink"
              >
                <option value="all">All Statuses</option>
                <option value="completed">Completed Only</option>
                <option value="voided">Voided Only</option>
                <option value="flagged">Flagged Only</option>
              </select>
            </div>

            <div className="mt-4 overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead>
                  <tr className="border-b border-line text-[11px] uppercase tracking-wider text-ink-muted">
                    <th className="py-2 pr-3">Time / Event</th>
                    <th className="py-2 pr-3">Visitor</th>
                    <th className="py-2 pr-3">Booth</th>
                    <th className="py-2 pr-3">Actual IDR</th>
                    <th className="py-2 pr-3">Leaderboard IDR</th>
                    <th className="py-2">Status</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-line/70">
                  {ledgerPageRows.map((row) => (
                    <tr key={row.tx.id} className="hover:bg-recess/50">
                      <td className="py-2.5 pr-3">
                        <p className="font-medium text-ink">{row.eventName}</p>
                        <p className="text-[11px] text-ink-muted">
                          {new Date(row.tx.created_at).toLocaleString('id-ID')}
                        </p>
                      </td>
                      <td className="py-2.5 pr-3">
                        <p className="font-semibold text-ink">{row.buyerUsername}</p>
                        <p className="font-mono text-[10px] text-brand-highlight">{row.buyerQr}</p>
                      </td>
                      <td className="py-2.5 pr-3">
                        <span className="font-mono text-[11px] text-ink-muted">
                          {row.boothNumber}
                        </span>{' '}
                        <span className="text-ink">{row.boothName}</span>
                        <TransactionItemsList
                          items={row.tx.items}
                          voided={row.tx.status === 'voided'}
                          className="mt-1 max-w-[16rem]"
                        />
                      </td>
                      <td className="py-2.5 pr-3 font-mono font-bold text-ink">
                        {formatIdr(row.tx.actual_amount_idr)}
                      </td>
                      <td className="py-2.5 pr-3 font-mono font-bold text-warning-300">
                        {formatIdr(row.tx.leaderboard_amount_idr)}
                        {row.tx.multiplier_applied > 1 && (
                          <span className="ml-1 text-[10px] text-success-300">
                            ({row.tx.multiplier_applied}x)
                          </span>
                        )}
                      </td>
                      <td className="py-2.5">
                        <span
                          className={`rounded-full px-2 py-0.5 text-[10px] font-bold uppercase ${
                            row.tx.status === 'voided'
                              ? 'bg-raised text-ink-muted'
                              : row.tx.is_flagged
                                ? 'bg-danger-500/20 text-danger-300'
                                : 'bg-success-500/15 text-success-300'
                          }`}
                        >
                          {row.tx.status === 'voided'
                            ? 'Voided'
                            : row.tx.is_flagged
                              ? 'Flagged'
                              : 'Completed'}
                        </span>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            <div className="mt-3 flex flex-wrap items-center justify-between gap-2 text-xs text-ink-muted">
              <span aria-live="polite">
                {ledgerError ? (
                  <span className="text-danger-300">{ledgerError}</span>
                ) : ledgerTotal === 0 ? (
                  ledgerLoading ? 'Loading…' : 'No rows'
                ) : (
                  `Showing ${ledgerEntries.length} of ${ledgerTotal}`
                )}
              </span>
              {ledgerHasMore && (
                <button
                  type="button"
                  disabled={ledgerLoading}
                  onClick={() => void loadMoreLedger()}
                  className="inline-flex min-h-[32px] items-center gap-1 rounded-lg border border-line-strong px-3 py-1 font-semibold text-ink hover:bg-raised disabled:opacity-40"
                  aria-label={`Load more ledger rows (${ledgerTotal - ledgerEntries.length} remaining)`}
                >
                  {ledgerLoading ? 'Loading…' : 'Load more'}
                </button>
              )}
            </div>
          </section>
        </div>
      )}

      {/* TAB: EXTERNAL TICKET HOLDER VERIFICATION (Phase 12) */}
      {activeTab === 'ticketing' && selectedEvent && (
        <TicketingIntegrationPanel key={selectedEvent.id} event={selectedEvent} />
      )}

      {/* TAB 3: TICKET UID GENERATOR & CSV IMPORT */}
      {activeTab === 'tickets' && selectedEvent && (
        <div className="grid gap-6 lg:grid-cols-12">
          {selectedExternalProvider && (
            <div
              role="note"
              data-testid="ticket-codes-external-banner"
              className="flex items-start gap-2 rounded-xl border border-info-500/30 bg-info-500/10 px-4 py-2.5 text-xs text-info-200 lg:col-span-12"
            >
              <Info className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
              <span>{ticketCodesExternalBanner(selectedExternalProvider)}</span>
            </div>
          )}
          <div className="space-y-4 lg:col-span-5">
            <div className="rounded-2xl border border-line bg-surface/95 p-5">
              <h2 className="flex items-center gap-2 text-base font-bold text-ink">
                <Ticket className="h-5 w-5 text-brand-highlight" />
                Generate Event Ticket Codes
              </h2>
              <p className="mt-1 text-xs text-ink-muted">
                Create Visitor or Booth Event Ticket Codes for <strong>{selectedEvent.name}</strong>.
              </p>

              <div className="mt-4 grid grid-cols-2 gap-2">
                <select
                  value={ticketRole}
                  onChange={(e) => setTicketRole(e.target.value as TicketRoleType)}
                  className="rounded-xl border border-line-strong bg-recess px-3 py-2 text-xs font-semibold text-ink"
                >
                  {selectedExternalProvider ? (
                    <>
                      <option value="merchant">Tenant Booth (SLR)</option>
                      <option value="buyer">Visitor Comp Pass (BYR)</option>
                    </>
                  ) : (
                    <>
                      <option value="buyer">Visitor Ticket (BYR)</option>
                      <option value="merchant">Tenant Booth (SLR)</option>
                    </>
                  )}
                </select>
                <input
                  type="number"
                  min={1}
                  max={50}
                  value={ticketBatchCount}
                  onChange={(e) => setTicketBatchCount(Number(e.target.value) || 1)}
                  className="rounded-xl border border-line-strong bg-recess px-3 py-2 text-xs text-ink"
                />
              </div>

              <button
                type="button"
                onClick={() => void handleGenerateTickets()}
                className="mt-3 flex w-full items-center justify-center gap-1.5 rounded-xl bg-brand px-4 py-2.5 text-xs font-bold text-on-brand hover:bg-brand-hover"
              >
                <Plus className="h-4 w-4" />
                Generate {ticketBatchCount} Ticket(s)
              </button>
            </div>

            <div className="rounded-2xl border border-line bg-surface/95 p-5">
              <h3 className="flex items-center gap-2 text-sm font-bold text-ink">
                <Upload className="h-4 w-4 text-success-400" />
                Bulk CSV Import
              </h3>
              <p className="mt-1 text-xs text-ink-muted">
                Format: <code>TKT-9001-BYR,buyer</code> or <code>TKT-9002-SLR,merchant</code>
              </p>

              <textarea
                rows={4}
                value={csvBulkText}
                onChange={(e) => setCsvBulkText(e.target.value)}
                placeholder={'TKT-9001-BYR,buyer\nTKT-9002-SLR,merchant'}
                className="mt-3 w-full rounded-xl border border-line-strong bg-recess p-3 font-mono text-xs text-ink"
              />

              <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
                <label className="cursor-pointer rounded-xl border border-line-strong bg-raised px-3 py-2 text-xs font-semibold text-ink hover:bg-line-strong">
                  Upload .CSV File
                  <input
                    type="file"
                    accept=".csv,.txt"
                    onChange={handleCsvFileUpload}
                    className="hidden"
                  />
                </label>
                <button
                  type="button"
                  disabled={!csvBulkText.trim()}
                  onClick={() => void processCsvTicketLines(csvBulkText)}
                  className="tm-disabled rounded-xl bg-success-600 px-4 py-2 text-xs font-bold text-on-brand hover:bg-success-500"
                >
                  Import Pasted Lines
                </button>
              </div>
            </div>
          </div>

          <div className="rounded-2xl border border-line bg-surface/95 p-5 lg:col-span-7">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-base font-bold text-ink">
                Ticket Registry ({eventTickets.length})
              </h3>
              <input
                type="text"
                value={ticketSearch}
                onChange={(e) => setTicketSearch(e.target.value)}
                placeholder="Search Event Ticket Code or claimer..."
                className="rounded-xl border border-line-strong bg-recess px-3 py-1.5 text-xs text-ink"
              />
            </div>

            <div className="mt-4 max-h-[460px] space-y-2 overflow-y-auto pr-1">
              {eventTickets.map((t) => {
                const claimer = t.claimed_by_user_id
                  ? userMap.get(t.claimed_by_user_id)
                  : undefined;
                return (
                  <div
                    key={t.id}
                    className="flex items-center justify-between gap-3 rounded-xl border border-line bg-recess/75 px-3.5 py-2.5 text-xs"
                  >
                    <div className="flex items-center gap-2.5">
                      <span className="font-mono font-bold text-ink">{t.uid_code}</span>
                      <span
                        className={`rounded-full px-2 py-0.5 text-[10px] font-bold uppercase ${
                          t.role_type === 'merchant'
                            ? 'bg-success-500/20 text-success-300'
                            : 'bg-accent-500/20 text-brand-highlight'
                        }`}
                      >
                        {t.role_type}
                      </span>
                    </div>

                    <div className="flex items-center gap-2">
                      {claimer ? (
                        <span className="inline-flex items-center gap-1 text-success-300">
                          <CheckCircle2 className="h-3.5 w-3.5" />
                          Claimed by {claimer.username}
                        </span>
                      ) : (
                        <span className="text-ink-muted">Unclaimed</span>
                      )}
                      <button
                        type="button"
                        onClick={() => {
                          void navigator.clipboard?.writeText(t.uid_code);
                          setCopiedTicketId(t.id);
                          window.setTimeout(() => setCopiedTicketId(null), 1200);
                        }}
                        className="rounded-lg bg-raised p-1.5 text-ink-soft hover:text-ink"
                        title="Copy Event Ticket Code"
                      >
                        <Copy className="h-3.5 w-3.5" />
                      </button>
                      {copiedTicketId === t.id && (
                        <span className="text-[10px] text-success-300">Copied</span>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        </div>
      )}

      {/* TAB 4: MULTI-EVENT LIFECYCLE MANAGER */}
      {activeTab === 'lifecycle' && (
        <div className="grid gap-6 lg:grid-cols-12">
          <form
            onSubmit={handleCreateEvent}
            className="space-y-4 rounded-2xl border border-line bg-surface/95 p-6 lg:col-span-5"
          >
            <h2 className="flex items-center gap-2 text-lg font-bold text-ink">
              <Plus className="h-5 w-5 text-success-400" />
              Create New Event
            </h2>
            <div>
              <label className="mb-1 block text-xs font-semibold uppercase tracking-wider text-ink-soft">
                Event Name
              </label>
              <input
                type="text"
                required
                value={newEventName}
                onChange={(e) => setNewEventName(e.target.value)}
                placeholder="e.g. Comifuro 21"
                className="w-full rounded-xl border border-line-strong bg-recess px-3.5 py-2 text-sm text-ink"
              />
            </div>
            <div>
              <label className="mb-1 block text-xs font-semibold uppercase tracking-wider text-ink-soft">
                Description
              </label>
              <textarea
                rows={2}
                value={newEventDesc}
                onChange={(e) => setNewEventDesc(e.target.value)}
                placeholder="Convention theme & stamp rally rules..."
                className="w-full rounded-xl border border-line-strong bg-recess px-3.5 py-2 text-sm text-ink"
              />
            </div>
            <div className="grid gap-3 sm:grid-cols-2">
              <div>
                <label
                  htmlFor="new-event-start-date"
                  className="mb-1 block text-xs font-semibold uppercase tracking-wider text-ink-soft"
                >
                  Date
                </label>
                <input
                  id="new-event-start-date"
                  type="date"
                  value={newEventStartDate}
                  onChange={(e) => {
                    setNewEventStartDate(e.target.value);
                    if (newEventEndDate && e.target.value && newEventEndDate < e.target.value) {
                      setNewEventEndDate('');
                    }
                  }}
                  className="w-full rounded-xl border border-line-strong bg-recess px-3 py-2 text-xs text-ink"
                />
              </div>
              <div>
                <label
                  htmlFor="new-event-end-date"
                  className="mb-1 block text-xs font-semibold uppercase tracking-wider text-ink-soft"
                >
                  End Date <span className="font-normal normal-case tracking-normal text-ink-muted">(multi-day)</span>
                </label>
                <input
                  id="new-event-end-date"
                  type="date"
                  value={newEventEndDate}
                  min={newEventStartDate || undefined}
                  disabled={!newEventStartDate}
                  onChange={(e) => setNewEventEndDate(e.target.value)}
                  className="w-full rounded-xl border border-line-strong bg-recess px-3 py-2 text-xs text-ink disabled:opacity-50"
                />
              </div>
              <div>
                <label
                  htmlFor="new-event-time"
                  className="mb-1 block text-xs font-semibold uppercase tracking-wider text-ink-soft"
                >
                  Time
                </label>
                <input
                  id="new-event-time"
                  type="text"
                  maxLength={60}
                  value={newEventTime}
                  onChange={(e) => setNewEventTime(e.target.value)}
                  placeholder="e.g. 10:00 – 18:00 WIB"
                  className="w-full rounded-xl border border-line-strong bg-recess px-3 py-2 text-xs text-ink"
                />
              </div>
              <div>
                <label
                  htmlFor="new-event-venue"
                  className="mb-1 block text-xs font-semibold uppercase tracking-wider text-ink-soft"
                >
                  Location / Venue
                </label>
                <input
                  id="new-event-venue"
                  type="text"
                  maxLength={160}
                  value={newEventVenue}
                  onChange={(e) => setNewEventVenue(e.target.value)}
                  placeholder="e.g. ICE BSD City"
                  className="w-full rounded-xl border border-line-strong bg-recess px-3 py-2 text-xs text-ink"
                />
              </div>
            </div>
            <section className="space-y-2 rounded-xl border border-line bg-recess/60 p-3">
              <h3 className="text-xs font-bold uppercase tracking-wider text-ink">
                Meetup Locations for this new event
              </h3>
              <div className="flex gap-2">
                <input
                  type="text"
                  value={newMeetupLocationInput}
                  onChange={(e) => setNewMeetupLocationInput(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      addNewMeetupLocation();
                    }
                  }}
                  placeholder="e.g. West Atrium"
                  className="min-w-0 flex-1 rounded-lg border border-line-strong bg-recess px-3 py-2 text-xs text-ink"
                />
                <button
                  type="button"
                  onClick={addNewMeetupLocation}
                  className="rounded-lg border border-accent-500/40 px-3 py-2 text-xs font-semibold text-accent-200 hover:bg-accent-500/15"
                >
                  Add
                </button>
              </div>
              <div className="flex flex-wrap gap-2">
                {newMeetupLocations.map((location) => (
                  <span
                    key={location}
                    className="inline-flex items-center gap-1 rounded-full border border-line-strong bg-surface px-2.5 py-1 text-[11px] text-ink"
                  >
                    {location}
                    <button
                      type="button"
                      disabled={newMeetupLocations.length <= 1}
                      onClick={() =>
                        setNewMeetupLocations((locations) =>
                          locations.filter((item) => item !== location)
                        )
                      }
                      className="text-ink-muted hover:text-ink disabled:cursor-not-allowed disabled:opacity-40"
                      aria-label={`Remove ${location}`}
                    >
                      <X className="h-3 w-3" />
                    </button>
                  </span>
                ))}
              </div>
            </section>
            <div className="grid gap-3 sm:grid-cols-2">
              <div>
                <label className="mb-1 block text-xs font-semibold uppercase tracking-wider text-ink-soft">
                  Min Spend / Stamp
                </label>
                <input
                  type="text"
                  inputMode="numeric"
                  value={formatIdr(parseIdrInput(newEventMinSpend))}
                  onChange={(e) => setNewEventMinSpend(e.target.value)}
                  className="w-full rounded-xl border border-line-strong bg-recess px-3 py-2 font-mono text-xs text-ink"
                />
              </div>
              <div>
                <label className="mb-1 flex items-center gap-1 text-xs font-semibold uppercase tracking-wider text-ink-soft">
                  <KeyRound className="h-3.5 w-3.5 text-warning-400" />
                  Global Void PIN
                </label>
                <input
                  type="text"
                  required
                  minLength={4}
                  value={newEventPin}
                  onChange={(e) => setNewEventPin(e.target.value)}
                  className="w-full rounded-xl border border-line-strong bg-recess px-3 py-2 font-mono text-xs text-ink"
                />
              </div>
            </div>
            <CreateEventTicketingSection
              draft={newEventTicketing}
              onChange={setNewEventTicketing}
              disabled={creatingEvent}
            />
            <button
              type="submit"
              disabled={creatingEvent}
              className="tm-disabled flex w-full items-center justify-center gap-2 rounded-xl bg-success-600 px-4 py-2.5 text-xs font-bold text-on-brand hover:bg-success-500"
            >
              <Plus className="h-4 w-4" />
              {creatingEvent ? 'Creating...' : 'Create Draft Event'}
            </button>
          </form>

          <div className="space-y-3 rounded-2xl border border-line bg-surface/95 p-6 lg:col-span-7">
            <h2 className="text-lg font-bold text-ink">
              All Events ({liveDataset.events.length})
            </h2>
            {liveDataset.events.map((ev) => {
              const pinRevealed = revealedPinEventIds.has(ev.id);
              const ticketCount = ticketCountByEvent.get(ev.id) ?? 0;
              const boothCodeCount = boothCodeCountByEvent.get(ev.id) ?? 0;
              const externalProvider = externalTicketingProviderName(ev);
              const ticketCta = eventTicketCta({
                archived: ev.status === 'archived',
                providerName: externalProvider,
                ticketCount,
                boothCodeCount,
                justCreated: ticketCtaEventId === ev.id,
              });
              const editingMeetups = editingMeetupEventId === ev.id;
              return (
                <div
                  key={ev.id}
                  className={`rounded-xl border bg-recess/70 p-4 ${
                    ticketCtaEventId === ev.id ? 'border-success-500/50' : 'border-line'
                  }`}
                >
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <div>
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-base font-bold text-ink">{ev.name}</span>
                        <span
                          className={`rounded-full px-2 py-0.5 text-[10px] font-bold uppercase ${
                            ev.status === 'active'
                              ? 'bg-success-500/20 text-success-300'
                              : ev.status === 'draft'
                                ? 'bg-accent-500/20 text-brand-highlight'
                                : 'bg-raised text-ink-muted'
                          }`}
                        >
                          {ev.status}
                        </span>
                        {ev.ticketing_provider_type && (
                          <button
                            type="button"
                            onClick={() => {
                              setSelectedEventId(ev.id);
                              setActiveTab('ticketing');
                            }}
                            data-testid="event-ticketing-badge"
                            title="Open Ticket Verification for this event"
                            className="inline-flex items-center gap-1 rounded-full border border-line-strong bg-surface px-2 py-0.5 text-[10px] font-semibold text-ink hover:bg-raised"
                          >
                            <ShieldCheck className="h-3 w-3" aria-hidden="true" />
                            {TICKETING_BADGE_LABELS[ev.ticketing_provider_type]}
                            {!ev.ticketing_enabled && <span className="text-ink-muted">· off</span>}
                          </button>
                        )}
                      </div>
                      <EventScheduleMeta event={ev} className="mt-1" />
                      <p className="mt-1 flex flex-wrap items-center gap-1 text-xs text-ink-muted">
                        Min Stamp: {formatIdr(ev.min_stamp_spend_idr)} &middot;{' '}
                        <span data-testid="event-ticket-summary">
                          {eventTicketSummary(externalProvider, ticketCount, boothCodeCount)}
                        </span>{' '}
                        &middot; Void PIN:
                        <code className="font-mono text-warning-300">
                          {pinRevealed ? ev.admin_void_pin : '••••••'}
                        </code>
                        <button
                          type="button"
                          onClick={() => togglePinReveal(ev.id)}
                          className="rounded p-0.5 text-ink-muted hover:text-ink"
                          aria-label={pinRevealed ? `Hide void PIN for ${ev.name}` : `Show void PIN for ${ev.name}`}
                          title={pinRevealed ? 'Hide PIN' : 'Show PIN'}
                        >
                          {pinRevealed ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
                        </button>
                      </p>
                    </div>

                    <div className="flex flex-wrap items-center gap-2">
                      <button
                        type="button"
                        onClick={() => openMeetupEditor(ev)}
                        aria-expanded={editingMeetups}
                        className="inline-flex items-center gap-1 rounded-xl border border-line-strong px-3 py-2 text-xs font-semibold text-ink-soft hover:bg-raised"
                      >
                        <MapPin className="h-3.5 w-3.5 text-info-400" />
                        Meetup Locations ({ev.meetup_locations.length})
                        <ChevronDown
                          className={`h-3.5 w-3.5 transition ${editingMeetups ? 'rotate-180' : ''}`}
                        />
                      </button>
                      {ev.status === 'draft' && (
                        <button
                          type="button"
                          onClick={() => void handleSetEventStatus(ev, 'active')}
                          className="inline-flex items-center gap-1 rounded-xl bg-success-600 px-3.5 py-2 text-xs font-bold text-on-brand hover:bg-success-500"
                        >
                          <Play className="h-3.5 w-3.5" />
                          Start Event
                        </button>
                      )}
                      {ev.status === 'active' && (
                        <button
                          type="button"
                          onClick={() => void handleSetEventStatus(ev, 'archived')}
                          className="inline-flex items-center gap-1 rounded-xl border border-warning-500/40 bg-warning-500/15 px-3.5 py-2 text-xs font-bold text-warning-200 hover:bg-warning-500/25"
                        >
                          <Archive className="h-3.5 w-3.5" />
                          End &amp; Archive
                        </button>
                      )}
                    </div>
                  </div>

                  {ticketCta.kind === 'external' && (
                    <div
                      data-testid="event-external-ticketing-strip"
                      className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-info-500/30 bg-info-500/10 px-3 py-2 text-xs"
                    >
                      <span className="flex items-start gap-1.5 text-info-200">
                        <Info className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                        {ticketCta.message}
                      </span>
                      <button
                        type="button"
                        onClick={() => goToTicketGenerator(ev.id)}
                        className="inline-flex items-center gap-1 rounded-lg border border-info-500/40 px-3 py-1.5 font-semibold text-info-200 hover:bg-info-500/15"
                      >
                        {ticketCta.buttonLabel}
                        <ArrowRight className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  )}

                  {ticketCta.kind === 'local' && (
                    <div className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-success-500/30 bg-success-500/10 px-3 py-2 text-xs">
                      <span className="text-success-200">{ticketCta.message}</span>
                      <button
                        type="button"
                        onClick={() => goToTicketGenerator(ev.id)}
                        className="inline-flex items-center gap-1 rounded-lg bg-success-600 px-3 py-1.5 font-bold text-on-brand hover:bg-success-500"
                      >
                        <Ticket className="h-3.5 w-3.5" />
                        {ticketCta.buttonLabel}
                        <ArrowRight className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  )}

                  {editingMeetups && (
                    <div className="mt-3 space-y-2 rounded-lg border border-info-500/30 bg-surface/95 p-3">
                      <p className="text-[11px] font-semibold uppercase tracking-wider text-info-300">
                        Edit meetup locations &mdash; {ev.name}
                      </p>
                      <div className="flex gap-2">
                        <input
                          type="text"
                          value={meetupLocationInput}
                          onChange={(e) => setMeetupLocationInput(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') {
                              e.preventDefault();
                              addMeetupLocation();
                            }
                          }}
                          placeholder="e.g. Gaming Arena"
                          aria-label={`New meetup location for ${ev.name}`}
                          className="min-w-0 flex-1 rounded-lg border border-line-strong bg-recess px-3 py-2 text-xs text-ink"
                        />
                        <button
                          type="button"
                          onClick={addMeetupLocation}
                          className="rounded-lg border border-accent-500/40 px-3 py-2 text-xs font-semibold text-accent-200 hover:bg-accent-500/15"
                        >
                          Add
                        </button>
                      </div>
                      <div className="flex flex-wrap gap-2">
                        {meetupLocationsDraft.map((location) => (
                          <span
                            key={location}
                            className="inline-flex items-center gap-1 rounded-full border border-line-strong bg-recess px-2.5 py-1 text-[11px] text-ink"
                          >
                            {location}
                            <button
                              type="button"
                              disabled={meetupLocationsDraft.length <= 1}
                              onClick={() =>
                                setMeetupLocationsDraft((locations) =>
                                  locations.filter((item) => item !== location)
                                )
                              }
                              className="text-ink-muted hover:text-ink disabled:cursor-not-allowed disabled:opacity-40"
                              aria-label={`Remove ${location}`}
                            >
                              <X className="h-3 w-3" />
                            </button>
                          </span>
                        ))}
                      </div>
                      <div className="flex justify-end gap-2">
                        <button
                          type="button"
                          onClick={() => setEditingMeetupEventId(null)}
                          className="rounded-lg border border-line-strong px-3 py-1.5 text-xs font-semibold text-ink-soft hover:bg-raised"
                        >
                          Cancel
                        </button>
                        <button
                          type="button"
                          onClick={() => void handleSaveMeetupLocations()}
                          disabled={savingMeetupLocations}
                          className="tm-disabled rounded-lg bg-info-600 px-3 py-1.5 text-xs font-bold text-on-brand hover:bg-info-500"
                        >
                          {savingMeetupLocations ? 'Saving...' : 'Save Locations'}
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
};