import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Html5Qrcode } from 'html5-qrcode';
import {
  AlertOctagon,
  AlertTriangle,
  ArrowDown,
  Award,
  BadgeCheck,
  Banknote,
  Camera,
  CameraOff,
  CheckCircle2,
  Clock,
  Delete,
  Flashlight,
  ImageIcon,
  Keyboard,
  LayoutGrid,
  Loader2,
  Lock,
  Minus,
  Plus,
  QrCode,
  RotateCcw,
  Search,
  ShieldAlert,
  ShoppingCart,
  Smartphone,
  UserCheck,
  X,
} from 'lucide-react';
import { useApp } from '../../../context/AppContext';
import {
  calculateDualIdrCheckout,
  countTotalBuyers,
  formatIdr,
  validateAntiFraudAndCooldown,
} from '../ledgerEngine';
import { pointsForSale } from '../demoCheckout';
import { formatPoints, scoringRules } from '../scoring';
import {
  addCatalogItem,
  addCustomAmount,
  addToKeypadDraft,
  appendKeypadDigits,
  backspaceKeypad,
  cartLineKey,
  cartTotalIdr,
  cashPresets,
  changeLineQuantity,
  checkoutConfirmationStep,
  computeChange,
  describeFlagReasons,
  HIGH_VALUE_CONFIRM_IDR,
  requiresHighValueConfirmation,
  toCheckoutItems,
  type CartLine,
  type TenderMethod,
} from '../posCart';
import { EVENT_TIME_ZONE_LABEL, formatEventClock } from '../boothAnalytics';
import { upsertById } from '../../../lib/booths';
import { TransactionItemsList } from './TransactionItemsList';
import { IdrInput } from '../../../components/IdrInput';
import { loadQrisImage } from '../../../lib/qrisImage';
import { generateClientTxId, offlineQueue } from '../offlineQueue';
import { resolveCheckoutAttempt, type PendingCheckout } from '../checkoutIdempotency';
import { voidErrorForDisplay } from '../voidPinGuard';
import { soundFeedback } from '../../../lib/soundFeedback';
import { readPreference, usePosPreference } from '../../../lib/posPreferences';
import { apiClient, isOutOfStockError } from '../../../services/apiClient';
import { claimsApi } from '../claimsApi';
import { posApi } from '../posApi';
import { eventsApi } from '../../events/eventsApi';
import { extractVisitorCode, isOpenEvent, isUserQr } from '../../events/attendance';
import { ticketingApi } from '../../events/ticketingApi';
import { useJoinSync } from '../../events/useJoinSync';
import { provisionalPass } from '../provisionalPass';
import {
  isSoldOut,
  mergeStockItems,
  stockBadgeClass,
  stockCap,
  stockTileLabel,
} from '../itemStock';
import { subscribeLiveEvents } from '../../../lib/liveEventBus';
import { UNCLAIMED_LABEL, WALK_UP_LABEL } from '../walkUp';
import { QrisPaymentPanel } from './QrisPaymentPanel';
import { ClaimReceiptModal, type WalkUpClaimState } from './ClaimReceiptModal';
import { itemTypeTag } from '../../digital/digitalContracts';
import { holderPillLabel, outcomeMessage, type TicketVerification } from '../../events/ticketVerification';
import type {
  CheckoutItemInput,
  ClientDataset,
  Event,
  EventBooth,
  EventParticipant,
  Transaction,
  TransactionItem,
} from '../../../types/types';

interface MerchantPosTerminalProps {
  event: Event;
  /** This event's booth (tenant_events) joined with its global brand. */
  booth: EventBooth;
  dataset: ClientDataset;
  onDatasetChange: (updater: (prev: ClientDataset) => ClientDataset) => void;
}

/** Idempotency fingerprint "participant" for a sale with no visitor. */
const WALK_UP_FINGERPRINT_ID = 'walk-up';

type WorkspaceTab = 'catalog' | 'keypad';

/**
 * Feature flag: the custom-amount Keypad tab (and the Catalog | Keypad
 * switcher) is hidden for now. The keypad logic below stays intact; flip this
 * to true to bring it back.
 */
const SHOW_POS_KEYPAD = false;

type CashSelection =
  | { kind: 'exact' }
  | { kind: 'preset'; amountIdr: number }
  | { kind: 'other'; amountIdr: number };

const KEYPAD_QUICK_ADDS = [10_000, 25_000, 50_000, 100_000] as const;
const KEYPAD_KEYS = ['1', '2', '3', '4', '5', '6', '7', '8', '9', '000', '0'] as const;
/** Below this the locked terminal would get cramped; the page scrolls instead. */
const MIN_TERMINAL_HEIGHT_PX = 420;

function createUuid(): string {
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return globalThis.crypto.randomUUID();
  }
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    const v = c === 'x' ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}

function formatSecondsMmSs(totalSeconds: number): string {
  const safe = Math.max(0, Math.ceil(totalSeconds));
  const mins = Math.floor(safe / 60);
  const secs = safe % 60;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

/**
 * On lg+ screens, returns the height that makes `ref` end at the bottom of the
 * viewport (measured from its position in the document, so scrolling never
 * changes it). Re-measured only on resize, never while the cashier works.
 */
function useViewportFillHeight(ref: React.RefObject<HTMLElement>, minPx: number): number | null {
  const [height, setHeight] = useState<number | null>(null);
  useLayoutEffect(() => {
    if (typeof window === 'undefined' || !window.matchMedia) return;
    const mq = window.matchMedia('(min-width: 1024px)');
    const measure = () => {
      const el = ref.current;
      if (!el || !mq.matches) {
        setHeight(null);
        return;
      }
      const docTop = el.getBoundingClientRect().top + window.scrollY;
      setHeight(Math.max(minPx, Math.floor(window.innerHeight - docTop - 16)));
    };
    measure();
    window.addEventListener('resize', measure);
    mq.addEventListener('change', measure);
    return () => {
      window.removeEventListener('resize', measure);
      mq.removeEventListener('change', measure);
    };
  }, [ref, minPx]);
  return height;
}

export const MerchantPosTerminal: React.FC<MerchantPosTerminalProps> = ({
  event,
  booth,
  dataset,
  onDatasetChange,
}) => {
  const { currentUser, isDemoMode } = useApp();
  const syncAfterSale = useJoinSync();

  // Keranjang (cart) is the only source of the charge amount. The keypad edits
  // a separate draft that joins the cart solely via "+ Add Custom".
  const [cart, setCart] = useState<CartLine[]>([]);
  const [keypadDraftIdr, setKeypadDraftIdr] = useState<number>(0);
  const [workspaceTab, setWorkspaceTab] = useState<WorkspaceTab>('catalog');
  const activeWorkspace: WorkspaceTab = SHOW_POS_KEYPAD ? workspaceTab : 'catalog';
  const cartTotal = useMemo(() => cartTotalIdr(cart), [cart]);
  const cartItemCount = useMemo(() => cart.reduce((sum, l) => sum + l.quantity, 0), [cart]);
  // Idempotency-Key + client_tx_id of the sale being charged. Retries of the
  // same sale reuse them; a completed sale or a different cart starts fresh.
  const pendingCheckoutRef = useRef<PendingCheckout | null>(null);

  // Tender helper (UI only). Cash defaults to "Uang Pas" (exact, follows the
  // total); a round-up preset falls back to it when the total changes.
  // Starts on the Settings default (QRIS unless changed on this device).
  const [tenderMethod, setTenderMethod] = useState<TenderMethod>(() =>
    readPreference('defaultPaymentMethod')
  );
  const [catalogDensity] = usePosPreference('catalogDensity');
  const isCompactCatalog = catalogDensity === 'compact';
  const [cashSelection, setCashSelection] = useState<CashSelection>({ kind: 'exact' });
  useEffect(() => {
    setCashSelection((prev) => (prev.kind === 'preset' ? { kind: 'exact' } : prev));
  }, [cartTotal]);
  const cashTenderedIdr = cashSelection.kind === 'exact' ? cartTotal : cashSelection.amountIdr;
  const cashChange = useMemo(
    () => computeChange(cartTotal, cashTenderedIdr),
    [cartTotal, cashTenderedIdr]
  );
  const isCashShort = tenderMethod === 'cash' && cashChange.shortIdr > 0;

  // Scanned / Selected Buyer State
  const [selectedParticipantId, setSelectedParticipantId] = useState<string | null>(null);
  const [manualQuery, setManualQuery] = useState('');
  const [lookupError, setLookupError] = useState<string | null>(null);
  // Phase 12: live 3rd-party ticket check on every pass scan (never cached).
  const [ticketingEnabled, setTicketingEnabled] = useState(false);
  const [verifyingPass, setVerifyingPass] = useState(false);
  const [passVerification, setPassVerification] = useState<{
    participantId: string;
    verification: TicketVerification;
  } | null>(null);
  useEffect(() => {
    let cancelled = false;
    ticketingApi
      .getEventTicketing(event.id)
      .then((status) => {
        if (!cancelled) setTicketingEnabled(status.enabled);
      })
      .catch(() => {
        // Unknown: the server still enforces verification at checkout.
        if (!cancelled) setTicketingEnabled(false);
      });
    return () => {
      cancelled = true;
    };
  }, [event.id]);

  // Camera Scanner State
  const [scannerActive, setScannerActive] = useState(false);
  const [torchOn, setTorchOn] = useState(false);
  const [torchSupported, setTorchSupported] = useState(false);
  const [cameraError, setCameraError] = useState<string | null>(null);
  const scannerRef = useRef<Html5Qrcode | null>(null);
  const scannerMountId = useMemo(
    () => `qr-reader-${booth.id.slice(0, 8)}`,
    [booth.id]
  );

  // Sensory Feedback State (500ms border flash, mute, hidden bounty modal, status toast)
  const [borderFlash, setBorderFlash] = useState<'emerald' | 'crimson' | null>(null);
  const [checkoutBusy, setCheckoutBusy] = useState(false);
  // Confirmation step before a charge is committed (QRIS always, cash >= Rp 2 jt).
  const [confirmStep, setConfirmStep] = useState<'qris' | 'high_value' | null>(null);
  const [lastReceiptBanner, setLastReceiptBanner] = useState<{
    type: 'success' | 'error' | 'offline';
    title: string;
    detail: string;
  } | null>(null);
  const [hiddenBountyAlert, setHiddenBountyAlert] = useState<{
    buyerName: string;
    bonusIdr: number;
  } | null>(null);

  // Success toasts clear themselves; errors stay until the cashier dismisses them.
  useEffect(() => {
    if (!lastReceiptBanner || lastReceiptBanner.type === 'error') return;
    const id = window.setTimeout(() => setLastReceiptBanner(null), 7000);
    return () => window.clearTimeout(id);
  }, [lastReceiptBanner]);

  // 1-second ticking clock for live 180s cooldown & bounty countdowns
  const [nowMs, setNowMs] = useState<number>(() => Date.now());
  useEffect(() => {
    const id = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, []);

  // Void Modal State
  const [voidTargetTx, setVoidTargetTx] = useState<Transaction | null>(null);
  const [voidPinInput, setVoidPinInput] = useState('');
  const [voidError, setVoidError] = useState<string | null>(null);
  const [voidBusy, setVoidBusy] = useState(false);

  const qrisImageUrl = useMemo(
    () => (confirmStep === 'qris' ? loadQrisImage(booth.tenant_id) : null),
    [confirmStep, booth.tenant_id]
  );
  const brandQrisPayload = useMemo(
    () => dataset.tenants.find((t) => t.id === booth.tenant_id)?.qris_payload ?? null,
    [dataset.tenants, booth.tenant_id]
  );

  // Walk-up Claim Receipt QR (modal) + "Claimed by" toast when it was closed.
  const [walkUpClaim, setWalkUpClaim] = useState<WalkUpClaimState | null>(null);
  const [claimModalOpen, setClaimModalOpen] = useState(false);
  const [claimBusy, setClaimBusy] = useState(false);
  const [claimError, setClaimError] = useState<string | null>(null);
  const [claimToast, setClaimToast] = useState<{ transactionId: string; username: string } | null>(
    null
  );
  const claimModalOpenRef = useRef(false);
  claimModalOpenRef.current = claimModalOpen;
  const walkUpClaimRef = useRef<WalkUpClaimState | null>(null);
  walkUpClaimRef.current = walkUpClaim;

  const terminalRef = useRef<HTMLDivElement>(null);
  const terminalHeight = useViewportFillHeight(terminalRef, MIN_TERMINAL_HEIGHT_PX);

  // Mobile sticky cart bar (<lg): shown while the Cart Receipt is scrolled out of view.
  const cartReceiptRef = useRef<HTMLDivElement>(null);
  const [cartReceiptInView, setCartReceiptInView] = useState(true);
  useEffect(() => {
    const el = cartReceiptRef.current;
    if (!el || typeof IntersectionObserver === 'undefined') return;
    // The margins treat the receipt as "out of view" while it only peeks out
    // from behind the sticky event sub-nav (top) or the fixed mobile bars (bottom).
    const observer = new IntersectionObserver(
      ([entry]) => setCartReceiptInView(entry.isIntersecting),
      { rootMargin: '-64px 0px -128px 0px' }
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  const scrollToCartReceipt = () => {
    cartReceiptRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  };

  // Names of scanned visitors this device had not loaded yet.
  // A User QR at an open event whose owner has no pass yet: this sale creates it.
  const [joiningVisitor, setJoiningVisitor] = useState<EventParticipant | null>(null);
  const [scannedNames, setScannedNames] = useState<ReadonlyMap<string, string>>(new Map());
  const userNameMap = useMemo(
    () => new Map([...scannedNames, ...dataset.users.map((u) => [u.id, u.username] as const)]),
    [dataset.users, scannedNames]
  );

  const eventParticipants = useMemo(
    () => dataset.event_participants.filter((p) => p.event_id === event.id),
    [dataset.event_participants, event.id]
  );

  const activeCatalogItems = useMemo(
    () =>
      dataset.tenant_items
        .filter((i) => i.tenant_id === booth.tenant_id && i.is_active)
        .sort((a, b) => a.sort_order - b.sort_order),
    [dataset.tenant_items, booth.tenant_id]
  );

  const catalogItemById = useMemo(
    () => new Map(activeCatalogItems.map((i) => [i.id, i])),
    [activeCatalogItems]
  );
  // Phase 13: brief inline "Max stock (N)" note after a capped tap / +.
  const [stockCapNote, setStockCapNote] = useState<{ itemId: string; text: string } | null>(null);
  useEffect(() => {
    if (!stockCapNote) return undefined;
    const t = window.setTimeout(() => setStockCapNote(null), 2500);
    return () => window.clearTimeout(t);
  }, [stockCapNote]);

  const cartQuantityByItemId = useMemo(
    () =>
      new Map(
        cart
          .filter((l) => l.tenant_item_id !== null)
          .map((l) => [l.tenant_item_id as string, l.quantity])
      ),
    [cart]
  );

  const boothTransactions = useMemo(
    () =>
      dataset.transactions
        .filter((tx) => tx.event_id === event.id && tx.tenant_event_id === booth.id)
        .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at)),
    [dataset.transactions, event.id, booth.id]
  );
  const boothVoidedCount = useMemo(
    () => boothTransactions.filter((tx) => tx.status === 'voided').length,
    [boothTransactions]
  );

  const selectedParticipant = useMemo(
    () =>
      eventParticipants.find((p) => p.id === selectedParticipantId) ??
      (joiningVisitor?.id === selectedParticipantId ? joiningVisitor : null),
    [eventParticipants, selectedParticipantId, joiningVisitor]
  );
  const joinsWithSale = Boolean(selectedParticipant && selectedParticipant === joiningVisitor);

  const selectedParticipantUsername = selectedParticipant
    ? userNameMap.get(selectedParticipant.user_id) ?? 'Visitor'
    : null;

  // Manual search candidates (QR code or Username)
  const searchCandidates = useMemo(() => {
    const q = manualQuery.trim().toLowerCase();
    if (!q) return [];
    return eventParticipants
      .filter((p) => {
        const uname = (userNameMap.get(p.user_id) ?? '').toLowerCase();
        return p.qr_code.toLowerCase().includes(q) || uname.includes(q);
      })
      .slice(0, 5);
  }, [manualQuery, eventParticipants, userNameMap]);

  // Live cooldown & anti-fraud preview for the selected buyer and current cart
  const selectedBuyerGuardrail = useMemo(() => {
    if (!selectedParticipant) return null;
    const recentBuyerTxs = dataset.transactions.filter(
      (tx) =>
        tx.event_id === event.id && tx.participant_id === selectedParticipant.id
    );
    return validateAntiFraudAndCooldown({
      participantId: selectedParticipant.id,
      tenantEventId: booth.id,
      actualAmountIdr: Math.max(1, cartTotal),
      recentParticipantTransactions: recentBuyerTxs,
      recentTenantTransactions: boothTransactions,
      now: nowMs,
    });
  }, [
    selectedParticipant,
    dataset.transactions,
    event.id,
    booth.id,
    cartTotal,
    boothTransactions,
    nowMs,
  ]);
  const anomalyLabels = useMemo(
    () => describeFlagReasons(selectedBuyerGuardrail?.flagReasons ?? []),
    [selectedBuyerGuardrail]
  );

  const isWalkUp = !selectedParticipant;
  const canCharge =
    cartTotal > 0 &&
    !checkoutBusy &&
    !isCashShort &&
    !selectedBuyerGuardrail?.cooldownBlocked;

  const triggerBorderFlash = useCallback((color: 'emerald' | 'crimson') => {
    setBorderFlash(color);
    window.setTimeout(() => {
      setBorderFlash((current) => (current === color ? null : current));
    }, 500);
  }, []);

  // Keypad draft helpers (never touch the cart)
  const appendDigit = useCallback((digits: string) => {
    void soundFeedback.playTapTick();
    setKeypadDraftIdr((prev) => appendKeypadDigits(prev, digits));
  }, []);

  const backspaceDigit = useCallback(() => {
    void soundFeedback.playTapTick();
    setKeypadDraftIdr((prev) => backspaceKeypad(prev));
  }, []);

  const clearKeypadDraft = useCallback(() => {
    void soundFeedback.playTapTick();
    setKeypadDraftIdr(0);
  }, []);

  const addQuickAmountToDraft = useCallback((deltaIdr: number) => {
    void soundFeedback.playTapTick();
    setKeypadDraftIdr((prev) => addToKeypadDraft(prev, deltaIdr));
  }, []);

  const commitKeypadDraft = useCallback(() => {
    if (keypadDraftIdr <= 0) return;
    void soundFeedback.playTapTick();
    setCart((prev) => addCustomAmount(prev, keypadDraftIdr));
    setKeypadDraftIdr(0);
  }, [keypadDraftIdr]);

  // Cart helpers
  const tapCatalogItem = (item: (typeof activeCatalogItems)[number]) => {
    if (isSoldOut(item)) return;
    const cap = stockCap(item);
    if ((cartQuantityByItemId.get(item.id) ?? 0) >= cap) {
      setStockCapNote({ itemId: item.id, text: `Max stock (${cap})` });
      return;
    }
    void soundFeedback.playTapTick();
    setCart((prev) => addCatalogItem(prev, item));
  };

  const stepCartLine = (key: string, delta: number) => {
    const line = cart.find((l) => cartLineKey(l) === key);
    const item = line?.tenant_item_id ? catalogItemById.get(line.tenant_item_id) : undefined;
    const cap = stockCap(item);
    if (delta > 0 && line && line.quantity + delta > cap) {
      setStockCapNote({ itemId: line.tenant_item_id ?? key, text: `Max stock (${cap})` });
      return;
    }
    void soundFeedback.playTapTick();
    setCart((prev) => changeLineQuantity(prev, key, delta, cap));
  };

  /**
   * Phase 13: a 409 means another device sold the last units. Show what is
   * left right away (from the error), trim the cart to it, then re-read the
   * booth's menu so every tile is current.
   */
  const handleOutOfStock = async (err: unknown): Promise<string | null> => {
    if (!isOutOfStockError(err)) return null;
    const { tenant_item_id: itemId, available_qty: left } = err.stock;
    onDatasetChange((prev) => ({
      ...prev,
      tenant_items: prev.tenant_items.map((i) => (i.id === itemId ? { ...i, stock_qty: left } : i)),
    }));
    setCart((prev) =>
      prev.flatMap((l) =>
        l.tenant_item_id === itemId ? (left > 0 ? [{ ...l, quantity: Math.min(l.quantity, left) }] : []) : [l]
      )
    );
    try {
      const scope = await eventsApi.getEventScope(event.id);
      const fresh = scope.tenant_items.filter((i) => i.tenant_id === booth.tenant_id);
      onDatasetChange((prev) => ({ ...prev, tenant_items: mergeStockItems(prev.tenant_items, fresh) }));
    } catch {
      // The error payload already updated the item that matters.
    }
    return left > 0
      ? `${err.message} The cart now holds ${left}; review it and charge again.`
      : `${err.message} It was removed from the cart.`;
  };

  const removeCartLine = (key: string) => {
    void soundFeedback.playTapTick();
    setCart((prev) => prev.filter((line) => cartLineKey(line) !== key));
  };

  const clearCart = () => {
    void soundFeedback.playTapTick();
    setCart([]);
    setCashSelection({ kind: 'exact' });
  };

  // Handle Buyer Selection via QR Scan or Manual Lookup
  const selectBuyerByCodeOrId = useCallback(
    async (rawQrOrId: string) => {
      setLookupError(null);
      const extracted = extractVisitorCode(rawQrOrId);
      const isOnline = typeof navigator !== 'undefined' ? navigator.onLine : true;
      const hasServer = apiClient.isRemoteConfigured() && !apiClient.isFallbackActive();

      const finishSelection = async (participant: EventParticipant, name: string | undefined) => {
        setSelectedParticipantId(participant.id);
        setManualQuery('');
        // Check immediate cooldown status on scan
        const check = validateAntiFraudAndCooldown({
          participantId: participant.id,
          tenantEventId: booth.id,
          actualAmountIdr: Math.max(1, cartTotal),
          recentParticipantTransactions: dataset.transactions.filter(
            (tx) => tx.event_id === event.id && tx.participant_id === participant.id
          ),
        });
        if (!check.cooldownBlocked) {
          await soundFeedback.playTapTick();
          return;
        }
        await soundFeedback.playCooldownBuzz();
        triggerBorderFlash('crimson');
        setLastReceiptBanner({
          type: 'error',
          title: '3-Minute Cooldown Active',
          detail: `Wait ${formatSecondsMmSs(check.remainingCooldownSeconds)} before re-scanning ${name ?? 'this visitor'}.`,
        });
      };

      if (ticketingEnabled || (hasServer && isOnline) || (!hasServer && extracted && isUserQr(extracted))) {
        // Server-side lookup: resolves the visitor AND verifies the ticket live.
        setVerifyingPass(true);
        try {
          const code = extracted ?? rawQrOrId;
          const res = await ticketingApi.lookupParticipantForPos(event.id, code);
          const participant =
            res.participant ??
            provisionalPass(event.id, code, dataset.users.find((u) => u.user_qr_code === code)?.id);
          if (res.participant) {
            onDatasetChange((prev) => ({
              ...prev,
              event_participants: upsertById(prev.event_participants, participant),
            }));
          } else {
            setJoiningVisitor(participant);
          }
          setScannedNames((prev) => new Map(prev).set(participant.user_id, res.username));
          const verification = res.ticket_verification;
          if (verification && !verification.allowed) {
            await soundFeedback.playErrorTone();
            triggerBorderFlash('crimson');
            setPassVerification(null);
            setManualQuery('');
            setLookupError(
              `${verification.message ?? outcomeMessage(verification.status)} Continue as a Walk-Up sale instead.`
            );
            return;
          }
          setPassVerification(
            verification ? { participantId: participant.id, verification } : null
          );
          await finishSelection(participant, res.username);
        } catch (err) {
          await soundFeedback.playErrorTone();
          triggerBorderFlash('crimson');
          setLookupError(err instanceof Error ? err.message : 'Could not verify this Visitor Pass.');
        } finally {
          setVerifyingPass(false);
        }
        return;
      }

      const matchByCode = eventParticipants.find(
        (p) =>
          p.id === rawQrOrId ||
          (extracted !== null && p.qr_code.toUpperCase() === extracted)
      );

      if (!matchByCode && extracted && hasServer) {
        // Offline: this device does not hold visitors' pass codes. Keep the
        // scanned one; the server checks it when the queued sale syncs.
        const scanned = provisionalPass(event.id, extracted);
        onDatasetChange((prev) => ({
          ...prev,
          event_participants: upsertById(prev.event_participants, scanned),
        }));
        setScannedNames((prev) => new Map(prev).set(scanned.user_id, extracted));
        await finishSelection(scanned, extracted);
        return;
      }

      if (!matchByCode) {
        await soundFeedback.playErrorTone();
        triggerBorderFlash('crimson');
        setLookupError(
          `QR code "${rawQrOrId}" is not enrolled in ${event.name}.`
        );
        return;
      }

      await finishSelection(matchByCode, userNameMap.get(matchByCode.user_id));
    },
    [
      ticketingEnabled,
      onDatasetChange,
      eventParticipants,
      event.name,
      event.id,
      dataset.transactions,
      dataset.users,
      booth.id,
      cartTotal,
      triggerBorderFlash,
      userNameMap,
    ]
  );

  // Built-in Camera QR Scanner Lifecycle (html5-qrcode)
  const stopCameraScanner = useCallback(async () => {
    const instance = scannerRef.current;
    scannerRef.current = null;
    setTorchOn(false);
    setTorchSupported(false);
    setScannerActive(false);

    if (instance) {
      try {
        if (instance.isScanning) {
          await instance.stop();
        }
        instance.clear();
      } catch {
        // Ignore scanner teardown race errors
      }
    }
  }, []);

  const startCameraScanner = useCallback(async () => {
    setCameraError(null);
    await soundFeedback.unlockAudioContext();
    setScannerActive(true);

    // Wait 1 frame for mount container div
    await new Promise((resolve) => window.setTimeout(resolve, 40));

    try {
      const scanner = new Html5Qrcode(scannerMountId);
      scannerRef.current = scanner;

      const onDecoded = (decodedText: string) => {
        const extracted = extractVisitorCode(decodedText);
        if (extracted) {
          void selectBuyerByCodeOrId(extracted);
          void stopCameraScanner();
        }
      };

      const scanConfig = { fps: 10, qrbox: { width: 220, height: 220 } };

      try {
        await scanner.start({ facingMode: 'environment' }, scanConfig, onDecoded, () => {});
      } catch {
        // Laptop/desktop webcam fallback if environment constraint unavailable
        const cameras = await Html5Qrcode.getCameras();
        if (!cameras || cameras.length === 0) {
          throw new Error('No camera device detected on this browser.');
        }
        await scanner.start(cameras[0].id, scanConfig, onDecoded, () => {});
      }

      try {
        const capabilities = scanner.getRunningTrackCapabilities() as MediaTrackCapabilities & {
          torch?: boolean;
        };
        setTorchSupported(Boolean(capabilities?.torch));
      } catch {
        setTorchSupported(false);
      }
    } catch (err) {
      setScannerActive(false);
      scannerRef.current = null;
      setCameraError(
        err instanceof Error
          ? err.message
          : 'Unable to access camera. Check permissions or use manual QR lookup.'
      );
    }
  }, [scannerMountId, selectBuyerByCodeOrId, stopCameraScanner]);

  const handleToggleTorch = async () => {
    const instance = scannerRef.current;
    if (!instance || !torchSupported) return;
    const next = !torchOn;
    try {
      await instance.applyVideoConstraints({
        advanced: [{ torch: next }],
      } as unknown as MediaTrackConstraints);
      setTorchOn(next);
    } catch {
      setTorchSupported(false);
    }
  };

  useEffect(() => {
    return () => {
      void stopCameraScanner();
    };
  }, [stopCameraScanner]);

  /**
   * Walk-up sale: no visitor selected. The server prices it and issues a
   * single-use Claim Receipt token (3 min); the stamp and Dual-IDR credit wait
   * for a visitor to claim it. Online only: an offline sale can't get a token.
   */
  const handleWalkUpCheckout = useCallback(async () => {
    if (cartTotal <= 0 || checkoutBusy) return;
    const checkoutItems = toCheckoutItems(cart);
    const chargeIdr = cartTotalIdr(checkoutItems);
    const tenderNote =
      tenderMethod === 'cash'
        ? cashSelection.kind === 'exact'
          ? ' • Cash (uang pas)'
          : ` • Cash ${formatIdr(cashTenderedIdr)}, kembalian ${formatIdr(cashChange.changeIdr)}`
        : ' • QRIS';

    const isOnline = typeof navigator !== 'undefined' ? navigator.onLine : true;
    if (!isOnline) {
      await soundFeedback.playErrorTone();
      triggerBorderFlash('crimson');
      setLastReceiptBanner({
        type: 'error',
        title: 'Walk-up sales need a connection',
        detail:
          'A Claim QR can only be issued online. Select the visitor to queue this sale offline, or retry when Wi-Fi returns.',
      });
      return;
    }

    setCheckoutBusy(true);
    setLookupError(null);
    await soundFeedback.unlockAudioContext();
    try {
      const attempt = resolveCheckoutAttempt(
        pendingCheckoutRef.current,
        {
          eventId: event.id,
          tenantEventId: booth.id,
          participantId: WALK_UP_FINGERPRINT_ID,
          items: checkoutItems,
        },
        generateClientTxId
      );
      pendingCheckoutRef.current = attempt;

      const res = await posApi.processPosCheckout(
        {
          client_tx_id: attempt.clientTxId,
          event_id: event.id,
          tenant_event_id: booth.id,
          buyer_qr_code: null,
          actual_amount_idr: chargeIdr,
          items: checkoutItems,
        },
        { idempotencyKey: attempt.idempotencyKey }
      );

      onDatasetChange((prev) => {
        const isReplay = prev.transactions.some((tx) => tx.id === res.transaction.id);
        return {
          ...prev,
          transactions: [
            res.transaction,
            ...prev.transactions.filter((tx) => tx.id !== res.transaction.id),
          ],
          tenant_events: upsertById(prev.tenant_events, res.tenant_event),
          tenant_items: mergeStockItems(prev.tenant_items, res.stock_items),
          users: isReplay
            ? prev.users
            : prev.users.map((u) =>
                u.id === booth.owner_user_id
                  ? {
                      ...u,
                      lifetime_sales_idr: u.lifetime_sales_idr + res.transaction.actual_amount_idr,
                    }
                  : u
              ),
        };
      });

      await soundFeedback.playSuccessChime();
      triggerBorderFlash('emerald');
      if (res.claim_token && res.claim_expires_at) {
        setWalkUpClaim({
          transactionId: res.transaction.id,
          token: res.claim_token,
          expiresAt: res.claim_expires_at,
          amountIdr: res.transaction.actual_amount_idr,
          claimedBy: null,
        });
        setClaimError(null);
        setClaimToast(null);
        setClaimModalOpen(true);
      }
      setLastReceiptBanner({
        type: 'success',
        title: `Walk-Up Sale: ${formatIdr(res.transaction.actual_amount_idr)}`,
        detail: `${res.claim_token ? 'Claim QR ready for the buyer' : 'Already claimed'}${tenderNote}`,
      });
      pendingCheckoutRef.current = null;
      setCart([]);
      setKeypadDraftIdr(0);
      setTenderMethod(readPreference('defaultPaymentMethod'));
      setCashSelection({ kind: 'exact' });
    } catch (err) {
      await soundFeedback.playErrorTone();
      triggerBorderFlash('crimson');
      const stockDetail = await handleOutOfStock(err);
      if (stockDetail) pendingCheckoutRef.current = null; // the cart changed: new attempt
      setLastReceiptBanner({
        type: 'error',
        title: stockDetail ? 'Sold Out' : 'Checkout Rejected',
        detail: stockDetail ?? (err instanceof Error ? err.message : 'Unable to process transaction.'),
      });
    } finally {
      setCheckoutBusy(false);
    }
  }, [
    cart,
    cartTotal,
    checkoutBusy,
    tenderMethod,
    cashSelection.kind,
    cashChange,
    cashTenderedIdr,
    event.id,
    booth.id,
    booth.owner_user_id,
    triggerBorderFlash,
    onDatasetChange,
  ]);

  /**
   * Undo a claim (wrong person scanned) or re-issue an expired QR: the order
   * becomes an unclaimed walk-up again with a fresh 3-minute token.
   */
  const handleRevokeClaim = useCallback(
    async (transactionId: string) => {
      setClaimBusy(true);
      setClaimError(null);
      try {
        const res = await claimsApi.revokeOrderClaim(transactionId, currentUser?.id);
        const revokedParticipant = res.participant;
        onDatasetChange((prev) => ({
          ...prev,
          transactions: prev.transactions.map((tx) =>
            tx.id === res.transaction.id ? res.transaction : tx
          ),
          event_participants: revokedParticipant
            ? prev.event_participants.map((p) =>
                p.id === revokedParticipant.id ? revokedParticipant : p
              )
            : prev.event_participants,
          tenant_events: upsertById(prev.tenant_events, res.tenant_event),
          stamps: res.reversed_stamp_id
            ? prev.stamps.filter((s) => s.id !== res.reversed_stamp_id)
            : prev.stamps,
        }));
        setWalkUpClaim({
          transactionId: res.transaction.id,
          token: res.claim_token,
          expiresAt: res.claim_expires_at,
          amountIdr: res.transaction.actual_amount_idr,
          claimedBy: null,
        });
        setClaimToast(null);
        setClaimModalOpen(true);
      } catch (err) {
        const message = err instanceof Error ? err.message : 'Could not revoke the claim.';
        if (claimModalOpenRef.current) {
          setClaimError(message);
        } else {
          setLastReceiptBanner({ type: 'error', title: 'Revoke Failed', detail: message });
        }
      } finally {
        setClaimBusy(false);
      }
    },
    [currentUser?.id, onDatasetChange]
  );

  // Live "Claimed by @username" for this booth's walk-up receipts.
  useEffect(
    () =>
      subscribeLiveEvents((notice) => {
        if (notice.type !== 'order.claimed') return;
        const boothId = notice.booth_id ?? notice.tenant_event_id;
        if (boothId !== booth.id) return;
        const orderId = notice.order_id ?? notice.transaction_id;
        if (!orderId) return;
        const username = notice.visitor_username || 'a visitor';
        const current = walkUpClaimRef.current;
        if (current && current.transactionId === orderId) {
          setWalkUpClaim({ ...current, claimedBy: username });
          if (claimModalOpenRef.current) return;
        }
        setClaimToast({ transactionId: orderId, username });
        void soundFeedback.playTapTick();
      }),
    [booth.id]
  );

  // Complete Dual-IDR Checkout (Online RPC / Demo Engine + IndexedDB Offline Queue)
  const handleCompleteCheckout = useCallback(async () => {
    setConfirmStep(null);
    if (cartTotal <= 0 || checkoutBusy) return;
    if (!selectedParticipant) {
      await handleWalkUpCheckout();
      return;
    }

    // The receipt is exactly the cart: line subtotals always equal the charge.
    const checkoutItems = toCheckoutItems(cart);
    const chargeIdr = cartTotalIdr(checkoutItems);
    const tenderNote =
      tenderMethod === 'cash'
        ? cashSelection.kind === 'exact'
          ? ' • Cash (uang pas)'
          : ` • Cash ${formatIdr(cashTenderedIdr)}, kembalian ${formatIdr(cashChange.changeIdr)}`
        : ' • QRIS';

    setCheckoutBusy(true);
    setLookupError(null);
    await soundFeedback.unlockAudioContext();

    try {
      const recentBuyerTxs = dataset.transactions.filter(
        (tx) =>
          tx.event_id === event.id && tx.participant_id === selectedParticipant.id
      );
      const existingStamp = dataset.stamps.some(
        (s) =>
          s.event_id === event.id &&
          s.participant_id === selectedParticipant.id &&
          s.tenant_event_id === booth.id &&
          s.stamp_type === 'booth'
      );

      const calc = calculateDualIdrCheckout({
        actualAmountIdr: chargeIdr,
        event,
        participant: selectedParticipant,
        booth,
        recentParticipantTransactions: recentBuyerTxs,
        recentTenantTransactions: boothTransactions,
        existingBoothStamp: existingStamp,
        now: Date.now(),
      });

      if (!calc.allowed) {
        await soundFeedback.playCooldownBuzz();
        triggerBorderFlash('crimson');
        setLastReceiptBanner({
          type: 'error',
          title: 'Cooldown Block (180s Rule)',
          detail: calc.blockReason ?? 'Same-booth duplicate scan blocked.',
        });
        return;
      }

      const attempt = resolveCheckoutAttempt(
        pendingCheckoutRef.current,
        {
          eventId: event.id,
          tenantEventId: booth.id,
          participantId: selectedParticipant.id,
          items: checkoutItems,
        },
        generateClientTxId
      );
      pendingCheckoutRef.current = attempt;
      const clientTxId = attempt.clientTxId;
      const buyerName = userNameMap.get(selectedParticipant.user_id) ?? 'Visitor';
      // Visitors picked by name have no pass code here; the server takes their pass id.
      const buyerCode = selectedParticipant.qr_code || selectedParticipant.id;
      const isOnline = typeof navigator !== 'undefined' ? navigator.onLine : true;

      // Offline Queue Path: venue Wi-Fi dropped -> store in IndexedDB immediately
      if (!isOnline) {
        await offlineQueue.enqueueTransaction({
          clientTxId,
          eventId: event.id,
          tenantEventId: booth.id,
          participantId: selectedParticipant.id,
          buyerQrCode: buyerCode,
          buyerUsernameHint: buyerName,
          actualAmountIdr: calc.actualAmountIdr,
          leaderboardAmountIdr: calc.leaderboardAmountIdr,
          multiplierApplied: calc.multiplierApplied,
          hitHiddenBounty: calc.hiddenBounty.triggered,
          hiddenBountyBonusIdr: calc.hiddenBounty.bonusIdr,
          isFlagged: calc.cooldown.isFlagged,
          flagReason: calc.cooldown.flagDescription,
          items: checkoutItems,
        });

        await applyLocalTransactionState(calc, clientTxId, checkoutItems);
        await soundFeedback.playSuccessChime();
        triggerBorderFlash('emerald');
        setLastReceiptBanner({
          type: 'offline',
          title: `Queued Offline (${formatIdr(calc.actualAmountIdr)})`,
          detail: `Saved to IndexedDB for ${buyerName}${tenderNote}. Will auto-sync when connection returns.`,
        });
        resetCheckoutInputs();
        return;
      }

      const checkoutRes = await posApi.processPosCheckout(
        {
          client_tx_id: clientTxId,
          event_id: event.id,
          tenant_event_id: booth.id,
          buyer_qr_code: buyerCode,
          actual_amount_idr: chargeIdr,
          items: checkoutItems,
        },
        { idempotencyKey: attempt.idempotencyKey }
      );

      const mergeSale = (prev: ClientDataset): ClientDataset => ({
        ...prev,
        transactions: [
          checkoutRes.transaction,
          ...prev.transactions.filter((tx) => tx.id !== checkoutRes.transaction.id),
        ],
        event_participants: checkoutRes.participant
          ? upsertById(
              // The real pass replaces a provisional one.
              prev.event_participants.filter((p) => p.id !== selectedParticipant.id),
              checkoutRes.participant
            )
          : prev.event_participants,
        tenant_events: upsertById(prev.tenant_events, checkoutRes.tenant_event),
        tenant_items: mergeStockItems(prev.tenant_items, checkoutRes.stock_items),
        stamps: checkoutRes.unlocked_stamp
          ? [...prev.stamps, checkoutRes.unlocked_stamp]
          : prev.stamps,
        users: prev.users.map((u) => {
          if (u.id === selectedParticipant.user_id) {
            return {
              ...u,
              lifetime_actual_spent_idr:
                u.lifetime_actual_spent_idr + checkoutRes.transaction.actual_amount_idr,
            };
          }
          if (u.id === booth.owner_user_id) {
            return {
              ...u,
              lifetime_sales_idr:
                u.lifetime_sales_idr + checkoutRes.transaction.actual_amount_idr,
            };
          }
          return u;
        }),
      });
      syncAfterSale(event.id, joinsWithSale, () => onDatasetChange(mergeSale));

      if (checkoutRes.hidden_bounty_triggered) {
        await soundFeedback.playBountyFanfare();
        setHiddenBountyAlert({
          buyerName,
          bonusIdr: checkoutRes.hidden_bounty_bonus_idr,
        });
      } else {
        await soundFeedback.playSuccessChime();
      }

      triggerBorderFlash('emerald');
      setLastReceiptBanner({
        type: 'success',
        title: `Sale Completed: ${formatIdr(checkoutRes.transaction.actual_amount_idr)}`,
        detail: `${buyerName} (+${formatPoints(checkoutRes.points_awarded ?? 0)}${
          checkoutRes.transaction.multiplier_applied > 1
            ? ` @ ${checkoutRes.transaction.multiplier_applied}x`
            : ''
        })${joinsWithSale ? ' • Joined the event' : ''}${checkoutRes.unlocked_stamp ? ' • Booth Stamp Unlocked!' : ''}${
          checkoutRes.unlocked_albums?.length ? ' • Photo Pack Unlocked!' : ''
        }${tenderNote}`,
      });
      resetCheckoutInputs();
    } catch (err) {
      await soundFeedback.playErrorTone();
      triggerBorderFlash('crimson');
      const stockDetail = await handleOutOfStock(err);
      if (stockDetail) pendingCheckoutRef.current = null; // the cart changed: new attempt
      setLastReceiptBanner({
        type: 'error',
        title: stockDetail ? 'Sold Out' : 'Checkout Rejected',
        detail: stockDetail ?? (err instanceof Error ? err.message : 'Unable to process transaction.'),
      });
    } finally {
      setCheckoutBusy(false);
    }

    function resetCheckoutInputs() {
      pendingCheckoutRef.current = null;
      setCart([]);
      setKeypadDraftIdr(0);
      setSelectedParticipantId(null);
      setJoiningVisitor(null);
      // Next sale starts clean: default tender, no cash amount picked.
      setTenderMethod(readPreference('defaultPaymentMethod'));
      setCashSelection({ kind: 'exact' });
    }

    async function applyLocalTransactionState(
      calc: ReturnType<typeof calculateDualIdrCheckout>,
      clientTxId: string,
      lines: CheckoutItemInput[]
    ) {
      const txTimestamp = new Date().toISOString();
      const localTxId = createUuid();
      // Provisional receipt; the server re-creates these snapshots on sync.
      const localItems: TransactionItem[] = lines.map((line) => ({
        id: createUuid(),
        transaction_id: localTxId,
        tenant_item_id: line.tenant_item_id,
        item_name_snapshot: line.item_name,
        unit_price_idr: line.unit_price_idr,
        quantity: line.quantity,
        subtotal_idr: line.unit_price_idr * line.quantity,
        created_at: txTimestamp,
      }));
      const newTx: Transaction = {
        id: localTxId,
        client_tx_id: clientTxId,
        event_id: event.id,
        participant_id: selectedParticipant!.id,
        tenant_event_id: booth.id,
        actual_amount_idr: calc.actualAmountIdr,
        leaderboard_amount_idr: calc.leaderboardAmountIdr,
        multiplier_applied: calc.multiplierApplied,
        hit_hidden_bounty: calc.hiddenBounty.triggered,
        hidden_bounty_bonus_idr: calc.hiddenBounty.bonusIdr,
        status: 'completed',
        is_flagged: calc.cooldown.isFlagged,
        flag_reason: calc.cooldown.flagDescription,
        items: localItems,
        voided_at: null,
        voided_by_user_id: null,
        created_at: txTimestamp,
      };

      onDatasetChange((prev) => ({
        ...prev,
        transactions: [newTx, ...prev.transactions],
        event_participants: (joinsWithSale
          ? [...prev.event_participants, selectedParticipant!]
          : prev.event_participants
        ).map((p) =>
          p.id === selectedParticipant!.id
            ? {
                ...p,
                actual_spent_idr: calc.newParticipantActualSpentIdr,
                leaderboard_idr: calc.newParticipantLeaderboardIdr,
                // Provisional like the receipt: the server re-scores on sync.
                leaderboard_points:
                  typeof p.leaderboard_points === 'number'
                    ? p.leaderboard_points + pointsForSale(event, [newTx, ...prev.transactions], newTx)
                    : p.leaderboard_points,
                streak_expires_at: calc.newStreakExpiresAt,
                updated_at: txTimestamp,
              }
            : p
        ),
        tenant_events: prev.tenant_events.map((te) =>
          te.id === booth.id
            ? {
                ...te,
                event_sales_idr: te.event_sales_idr + calc.actualAmountIdr,
                unique_stamps_count:
                  te.unique_stamps_count + (calc.shouldUnlockBoothStamp ? 1 : 0),
                total_buyers: countTotalBuyers([newTx, ...prev.transactions], te.id),
                updated_at: txTimestamp,
              }
            : te
        ),
        stamps: calc.shouldUnlockBoothStamp
          ? [
              ...prev.stamps,
              {
                id: createUuid(),
                event_id: event.id,
                participant_id: selectedParticipant!.id,
                tenant_event_id: booth.id,
                stamp_type: 'booth',
                unlocked_at: txTimestamp,
              },
            ]
          : prev.stamps,
        users: prev.users.map((u) => {
          if (u.id === selectedParticipant!.user_id) {
            return {
              ...u,
              lifetime_actual_spent_idr:
                u.lifetime_actual_spent_idr + calc.actualAmountIdr,
            };
          }
          if (u.id === booth.owner_user_id) {
            return {
              ...u,
              lifetime_sales_idr: u.lifetime_sales_idr + calc.actualAmountIdr,
            };
          }
          return u;
        }),
      }));
    }
  }, [
    selectedParticipant,
    handleWalkUpCheckout,
    cart,
    cartTotal,
    checkoutBusy,
    tenderMethod,
    cashChange,
    cashTenderedIdr,
    dataset.transactions,
    dataset.stamps,
    event,
    booth,
    boothTransactions,
    triggerBorderFlash,
    userNameMap,
    onDatasetChange,
  ]);

  /**
   * Charge button / Enter. QRIS waits in "Awaiting QRIS Payment" until the
   * cashier confirms it landed; cash is 1-click unless it is a high-value sale.
   */
  const requestCheckout = useCallback(() => {
    if (!canCharge) return;
    const step = checkoutConfirmationStep(tenderMethod, cartTotal);
    if (step) {
      setConfirmStep(step);
      return;
    }
    void handleCompleteCheckout();
  }, [canCharge, tenderMethod, cartTotal, handleCompleteCheckout]);

  // Physical keyboard: digits / Backspace / Esc edit the keypad draft only.
  // Enter adds a pending draft to the cart, otherwise it starts the charge.
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT')
      ) {
        return;
      }
      if (confirmStep) {
        if (e.key === 'Escape') {
          e.preventDefault();
          setConfirmStep(null);
        }
        return;
      }
      if (voidTargetTx || hiddenBountyAlert || claimModalOpen) return;

      if (SHOW_POS_KEYPAD && /^[0-9]$/.test(e.key)) {
        e.preventDefault();
        setWorkspaceTab('keypad');
        appendDigit(e.key);
      } else if (SHOW_POS_KEYPAD && e.key === 'Backspace') {
        e.preventDefault();
        backspaceDigit();
      } else if (SHOW_POS_KEYPAD && e.key === 'Escape') {
        e.preventDefault();
        clearKeypadDraft();
      } else if (e.key === 'Enter') {
        if (keypadDraftIdr > 0) {
          e.preventDefault();
          commitKeypadDraft();
        } else if (canCharge) {
          e.preventDefault();
          requestCheckout();
        }
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [
    appendDigit,
    backspaceDigit,
    clearKeypadDraft,
    commitKeypadDraft,
    requestCheckout,
    keypadDraftIdr,
    canCharge,
    voidTargetTx,
    hiddenBountyAlert,
    claimModalOpen,
    confirmStep,
  ]);

  // Organizer-PIN-Protected Transaction Void
  const handleConfirmVoid = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!voidTargetTx) return;
    setVoidError(null);
    setVoidBusy(true);

    try {
      const reverseRes = await posApi.reversePosTransaction(
        {
          transaction_id: voidTargetTx.id,
          admin_void_pin: voidPinInput.trim(),
        },
        currentUser?.id
      );

      onDatasetChange((prev) => ({
        ...prev,
        transactions: prev.transactions.map((tx) =>
          tx.id === reverseRes.transaction.id ? reverseRes.transaction : tx
        ),
        event_participants: prev.event_participants.map((p) =>
          reverseRes.participant && p.id === reverseRes.participant.id ? reverseRes.participant : p
        ),
        tenant_events: upsertById(prev.tenant_events, reverseRes.tenant_event),
        tenant_items: mergeStockItems(prev.tenant_items, reverseRes.stock_items),
        stamps: reverseRes.reversed_stamp_id
          ? prev.stamps.filter((s) => s.id !== reverseRes.reversed_stamp_id)
          : prev.stamps,
      }));

      await soundFeedback.playTapTick();
      setVoidTargetTx(null);
      setVoidPinInput('');
      setLastReceiptBanner({
        type: 'success',
        title: `Voided ${formatIdr(reverseRes.deduct_actual_idr)}`,
        detail: `Deducted Dual-IDR totals${
          reverseRes.reversed_stamp_id ? ' & reversed booth stamp.' : '.'
        }`,
      });
    } catch (err) {
      await soundFeedback.playErrorTone();
      const raw = err instanceof Error ? err.message : 'Void failed.';
      setVoidError(voidErrorForDisplay(raw));
    } finally {
      setVoidBusy(false);
    }
  };

  return (
    <>
      {/* 500ms Full-Screen Border Flash Overlay */}
      {borderFlash && (
        <div
          aria-hidden="true"
          className={`pointer-events-none fixed inset-0 z-50 border-[10px] transition-opacity duration-300 ${
            borderFlash === 'emerald' ? 'border-money' : 'border-danger'
          }`}
        />
      )}

      {/* Feedback toast: fixed, so it never pushes the terminal around */}
      {lastReceiptBanner && (
        <div
          role={lastReceiptBanner.type === 'error' ? 'alert' : 'status'}
          className={`fixed right-4 top-20 z-40 flex w-[min(24rem,calc(100vw-2rem))] items-start justify-between gap-3 rounded-xl border px-4 py-3 text-xs shadow-2xl backdrop-blur ${
            lastReceiptBanner.type === 'success'
              ? 'border-money/40 bg-overlay/95 text-ink'
              : lastReceiptBanner.type === 'offline'
                ? 'border-line-strong bg-overlay/95 text-ink'
                : 'border-danger/50 bg-overlay/95 text-ink'
          }`}
        >
          <div className="min-w-0">
            <p
              className={`text-sm font-semibold tabular-nums ${
                lastReceiptBanner.type === 'success'
                  ? 'text-money'
                  : lastReceiptBanner.type === 'error'
                    ? 'text-danger'
                    : 'text-ink'
              }`}
            >
              {lastReceiptBanner.title}
            </p>
            <p className="text-ink-muted">{lastReceiptBanner.detail}</p>
          </div>
          <button
            type="button"
            onClick={() => setLastReceiptBanner(null)}
            className="rounded p-1 text-ink-muted hover:bg-raised hover:text-ink"
            aria-label="Dismiss notification"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
      )}

      {/* "Claimed by" toast (Claim QR modal was closed) with a Revoke action */}
      {claimToast && (
        <div
          role="status"
          className={`fixed right-4 z-40 flex w-[min(24rem,calc(100vw-2rem))] items-start justify-between gap-3 rounded-xl border border-money/40 bg-overlay/95 px-4 py-3 text-xs text-ink shadow-2xl backdrop-blur ${
            lastReceiptBanner ? 'top-44' : 'top-20'
          }`}
        >
          <div className="min-w-0">
            <p className="inline-flex items-center gap-1.5 text-sm font-semibold text-money">
              <UserCheck className="h-4 w-4" aria-hidden="true" />
              Claimed by @{claimToast.username}
            </p>
            <p className="text-ink-muted">Walk-up receipt bound to their pass.</p>
            <button
              type="button"
              disabled={claimBusy}
              onClick={() => void handleRevokeClaim(claimToast.transactionId)}
              className="mt-1.5 inline-flex items-center gap-1 rounded-md border border-line-strong px-2 py-1 text-[11px] font-semibold text-ink hover:bg-raised"
            >
              <RotateCcw className="h-3 w-3" aria-hidden="true" />
              {claimBusy ? 'Revoking…' : 'Revoke'}
            </button>
          </div>
          <button
            type="button"
            onClick={() => setClaimToast(null)}
            className="rounded p-1 text-ink-muted hover:bg-raised hover:text-ink"
            aria-label="Dismiss claim notification"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
      )}

      {/* Terminal: fills the viewport on lg+, columns scroll internally */}
      <div
        ref={terminalRef}
        style={terminalHeight ? { height: terminalHeight } : undefined}
        className="grid gap-4 lg:grid-cols-12 lg:gap-3"
      >
        {/* LEFT: Catalog | Keypad workspace */}
        <section className="flex min-h-0 flex-col rounded-2xl border border-line bg-surface p-3 lg:col-span-7">
          {SHOW_POS_KEYPAD && (
          <div
            role="tablist"
            aria-label="POS input mode"
            className="tm-seg grid shrink-0 grid-cols-2"
          >
            <button
              type="button"
              role="tab"
              aria-selected={workspaceTab === 'catalog'}
              onClick={() => setWorkspaceTab('catalog')}
              className={`tm-seg-btn min-h-[36px] ${workspaceTab === 'catalog' ? 'tm-seg-btn-active' : ''}`}
            >
              <LayoutGrid className="h-3.5 w-3.5" />
              Catalog <span className="tabular-nums text-ink-dim">({activeCatalogItems.length})</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={workspaceTab === 'keypad'}
              onClick={() => setWorkspaceTab('keypad')}
              className={`tm-seg-btn min-h-[36px] ${workspaceTab === 'keypad' ? 'tm-seg-btn-active' : ''}`}
            >
              <Keyboard className="h-3.5 w-3.5" />
              Keypad
              {keypadDraftIdr > 0 && (
                <span className="rounded bg-recess px-1.5 font-mono text-[10px] tabular-nums text-ink-muted">
                  {formatIdr(keypadDraftIdr)}
                </span>
              )}
            </button>
          </div>
          )}

          {activeWorkspace === 'catalog' ? (
            <div className={`${SHOW_POS_KEYPAD ? 'mt-2' : ''} min-h-0 flex-1 overflow-y-auto pr-1`}>
              {activeCatalogItems.length === 0 ? (
                <div className="flex h-full min-h-[160px] flex-col items-center justify-center rounded-xl border border-dashed border-line p-6 text-center text-xs text-ink-muted">
                  <p>No active menu items yet.</p>
                  {SHOW_POS_KEYPAD ? (
                    <p className="mt-1">
                      Add items in <strong>Booth Setup</strong>, or switch to{' '}
                      <button
                        type="button"
                        onClick={() => setWorkspaceTab('keypad')}
                        className="font-semibold text-brand-highlight hover:underline"
                      >
                        Keypad
                      </button>{' '}
                      for a custom amount.
                    </p>
                  ) : (
                    <p className="mt-1">
                      Add items in <strong>Booth Setup</strong> to start taking orders.
                    </p>
                  )}
                </div>
              ) : (
                <div
                  className={
                    isCompactCatalog
                      ? 'grid grid-cols-2 gap-2.5 sm:grid-cols-4 sm:gap-1.5 xl:grid-cols-5'
                      : 'grid grid-cols-2 gap-2.5 sm:gap-3 xl:grid-cols-3'
                  }
                >
                  {activeCatalogItems.map((item) => {
                    const inCart = cartQuantityByItemId.get(item.id) ?? 0;
                    const soldOut = isSoldOut(item);
                    const stockPill = stockTileLabel(item.stock_qty);
                    const capNote = stockCapNote?.itemId === item.id ? stockCapNote.text : null;
                    // Every tile has the same thumbnail slot (photo or a quiet
                    // placeholder, as in Booth Setup) so names and prices line up.
                    // Phones (< sm) stack the tile vertically with a small thumb so
                    // the name gets the full tile width on 360-412px screens.
                    const thumbSize = isCompactCatalog
                      ? 'h-9 w-9 sm:h-10 sm:w-10'
                      : 'h-9 w-9 sm:h-12 sm:w-12';
                    const pillEl = stockPill ? (
                      <span
                        className={`whitespace-nowrap rounded-md border px-1.5 py-px text-[10px] font-semibold leading-tight tabular-nums ${stockBadgeClass(item.stock_qty)}`}
                      >
                        {stockPill}
                      </span>
                    ) : null;
                    const typeTag = itemTypeTag(item.item_type);
                    const inCartEl =
                      inCart > 0 ? (
                        <span className="whitespace-nowrap rounded-md bg-brand px-1.5 py-0.5 text-[11px] font-semibold leading-none tabular-nums text-on-brand">
                          ×{inCart}
                        </span>
                      ) : null;
                    return (
                      <button
                        key={item.id}
                        type="button"
                        onClick={() => tapCatalogItem(item)}
                        disabled={soldOut}
                        aria-disabled={soldOut}
                        aria-label={`${item.item_name}, ${formatIdr(item.price_idr)}${
                          soldOut ? ', sold out' : stockPill ? `, ${stockPill}` : ''
                        }${inCart > 0 ? `, ${inCart} in cart` : ''}`}
                        className={`relative flex flex-col items-stretch gap-1.5 rounded-xl border p-2.5 text-left transition sm:flex-row sm:items-center ${
                          isCompactCatalog ? 'sm:min-h-[60px] sm:gap-2 sm:p-2' : 'sm:min-h-[76px] sm:gap-3 sm:p-3'
                        } ${
                          soldOut
                            ? 'cursor-not-allowed border-dashed border-line bg-recess/60'
                            : inCart > 0
                              ? 'border-brand/50 bg-raised active:scale-[0.97]'
                              : 'border-line bg-raised/60 hover:border-line-strong hover:bg-raised active:scale-[0.97]'
                        }`}
                      >
                        {/* Phone top row: thumb left, stock pill + cart count right.
                            From sm up this wrapper dissolves (display: contents) and
                            the thumb sits beside the text as before. */}
                        <span className="flex items-start justify-between gap-1.5 sm:contents">
                          {item.image_url ? (
                            <img
                              src={item.image_url}
                              alt=""
                              loading="lazy"
                              decoding="async"
                              draggable={false}
                              className={`shrink-0 rounded-lg border border-line bg-surface object-cover ${thumbSize} ${soldOut ? 'opacity-40 grayscale' : ''}`}
                            />
                          ) : (
                            <span
                              aria-hidden="true"
                              className={`flex shrink-0 items-center justify-center rounded-lg border border-line bg-brand/[0.06] text-ink-dim ${thumbSize}`}
                            >
                              <ImageIcon className={isCompactCatalog ? 'h-4 w-4' : 'h-4 w-4 sm:h-5 sm:w-5'} />
                            </span>
                          )}
                          {(pillEl || inCartEl) && (
                            <span className="flex shrink-0 items-center gap-1 sm:hidden">
                              {pillEl}
                              {inCartEl}
                            </span>
                          )}
                        </span>
                        <span className="flex min-w-0 flex-1 flex-col sm:justify-center sm:self-stretch">
                          <span
                            className={`line-clamp-2 break-words font-semibold leading-snug [overflow-wrap:anywhere] sm:pr-7 ${
                              soldOut ? 'text-ink-muted' : 'text-ink'
                            } ${isCompactCatalog ? 'text-xs' : 'text-[13px]'}`}
                          >
                            {item.item_name}
                          </span>
                          <span
                            className={`flex flex-wrap items-center gap-x-1.5 gap-y-0.5 ${
                              isCompactCatalog ? 'mt-0.5' : 'mt-1'
                            }`}
                          >
                            <span
                              className={`whitespace-nowrap font-semibold tabular-nums text-ink-muted ${
                                isCompactCatalog ? 'text-xs' : 'text-sm'
                              } ${soldOut ? 'line-through decoration-ink-dim' : ''}`}
                            >
                              {formatIdr(item.price_idr)}
                            </span>
                            {typeTag && (
                              <span className="whitespace-nowrap rounded-md bg-accent-soft px-1.5 py-px text-[10px] font-semibold leading-tight text-accent-strong">
                                {typeTag}
                              </span>
                            )}
                            {pillEl && <span className="hidden sm:inline-flex">{pillEl}</span>}
                          </span>
                          {capNote && (
                            <span role="status" className="mt-0.5 text-[10px] font-semibold text-warning-300">
                              {capNote}
                            </span>
                          )}
                        </span>
                        {inCartEl && <span className="absolute right-2 top-2 hidden sm:block">{inCartEl}</span>}
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          ) : (
            // Keypad fills the column: the digit grid stretches to the space left,
            // so nothing inside it needs to scroll on a laptop screen.
            <div className="mt-2 flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto">
              <div className="sticky top-0 z-10 shrink-0 rounded-xl border border-line bg-recess px-3 py-2">
                <div className="flex items-center justify-between gap-2">
                  <span
                    className="text-[11px] font-semibold uppercase tracking-wider text-ink-muted"
                    title="Typed amounts join the cart as their own line and never change items already in it."
                  >
                    Custom Amount (draft)
                  </span>
                  <button
                    type="button"
                    onClick={clearKeypadDraft}
                    disabled={keypadDraftIdr === 0}
                    className="rounded-md border border-line bg-raised px-2 py-0.5 text-[11px] font-semibold text-ink-muted hover:border-line-strong hover:text-ink disabled:opacity-40"
                  >
                    Clear (Esc)
                  </button>
                </div>
                <p className="text-2xl font-semibold leading-tight tracking-tight tabular-nums text-ink">
                  {formatIdr(keypadDraftIdr)}
                </p>
              </div>

              <div className="grid shrink-0 grid-cols-4 gap-1.5">
                {KEYPAD_QUICK_ADDS.map((val) => (
                  <button
                    key={val}
                    type="button"
                    onClick={() => addQuickAmountToDraft(val)}
                    className="rounded-lg border border-line bg-raised py-1.5 text-[11px] font-semibold tabular-nums text-ink transition hover:border-line-strong active:scale-95"
                  >
                    +{formatIdr(val)}
                  </button>
                ))}
              </div>

              <div className="grid min-h-[168px] flex-1 grid-cols-3 grid-rows-4 gap-1.5">
                {KEYPAD_KEYS.map((key) => (
                  <button
                    key={key}
                    type="button"
                    onClick={() => appendDigit(key)}
                    className="flex min-h-[38px] items-center justify-center rounded-xl border border-line bg-raised/60 text-lg font-semibold tabular-nums text-ink transition hover:border-line-strong hover:bg-raised active:scale-95"
                  >
                    {key}
                  </button>
                ))}
                <button
                  type="button"
                  onClick={backspaceDigit}
                  className="flex min-h-[38px] items-center justify-center rounded-xl border border-line bg-raised/60 text-ink-muted transition hover:border-line-strong hover:bg-raised hover:text-ink active:scale-95"
                  aria-label="Backspace digit"
                >
                  <Delete className="h-5 w-5" />
                </button>
              </div>

              <button
                type="button"
                onClick={commitKeypadDraft}
                disabled={keypadDraftIdr <= 0}
                className="tm-btn-secondary min-h-[42px] shrink-0 gap-2 px-4 text-sm tabular-nums"
              >
                <Plus className="h-4 w-4" />
                Add Custom {keypadDraftIdr > 0 ? formatIdr(keypadDraftIdr) : ''} (Enter)
              </button>
            </div>
          )}
        </section>

        {/* RIGHT: Buyer, Cart Receipt, Tender & Charge */}
        <section className="flex min-h-0 flex-col gap-2.5 lg:col-span-5 lg:overflow-y-auto lg:pr-1">
          {/* Buyer: one compact row (search or selected buyer) + Scan QR */}
          <div className="shrink-0 rounded-2xl border border-line bg-surface p-2.5">
            <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
              {selectedParticipant ? (
                <div className="min-w-0 flex-1 rounded-xl border border-line bg-recess px-2.5 py-1">
                  <p className="truncate text-sm font-bold text-ink">
                    <QrCode className="mr-1 inline h-3.5 w-3.5 text-ink-muted" />
                    {selectedParticipantUsername}{' '}
                    {selectedParticipant.qr_code && (
                      <span className="font-mono text-xs font-medium text-ink-muted">
                        ({selectedParticipant.qr_code})
                      </span>
                    )}
                  </p>
                  {selectedBuyerGuardrail?.cooldownBlocked ? (
                    <p className="flex items-center gap-1 text-[11px] font-semibold text-danger">
                      <Clock className="h-3 w-3" />
                      Same-booth cooldown{' '}
                      <span className="font-mono">
                        {formatSecondsMmSs(selectedBuyerGuardrail.remainingCooldownSeconds)}
                      </span>
                    </p>
                  ) : (
                    <p className="flex flex-wrap items-center gap-1 text-[11px] text-money">
                      <CheckCircle2 className="h-3 w-3" />
                      Ready
                      {anomalyLabels.length > 0 && (
                        <span
                          className="inline-flex items-center gap-1 rounded border border-line bg-raised px-1.5 font-semibold text-ink"
                          title={selectedBuyerGuardrail?.flagDescription ?? undefined}
                        >
                          <AlertTriangle className="h-3 w-3" />
                          Will flag: {anomalyLabels.join(' · ')}
                        </span>
                      )}
                    </p>
                  )}
                </div>
              ) : (
                <div className="relative min-w-0 flex-1">
                  <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-ink-dim" />
                  <input
                    type="text"
                    value={manualQuery}
                    onChange={(e) => {
                      setManualQuery(e.target.value);
                      setLookupError(null);
                    }}
                    onKeyDown={(e) => {
                      if (e.key !== 'Enter') return;
                      e.preventDefault();
                      const typed = manualQuery.trim();
                      if (searchCandidates.length === 1) {
                        void selectBuyerByCodeOrId(searchCandidates[0].id);
                      } else if (typed && extractVisitorCode(typed)) {
                        // A full code (also of a visitor not synced to this device yet).
                        void selectBuyerByCodeOrId(typed);
                      }
                    }}
                    aria-label="Find visitor (optional)"
                    placeholder={`Visitor (optional): username or ${
                      isOpenEvent(event) ? 'RP- / EV- code' : 'EV-XXXXXX...'
                    }`}
                    className="tm-input min-h-[40px] w-full bg-recess py-2 pl-9 pr-3 text-xs sm:min-h-0"
                  />
                  {/* Results overlay the cart instead of pushing it down */}
                  {searchCandidates.length > 0 && (
                    <div className="absolute left-0 right-0 top-full z-20 mt-1 divide-y divide-line overflow-hidden rounded-xl border border-line-strong bg-overlay shadow-2xl">
                      {searchCandidates.map((cand: EventParticipant) => (
                        <button
                          key={cand.id}
                          type="button"
                          onClick={() => void selectBuyerByCodeOrId(cand.id)}
                          className="flex w-full items-center justify-between px-3.5 py-2 text-left text-xs hover:bg-raised"
                        >
                          <span className="font-semibold text-ink">
                            {userNameMap.get(cand.user_id) ?? 'Visitor'}
                          </span>
                          <span className="font-mono font-semibold text-ink-muted">
                            {cand.qr_code}
                          </span>
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              )}

              <div className="flex items-center gap-2 sm:contents">
              {scannerActive && (
                <button
                  type="button"
                  disabled={!torchSupported}
                  onClick={() => void handleToggleTorch()}
                  className={`inline-flex shrink-0 items-center gap-1 rounded-lg border px-2 py-1.5 text-xs font-semibold transition ${
                    torchOn
                      ? 'border-line-strong bg-raised text-ink'
                      : 'border-line bg-raised text-ink-muted disabled:opacity-40'
                  }`}
                  title={torchSupported ? 'Toggle Flashlight / Torch' : 'Flashlight unavailable on this camera'}
                  aria-label="Toggle flashlight"
                >
                  <Flashlight className="h-3.5 w-3.5" />
                </button>
              )}
              <button
                type="button"
                onClick={() => (scannerActive ? void stopCameraScanner() : void startCameraScanner())}
                className="tm-btn-secondary min-h-[40px] flex-1 shrink-0 px-3 py-2 text-xs sm:min-h-0 sm:flex-none"
              >
                {scannerActive ? (
                  <>
                    <CameraOff className="h-3.5 w-3.5" />
                    Stop
                  </>
                ) : (
                  <>
                    <Camera className="h-3.5 w-3.5" />
                    Scan QR
                  </>
                )}
              </button>
              {selectedParticipant && (
                <button
                  type="button"
                  onClick={() => setSelectedParticipantId(null)}
                  className="shrink-0 rounded-lg p-1.5 text-ink-muted hover:bg-raised hover:text-ink"
                  aria-label="Clear selected visitor"
                >
                  <X className="h-4 w-4" />
                </button>
              )}
              </div>
            </div>

            {isWalkUp && !manualQuery.trim() && !scannerActive && (
              <p className="mt-1 flex items-center gap-1 text-[11px] text-ink-muted">
                <QrCode className="h-3 w-3" aria-hidden="true" />
                Walk-up sale · Claim QR shown after payment
              </p>
            )}
            {joinsWithSale && (
              <p role="status" className="mt-1 flex items-center gap-1 text-[11px] text-ink-muted">
                <UserCheck className="h-3 w-3 shrink-0" aria-hidden="true" />
                New at this event: the sale joins them automatically, no ticket code needed.
              </p>
            )}
            {verifyingPass && (
              <p role="status" className="mt-1 flex items-center gap-1 text-[11px] font-semibold text-ink-muted">
                <Loader2 className="h-3 w-3 animate-spin" aria-hidden="true" />
                Verifying ticket…
              </p>
            )}
            {selectedParticipant && passVerification?.participantId === selectedParticipant.id && (
              <p
                role="status"
                className="mt-1 inline-flex max-w-full items-center gap-1.5 rounded-full bg-accent-soft px-2.5 py-1 text-[11px] font-bold text-accent-strong"
              >
                <BadgeCheck className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                <span className="truncate">{holderPillLabel(passVerification.verification)}</span>
              </p>
            )}
            {selectedParticipant && passVerification?.participantId === selectedParticipant.id &&
              passVerification.verification.warning_message && (
                <p className="mt-1 text-[11px] text-ink-muted">{passVerification.verification.warning_message}</p>
              )}
            {lookupError && (
              <p role="alert" className="mt-1 text-xs font-medium text-danger">
                {lookupError}
              </p>
            )}
            {cameraError && (
              <div className="mt-2 rounded-xl border border-danger/40 bg-danger/10 px-3 py-2 text-xs text-ink">
                {cameraError}
              </div>
            )}
            {/* Live Camera Preview Mount */}
            {scannerActive && (
              <div className="mt-2 overflow-hidden rounded-xl border border-line-strong bg-black">
                <div id={scannerMountId} className="w-full" />
              </div>
            )}
          </div>

          {/* Cart Receipt: gets the remaining height (>= ~4 lines), lines scroll inside */}
          <div
            ref={cartReceiptRef}
            className="flex min-h-[260px] flex-1 scroll-mt-16 flex-col rounded-2xl border border-line bg-surface p-3 md:scroll-mt-28 lg:scroll-mt-0"
          >
            <div className="flex shrink-0 items-center justify-between gap-2">
              <h3 className="flex items-center gap-2 text-sm font-semibold text-ink">
                <ShoppingCart className="h-4 w-4 text-ink-muted" />
                Cart Receipt
                <span className="text-xs font-medium tabular-nums text-ink-dim">
                  ({cartItemCount} {cartItemCount === 1 ? 'item' : 'items'})
                </span>
              </h3>
              <button
                type="button"
                onClick={clearCart}
                disabled={cart.length === 0}
                className="rounded-lg border border-line bg-raised px-2.5 py-1 text-[11px] font-semibold text-ink-muted hover:border-line-strong hover:text-ink disabled:opacity-40"
              >
                Clear Cart
              </button>
            </div>

            <ul aria-label="Cart lines" className="mt-2 min-h-0 flex-1 space-y-1 overflow-y-auto pr-2">
              {cart.length === 0 ? (
                <li className="flex h-full min-h-[80px] items-center justify-center rounded-xl border border-dashed border-line text-center text-xs text-ink-dim">
                  {SHOW_POS_KEYPAD
                    ? 'Tap catalog items or add a custom amount.'
                    : 'Tap catalog items to start an order.'}
                </li>
              ) : (
                cart.map((line) => {
                  const key = cartLineKey(line);
                  const lineCap = stockCap(
                    line.tenant_item_id ? catalogItemById.get(line.tenant_item_id) : undefined
                  );
                  const atCap = line.quantity >= lineCap;
                  return (
                    <li
                      key={key}
                      className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-2 gap-y-1.5 rounded-lg border border-line bg-recess px-2 py-1.5 text-xs sm:flex sm:gap-2 sm:py-1"
                    >
                      {/* Row 1 (<sm): name + remove */}
                      <div className="min-w-0 flex-1">
                        <p className="line-clamp-2 font-semibold leading-tight text-ink sm:line-clamp-none sm:truncate">
                          {line.item_name}
                        </p>
                        <p className="hidden text-[10px] leading-tight tabular-nums text-ink-dim sm:block">
                          {formatIdr(line.unit_price_idr)}
                        </p>
                      </div>
                      <button
                        type="button"
                        onClick={() => removeCartLine(key)}
                        className="flex h-7 w-7 items-center justify-center justify-self-end rounded-lg text-ink-dim hover:bg-raised hover:text-ink sm:hidden"
                        aria-label={`Remove ${line.item_name} from cart`}
                      >
                        <X className="h-4 w-4" />
                      </button>
                      {/* Row 2 (<sm): stepper + line subtotal */}
                      <div className="flex min-w-0 shrink-0 items-center gap-1">
                        <button
                          type="button"
                          onClick={() => stepCartLine(key, -1)}
                          className="flex h-7 w-7 items-center justify-center rounded-lg border border-line bg-raised text-ink-muted hover:border-line-strong hover:text-ink"
                          aria-label={`Remove one ${line.item_name}`}
                        >
                          <Minus className="h-3.5 w-3.5" />
                        </button>
                        <span className="w-7 text-center text-sm font-semibold tabular-nums text-ink">
                          {line.quantity}
                        </span>
                        <button
                          type="button"
                          onClick={() => stepCartLine(key, +1)}
                          disabled={atCap}
                          title={atCap ? `Max stock (${lineCap})` : undefined}
                          className="flex h-7 w-7 items-center justify-center rounded-lg border border-line bg-raised text-ink-muted hover:border-line-strong hover:text-ink disabled:cursor-not-allowed disabled:opacity-40"
                          aria-label={atCap ? `Add one ${line.item_name} (max stock ${lineCap} reached)` : `Add one ${line.item_name}`}
                        >
                          <Plus className="h-3.5 w-3.5" />
                        </button>
                        {atCap && (
                          <span className="ml-1 whitespace-nowrap text-[10px] font-semibold tabular-nums text-warning-300">
                            Max stock ({lineCap})
                          </span>
                        )}
                        <span className="ml-1 truncate text-[10px] tabular-nums text-ink-dim sm:hidden">
                          @ {formatIdr(line.unit_price_idr)}
                        </span>
                      </div>
                      <span className="shrink-0 whitespace-nowrap text-right font-semibold tabular-nums text-ink sm:w-24">
                        {formatIdr(line.unit_price_idr * line.quantity)}
                      </span>
                    </li>
                  );
                })
              )}
            </ul>

            <div className="mt-2 flex shrink-0 items-end justify-between gap-2 border-t border-line pt-2">
              <div className="text-[11px]">
                <p className="font-semibold uppercase tracking-wider text-ink-muted">Total</p>
                {cartTotal === 0 ? null : cartTotal >= event.min_stamp_spend_idr ? (
                  <p className="inline-flex items-center gap-1 font-semibold text-money">
                    <CheckCircle2 className="h-3 w-3" />
                    Booth stamp
                  </p>
                ) : (
                  <p className="tabular-nums text-ink-dim">
                    +{formatIdr(event.min_stamp_spend_idr - cartTotal)} for a stamp
                  </p>
                )}
              </div>
              <span className="text-2xl font-semibold tabular-nums text-ink">
                {formatIdr(cartTotal)}
              </span>
            </div>
          </div>

          {/* Tender: QRIS | Cash. lg+: kembalian beside the toggle, bills in one row.
              Below lg: toggle row, status row, then wrapping bill chips. */}
          <div className="shrink-0 rounded-2xl border border-line bg-surface p-2">
            <div className="flex flex-col gap-1.5 lg:flex-row lg:items-center lg:gap-2">
              <div className="tm-seg grid w-full shrink-0 grid-cols-2 lg:w-44">
                <button
                  type="button"
                  aria-pressed={tenderMethod === 'qris'}
                  onClick={() => setTenderMethod('qris')}
                  className={`tm-seg-btn min-h-[36px] lg:min-h-[30px] ${tenderMethod === 'qris' ? 'tm-seg-btn-active' : ''}`}
                >
                  <Smartphone className="h-3.5 w-3.5" />
                  QRIS
                </button>
                <button
                  type="button"
                  aria-pressed={tenderMethod === 'cash'}
                  onClick={() => setTenderMethod('cash')}
                  className={`tm-seg-btn min-h-[36px] lg:min-h-[30px] ${tenderMethod === 'cash' ? 'tm-seg-btn-active' : ''}`}
                >
                  <Banknote className="h-3.5 w-3.5" />
                  Cash
                </button>
              </div>
              <div className="flex min-h-[34px] min-w-0 flex-1 items-center justify-between gap-2 rounded-lg bg-recess px-2.5 py-1.5 text-xs lg:min-h-0">
                {tenderMethod === 'qris' ? (
                  <span className="truncate text-ink-muted">Visitor scans QRIS, you confirm payment.</span>
                ) : cartTotal === 0 ? (
                  <span className="truncate text-ink-dim">Exact cash (or pick bill)</span>
                ) : cashSelection.kind === 'exact' ? (
                  <>
                    <span className="truncate font-semibold text-ink">Uang pas</span>
                    <span className="truncate text-[11px] text-ink-dim">no change · or pick bill</span>
                  </>
                ) : cashChange.shortIdr > 0 ? (
                  <>
                    <span className="font-semibold text-danger">Kurang</span>
                    <span className="whitespace-nowrap font-semibold tabular-nums text-danger">
                      {formatIdr(cashChange.shortIdr)}
                    </span>
                  </>
                ) : (
                  <>
                    <span className="font-semibold text-ink-muted">Kembalian</span>
                    <span className="whitespace-nowrap text-sm font-semibold tabular-nums text-ink">
                      {formatIdr(cashChange.changeIdr)}
                    </span>
                  </>
                )}
              </div>
            </div>

            {tenderMethod === 'cash' && cartTotal > 0 && (
              // Uang Pas + 2 round-ups on laptops (3 on wide screens), and an
              // "Other" field wide enough for "Rp 1.000.000".
              // Below lg: 3 chips per row with "Other cash" on its own full-width row.
              <div className="mt-1.5 grid grid-cols-3 gap-1.5 lg:grid-cols-[repeat(3,minmax(0,1fr))_minmax(8rem,1.35fr)] 2xl:grid-cols-[repeat(4,minmax(0,1fr))_minmax(8rem,1.35fr)]">
                {cashPresets(cartTotal).map((preset, index) => {
                  const active =
                    index === 0
                      ? cashSelection.kind === 'exact'
                      : cashSelection.kind === 'preset' &&
                        cashSelection.amountIdr === preset.amountIdr;
                  return (
                    <button
                      key={preset.label}
                      type="button"
                      onClick={() =>
                        setCashSelection(
                          index === 0
                            ? { kind: 'exact' }
                            : { kind: 'preset', amountIdr: preset.amountIdr }
                        )
                      }
                      className={`min-h-[36px] truncate rounded-lg border px-1 py-1.5 text-[11px] font-semibold tabular-nums transition lg:min-h-0 ${
                        index === 3 ? 'hidden 2xl:block' : ''
                      } ${
                        active
                          ? 'border-line-strong bg-raised text-ink shadow-sm'
                          : 'border-line bg-recess text-ink-muted hover:border-line-strong hover:text-ink'
                      }`}
                    >
                      {preset.label}
                    </button>
                  );
                })}
                <IdrInput
                  aria-label="Other cash amount"
                  placeholder="Other cash"
                  value={cashSelection.kind === 'other' ? cashSelection.amountIdr : null}
                  onValueChange={(v) =>
                    setCashSelection(v && v > 0 ? { kind: 'other', amountIdr: v } : { kind: 'exact' })
                  }
                  className={`col-span-3 min-w-0 bg-recess lg:col-span-1 ${
                    cashSelection.kind === 'other' ? 'border-line-strong' : ''
                  }`}
                  inputClassName="py-2 text-xs lg:py-1.5 lg:text-[11px]"
                />
              </div>
            )}
          </div>

          {/* Primary Charge Button. Below md it sticks above the fixed bottom tab bar. */}
          <button
            type="button"
            disabled={!canCharge}
            onClick={requestCheckout}
            className={`sticky bottom-[calc(3.5rem+env(safe-area-inset-bottom)+0.5rem)] z-10 md:bottom-0 flex min-h-[48px] w-full shrink-0 items-center justify-center gap-2 rounded-xl px-4 py-2.5 text-sm font-semibold tabular-nums transition ${
              canCharge
                ? 'bg-brand text-on-brand shadow-lg shadow-brand/25 hover:bg-brand-hover'
                : 'cursor-not-allowed border border-line bg-idle text-ink-dim'
            }`}
          >
            {checkoutBusy
              ? 'Processing...'
              : cartTotal === 0
                ? 'Add Items to Charge'
                : isCashShort
                  ? 'Cash received is short'
                  : `${
                      selectedParticipant ? `Charge @${selectedParticipantUsername}` : 'Charge Walk-Up'
                    } · ${formatIdr(cartTotal)} • ${tenderMethod === 'cash' ? 'Cash' : 'QRIS'}`}
          </button>
        </section>
      </div>

      {/* Live Booth Order Feed (with PIN-Protected Voids) - below the terminal */}
      <div className="mt-6 rounded-2xl border border-line bg-surface p-4 sm:p-5">
        <div className="flex flex-col gap-1 sm:flex-row sm:items-center sm:justify-between sm:gap-2">
          <h3 className="text-sm font-semibold uppercase tracking-wider text-ink-muted tabular-nums">
            Booth Live Order Feed ({boothTransactions.length - boothVoidedCount} orders
            {boothVoidedCount > 0 ? ` · ${boothVoidedCount} voided` : ''})
          </h3>
          <span className="inline-flex items-center gap-1 text-[11px] text-ink-dim">
            <Lock className="h-3 w-3" />
            Voids require Organizer PIN
          </span>
        </div>

        <div className="mt-3 max-h-80 space-y-2 overflow-y-auto pr-1">
          {boothTransactions.length === 0 ? (
            <p className="py-6 text-center text-xs text-ink-dim">
              No orders recorded at this booth yet.
            </p>
          ) : (
            boothTransactions.slice(0, 20).map((tx) => {
              const part = tx.participant_id
                ? eventParticipants.find((p) => p.id === tx.participant_id)
                : undefined;
              const isUnclaimedWalkUp = tx.participant_id === null;
              const isClaimedWalkUp = Boolean(tx.claimed_at) && !isUnclaimedWalkUp;
              const buyerLabel = part
                ? userNameMap.get(part.user_id) ?? 'Visitor'
                : isUnclaimedWalkUp
                  ? WALK_UP_LABEL
                  : 'Visitor';
              const isVoided = tx.status === 'voided';
              const canReopenClaimQr =
                isUnclaimedWalkUp &&
                walkUpClaim?.transactionId === tx.id &&
                Date.parse(walkUpClaim.expiresAt) > nowMs;

              // Below sm the card is a 2x2 grid (the wrappers use `contents`):
              //   identity · total  /  items + time · Void.
              // From sm it is the original row: details left, total + Void right.
              const itemsSummary = tx.items
                .map((line) => `${line.quantity}\u00d7 ${line.item_name_snapshot}`)
                .join(', ');
              return (
                <div
                  key={tx.id}
                  className={`grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-1 rounded-xl border px-3 py-2.5 text-xs sm:flex sm:justify-between sm:px-3.5 ${
                    isVoided
                      ? 'border-line/60 bg-recess/50 opacity-55'
                      : 'border-line bg-recess'
                  }`}
                >
                  <div className="contents sm:block sm:min-w-0">
                    <div className="col-start-1 row-start-1 flex min-w-0 flex-wrap items-center gap-1.5">
                      <span
                        className={`min-w-0 max-w-full truncate font-bold ${
                          isVoided ? 'line-through text-ink-muted' : 'text-ink'
                        }`}
                      >
                        {buyerLabel}
                      </span>
                      {part?.qr_code && (
                        <span className="max-w-full truncate rounded border border-line bg-raised px-1 font-mono text-[10px] text-ink-dim sm:border-0 sm:bg-transparent sm:px-0">
                          {part.qr_code}
                        </span>
                      )}
                      {isUnclaimedWalkUp && (
                        <span className="rounded border border-line bg-raised px-1.5 py-0.5 text-[10px] font-semibold text-ink-muted">
                          {UNCLAIMED_LABEL}
                        </span>
                      )}
                      {isClaimedWalkUp && (
                        <span className="rounded bg-accent-soft px-1.5 py-0.5 text-[10px] font-semibold text-accent-strong">
                          Walk-Up · Claimed
                        </span>
                      )}
                      {tx.multiplier_applied > 1 && !isVoided && (
                        <span className="rounded bg-gold/15 px-1.5 py-0.5 text-[10px] font-semibold tabular-nums text-gold-ink">
                          {tx.multiplier_applied}x
                        </span>
                      )}
                      {tx.hit_hidden_bounty && !isVoided && (
                        <span className="rounded bg-gold/15 px-1.5 py-0.5 text-[10px] font-semibold text-gold-ink">
                          Bounty
                        </span>
                      )}
                      {tx.is_flagged && (
                        <span
                          className="inline-flex items-center gap-0.5 rounded bg-danger/15 px-1.5 py-0.5 text-[10px] font-semibold text-danger"
                          title={tx.flag_reason ?? 'Flagged anomaly'}
                        >
                          <ShieldAlert className="h-3 w-3" />
                          Flagged
                        </span>
                      )}
                    </div>
                    <p className="mt-0.5 hidden text-[11px] tabular-nums text-ink-dim sm:block">
                      {formatEventClock(tx.created_at)} {EVENT_TIME_ZONE_LABEL}
                      {isVoided && ' • VOIDED'}
                    </p>
                    <TransactionItemsList
                      items={tx.items}
                      voided={isVoided}
                      className="mt-1 hidden sm:block"
                    />
                    {/* Row 2 (<sm): compact items summary + time */}
                    <p className="col-start-1 row-start-2 min-w-0 text-[11px] text-ink-dim sm:hidden">
                      <span className={`line-clamp-1 ${isVoided ? 'line-through' : 'text-ink-muted'}`}>
                        {itemsSummary || 'Custom sale'}
                      </span>
                      <span className="tabular-nums">
                        {formatEventClock(tx.created_at)} {EVENT_TIME_ZONE_LABEL}
                        {isVoided && ' • VOIDED'}
                      </span>
                    </p>
                  </div>

                  <div className="contents sm:flex sm:shrink-0 sm:items-center sm:gap-2.5">
                    <span
                      className={`col-start-2 row-start-1 whitespace-nowrap text-right text-sm font-semibold tabular-nums ${
                        isVoided ? 'line-through text-ink-dim' : 'text-ink'
                      }`}
                    >
                      {formatIdr(tx.actual_amount_idr)}
                    </span>

                    {!isVoided && (isUnclaimedWalkUp || isClaimedWalkUp) && (
                      <button
                        type="button"
                        disabled={claimBusy}
                        onClick={() => {
                          if (canReopenClaimQr) {
                            setClaimError(null);
                            setClaimModalOpen(true);
                          } else {
                            void handleRevokeClaim(tx.id);
                          }
                        }}
                        className="col-start-1 row-start-3 inline-flex items-center gap-1 justify-self-start rounded-lg border border-line-strong bg-transparent px-2 py-1 text-[11px] font-semibold text-ink-muted transition hover:bg-raised hover:text-ink disabled:opacity-60 sm:justify-self-auto"
                      >
                        {isUnclaimedWalkUp ? (
                          <>
                            <QrCode className="h-3 w-3" />
                            {canReopenClaimQr ? 'Show Claim QR' : 'Re-issue QR'}
                          </>
                        ) : (
                          <>
                            <RotateCcw className="h-3 w-3" />
                            Revoke claim
                          </>
                        )}
                      </button>
                    )}
                    {!isVoided && (
                      <button
                        type="button"
                        onClick={() => {
                          setVoidTargetTx(tx);
                          setVoidPinInput('');
                          setVoidError(null);
                        }}
                        className="col-start-2 row-start-2 inline-flex items-center gap-1 justify-self-end rounded-lg border border-line-strong bg-transparent px-2 py-1 text-[11px] font-semibold text-ink-muted transition hover:border-danger hover:bg-danger/10 hover:text-danger focus-visible:border-danger focus-visible:text-danger"
                      >
                        <RotateCcw className="h-3 w-3" />
                        Void
                      </button>
                    )}
                  </div>
                </div>
              );
            })
          )}
        </div>
      </div>

      {/* Mobile sticky cart summary (<lg): pinned above the Event Hub bottom tab bar
          (<md) and near the bottom edge on tablets, while the receipt is off screen. */}
      {cartItemCount > 0 && (
        <>
          <div className="h-16 lg:hidden" aria-hidden="true" />
          {!cartReceiptInView && (
            <div className="fixed inset-x-0 bottom-[calc(3.5rem+env(safe-area-inset-bottom)+0.5rem)] z-30 px-3 md:bottom-4 lg:hidden">
              <div className="mx-auto flex max-w-lg items-center justify-between gap-3 rounded-xl border border-line-strong bg-overlay py-2 pl-3.5 pr-2 shadow-2xl shadow-black/40">
                <p className="min-w-0 truncate text-sm font-semibold tabular-nums text-ink">
                  {cartItemCount} {cartItemCount === 1 ? 'item' : 'items'}
                  <span className="text-ink-dim"> · </span>
                  <span className="whitespace-nowrap">{formatIdr(cartTotal)}</span>
                </p>
                <button
                  type="button"
                  onClick={scrollToCartReceipt}
                  className="tm-btn-primary min-h-[40px] shrink-0 gap-1.5 px-3.5 text-xs"
                >
                  View Cart
                  <ArrowDown className="h-3.5 w-3.5" />
                </button>
              </div>
            </div>
          )}
        </>
      )}

      {/* Charge confirmation: "Awaiting QRIS Payment" or cash high-value check */}
      {confirmStep && (
        <div
          className="motion-fade fixed inset-0 z-50 flex items-center justify-center bg-scrim/80 p-4 backdrop-blur-sm"
          role="dialog"
          aria-modal="true"
          aria-labelledby="charge-confirm-title"
        >
          <div
            className="motion-panel w-full max-w-sm rounded-2xl border border-line-strong bg-overlay p-5 shadow-2xl"
          >
            <div className="flex items-center gap-2 text-ink-muted">
              {confirmStep === 'qris' ? (
                <Smartphone className="h-5 w-5" />
              ) : (
                <AlertTriangle className="h-5 w-5" />
              )}
              <h3 id="charge-confirm-title" className="flex-1 text-base font-semibold text-ink">
                {confirmStep === 'qris' ? 'Awaiting QRIS Payment' : 'Confirm Large Charge'}
              </h3>
              <button
                type="button"
                onClick={() => setConfirmStep(null)}
                className="rounded-lg p-1 text-ink-muted hover:bg-raised hover:text-ink"
                aria-label="Back to cart"
                title="Back to cart (Esc)"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <p className="mt-1.5 text-xs text-ink-muted">
              {confirmStep === 'qris' ? (
                <>
                  Ask{' '}
                  <strong>{selectedParticipant ? selectedParticipantUsername : 'the walk-up buyer'}</strong>{' '}
                  to scan and pay. Confirm only after the payment shows as received.
                  {isWalkUp && ' Their Claim QR appears next.'}
                </>
              ) : (
                <>
                  This sale is at or above {formatIdr(HIGH_VALUE_CONFIRM_IDR)}. Check the cart with{' '}
                  <strong>{selectedParticipant ? selectedParticipantUsername : 'the walk-up buyer'}</strong>{' '}
                  before charging.
                </>
              )}
            </p>

            <p className="mt-3 text-center text-3xl font-semibold tabular-nums text-ink">
              {formatIdr(cartTotal)}
            </p>

            {confirmStep === 'qris' && (
              <QrisPaymentPanel
                staticPayload={brandQrisPayload}
                imageUrl={qrisImageUrl}
                amountIdr={cartTotal}
                brandName={booth.brand_name}
              />
            )}

            <ul className="mt-3 max-h-36 space-y-0.5 overflow-y-auto rounded-xl border border-line bg-recess p-2.5 text-[11px] text-ink-muted">
              {cart.map((line) => (
                <li key={cartLineKey(line)} className="flex items-baseline justify-between gap-3">
                  <span className="min-w-0 truncate">
                    <span className="font-semibold">{line.quantity}&times;</span> {line.item_name}
                  </span>
                  <span className="shrink-0 tabular-nums">
                    {formatIdr(line.unit_price_idr * line.quantity)}
                  </span>
                </li>
              ))}
            </ul>

            {confirmStep === 'qris' && requiresHighValueConfirmation(cartTotal) && (
              <p className="mt-2 rounded-lg border border-line bg-raised px-2.5 py-1.5 text-[11px] font-semibold text-ink">
                Large sale (≥ {formatIdr(HIGH_VALUE_CONFIRM_IDR)}): double-check the amount received.
              </p>
            )}
            {anomalyLabels.length > 0 && (
              <p className="mt-2 rounded-lg border border-line bg-raised px-2.5 py-1.5 text-[11px] font-semibold text-ink">
                Will be flagged for organizer review: {anomalyLabels.join(' · ')}
              </p>
            )}

            <div className="mt-4 flex flex-wrap items-center justify-end gap-2">
              {/* Back keeps the current tender (e.g. to add a forgotten item). */}
              <button
                type="button"
                onClick={() => setConfirmStep(null)}
                className="tm-btn-ghost px-3.5 py-2 text-xs"
              >
                Back to Cart
              </button>
              {confirmStep === 'qris' && (
                <button
                  type="button"
                  onClick={() => {
                    setTenderMethod('cash');
                    setCashSelection({ kind: 'exact' });
                    setConfirmStep(null);
                  }}
                  className="tm-btn-ghost px-3.5 py-2 text-xs"
                >
                  <Banknote className="h-3.5 w-3.5" />
                  Switch to Cash
                </button>
              )}
              <button
                type="button"
                autoFocus
                disabled={checkoutBusy}
                onClick={() => void handleCompleteCheckout()}
                className={`rounded-xl px-4 py-2 text-xs font-semibold tabular-nums transition disabled:opacity-60 ${
                  confirmStep === 'qris'
                    ? 'bg-money text-on-gold hover:bg-money/90'
                    : 'bg-brand text-on-brand hover:bg-brand-hover'
                }`}
              >
                {confirmStep === 'qris' ? 'Confirm QRIS Paid' : `Charge ${formatIdr(cartTotal)}`}
              </button>
            </div>
          </div>
        </div>
      )}

      <ClaimReceiptModal
        claim={walkUpClaim}
        isOpen={claimModalOpen}
        busy={claimBusy}
        error={claimError}
        onDone={() => {
          setClaimModalOpen(false);
          setClaimError(null);
        }}
        onRevoke={() => {
          if (walkUpClaim) void handleRevokeClaim(walkUpClaim.transactionId);
        }}
      />

      {/* Hourly Hidden Bounty Celebratory Alert Modal */}
      {hiddenBountyAlert && (
        <div
          className="motion-fade fixed inset-0 z-50 flex items-center justify-center bg-scrim/80 p-4 backdrop-blur-sm"
          role="dialog"
          aria-modal="true"
        >
          <div className="motion-panel w-full max-w-md rounded-2xl border border-gold/60 bg-overlay p-6 text-center shadow-2xl">
            <div className="mx-auto flex h-14 w-14 items-center justify-center rounded-2xl bg-gold/15 text-gold-ink ring-1 ring-gold/50">
              <Award className="h-8 w-8" />
            </div>
            <h3 className="mt-3 text-xl font-semibold text-gold-ink">
              HOURLY HIDDEN BOUNTY HIT!
            </h3>
            <p className="mt-2 text-sm text-ink">
              <strong>{hiddenBountyAlert.buyerName}</strong> triggered this booth&apos;s secret
              hourly bounty!
            </p>
            <div className="mt-4 rounded-xl border border-line bg-recess p-3.5 text-xs text-ink-muted">
              <p className="font-semibold text-ink">Cashier Action:</p>
              <p className="mt-1">
                Award a surprise physical prize at the counter!{' '}
                {hiddenBountyAlert.bonusIdr > 0 && (
                  <>
                    A flat{' '}
                    <strong>
                      +{formatPoints(Math.floor(hiddenBountyAlert.bonusIdr / scoringRules(event).spendPointStep))}
                    </strong>{' '}
                    bonus was also added to their leaderboard score.
                  </>
                )}
              </p>
            </div>
            <button
              type="button"
              onClick={() => setHiddenBountyAlert(null)}
              className="mt-5 w-full rounded-xl bg-gold px-4 py-2.5 text-sm font-semibold text-on-gold hover:bg-gold/90"
            >
              Awesome — Prize Awarded!
            </button>
          </div>
        </div>
      )}

      {/* Organizer Admin PIN Void Confirmation Modal */}
      {voidTargetTx && (
        <div
          className="motion-fade fixed inset-0 z-50 flex items-center justify-center bg-scrim/80 p-4 backdrop-blur-sm"
          role="dialog"
          aria-modal="true"
        >
          <div className="motion-panel w-full max-w-sm rounded-2xl border border-danger/40 bg-overlay p-6 shadow-2xl">
            <div className="flex items-center gap-2 text-danger">
              <AlertOctagon className="h-5 w-5" />
              <h3 className="text-base font-semibold text-ink">PIN-Protected Void</h3>
            </div>
            <p className="mt-2 text-xs text-ink-muted">
              Voiding <strong>{formatIdr(voidTargetTx.actual_amount_idr)}</strong> automatically
              deducts Dual-IDR totals and reverses any stamp unlocked solely by this order.
              The receipt lines below are kept for the audit trail.
            </p>
            <TransactionItemsList
              items={voidTargetTx.items}
              showTotal
              className="mt-3 rounded-xl border border-line bg-recess p-2.5"
            />

            {voidError && (
              <div className="mt-3 rounded-xl border border-danger/40 bg-danger/10 px-3 py-2 text-xs text-ink">
                {voidError}
              </div>
            )}

            <form onSubmit={handleConfirmVoid} className="mt-4 space-y-3">
              <div>
                <label
                  htmlFor="void-admin-pin"
                  className="mb-1 block text-xs font-semibold uppercase tracking-wider text-ink-muted"
                >
                  Organizer Admin Void PIN
                </label>
                <input
                  id="void-admin-pin"
                  type="password"
                  inputMode="numeric"
                  required
                  value={voidPinInput}
                  onChange={(e) => setVoidPinInput(e.target.value)}
                  placeholder={isDemoMode ? 'Enter Admin PIN (Demo: 123456)' : 'Ask the organizer for the PIN'}
                  className="tm-input w-full px-3.5 py-2.5 font-mono text-sm"
                />
              </div>

              <div className="flex items-center justify-end gap-2 pt-1">
                <button
                  type="button"
                  onClick={() => setVoidTargetTx(null)}
                  className="tm-btn-ghost px-3.5 py-2 text-xs"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={voidBusy}
                  className="tm-btn-danger-solid px-4 py-2 text-xs"
                >
                  {voidBusy ? 'Voiding...' : 'Authorize Void'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </>
  );
};
