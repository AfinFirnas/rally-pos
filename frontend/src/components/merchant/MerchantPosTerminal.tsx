import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Html5Qrcode } from 'html5-qrcode';
import {
  AlertOctagon,
  AlertTriangle,
  Award,
  Banknote,
  Camera,
  CameraOff,
  CheckCircle2,
  Clock,
  Delete,
  Flashlight,
  Gift,
  Keyboard,
  LayoutGrid,
  Lock,
  Minus,
  Plus,
  QrCode,
  RotateCcw,
  Search,
  ShieldAlert,
  ShoppingCart,
  Smartphone,
  Sparkles,
  Volume2,
  VolumeX,
  WifiOff,
  X,
} from 'lucide-react';
import { useApp } from '../../context/AppContext';
import {
  calculateDualIdrCheckout,
  countTotalBuyers,
  extractEventQrCode,
  formatIdr,
  validateAntiFraudAndCooldown,
} from '../../lib/ledgerEngine';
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
} from '../../lib/posCart';
import { EVENT_TIME_ZONE_LABEL, formatEventClock } from '../../lib/boothAnalytics';
import { upsertById } from '../../lib/booths';
import { TransactionItemsList } from '../TransactionItemsList';
import { IdrInput } from '../IdrInput';
import { loadQrisImage } from '../../lib/qrisImage';
import { generateClientTxId, offlineQueue } from '../../lib/offlineQueue';
import { soundFeedback } from '../../lib/soundFeedback';
import { apiClient } from '../../services/apiClient';
import type {
  CheckoutItemInput,
  ClientDataset,
  Event,
  EventBooth,
  EventParticipant,
  Transaction,
  TransactionItem,
} from '../../types/types';

interface MerchantPosTerminalProps {
  event: Event;
  /** This event's booth (tenant_events) joined with its global brand. */
  booth: EventBooth;
  dataset: ClientDataset;
  onDatasetChange: (updater: (prev: ClientDataset) => ClientDataset) => void;
}

type WorkspaceTab = 'catalog' | 'keypad';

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
  const { currentUser, offlineStatus } = useApp();

  // Keranjang (cart) is the only source of the charge amount. The keypad edits
  // a separate draft that joins the cart solely via "+ Add Custom".
  const [cart, setCart] = useState<CartLine[]>([]);
  const [keypadDraftIdr, setKeypadDraftIdr] = useState<number>(0);
  const [workspaceTab, setWorkspaceTab] = useState<WorkspaceTab>('catalog');
  const cartTotal = useMemo(() => cartTotalIdr(cart), [cart]);
  const cartItemCount = useMemo(() => cart.reduce((sum, l) => sum + l.quantity, 0), [cart]);

  // Tender helper (UI only). Cash defaults to "Uang Pas" (exact, follows the
  // total); a round-up preset falls back to it when the total changes.
  const [tenderMethod, setTenderMethod] = useState<TenderMethod>('qris');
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
  const [soundMuted, setSoundMuted] = useState<boolean>(() => soundFeedback.getMuted());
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

  const terminalRef = useRef<HTMLDivElement>(null);
  const terminalHeight = useViewportFillHeight(terminalRef, MIN_TERMINAL_HEIGHT_PX);

  const userNameMap = useMemo(
    () => new Map(dataset.users.map((u) => [u.id, u.username])),
    [dataset.users]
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
    () => eventParticipants.find((p) => p.id === selectedParticipantId) ?? null,
    [eventParticipants, selectedParticipantId]
  );

  const selectedParticipantUsername = selectedParticipant
    ? userNameMap.get(selectedParticipant.user_id) ?? 'Attendee'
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

  const canCharge =
    Boolean(selectedParticipant) &&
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

  const toggleSoundMute = () => {
    const next = !soundMuted;
    soundFeedback.setMuted(next);
    setSoundMuted(next);
  };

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
    void soundFeedback.playTapTick();
    setCart((prev) => addCatalogItem(prev, item));
  };

  const stepCartLine = (key: string, delta: number) => {
    void soundFeedback.playTapTick();
    setCart((prev) => changeLineQuantity(prev, key, delta));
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
      const extracted = extractEventQrCode(rawQrOrId);

      const matchByCode = eventParticipants.find(
        (p) =>
          p.id === rawQrOrId ||
          (extracted !== null && p.qr_code.toUpperCase() === extracted)
      );

      if (!matchByCode) {
        await soundFeedback.playErrorTone();
        triggerBorderFlash('crimson');
        setLookupError(
          `QR code "${rawQrOrId}" is not enrolled in ${event.name}.`
        );
        return;
      }

      setSelectedParticipantId(matchByCode.id);
      setManualQuery('');

      // Check immediate cooldown status on scan
      const recentTxs = dataset.transactions.filter(
        (tx) => tx.event_id === event.id && tx.participant_id === matchByCode.id
      );
      const check = validateAntiFraudAndCooldown({
        participantId: matchByCode.id,
        tenantEventId: booth.id,
        actualAmountIdr: Math.max(1, cartTotal),
        recentParticipantTransactions: recentTxs,
      });

      if (check.cooldownBlocked) {
        await soundFeedback.playCooldownBuzz();
        triggerBorderFlash('crimson');
        setLastReceiptBanner({
          type: 'error',
          title: '3-Minute Cooldown Active',
          detail: `Wait ${formatSecondsMmSs(check.remainingCooldownSeconds)} before re-scanning ${userNameMap.get(matchByCode.user_id) ?? matchByCode.qr_code}.`,
        });
      } else {
        await soundFeedback.playTapTick();
      }
    },
    [
      eventParticipants,
      event.name,
      event.id,
      dataset.transactions,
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
        const extracted = extractEventQrCode(decodedText);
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

  // Complete Dual-IDR Checkout (Online RPC / Demo Engine + IndexedDB Offline Queue)
  const handleCompleteCheckout = useCallback(async () => {
    setConfirmStep(null);
    if (!selectedParticipant || cartTotal <= 0 || checkoutBusy) return;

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

      const clientTxId = generateClientTxId();
      const buyerName = userNameMap.get(selectedParticipant.user_id) ?? selectedParticipant.qr_code;
      const isOnline = typeof navigator !== 'undefined' ? navigator.onLine : true;

      // Offline Queue Path: venue Wi-Fi dropped -> store in IndexedDB immediately
      if (!isOnline) {
        await offlineQueue.enqueueTransaction({
          clientTxId,
          eventId: event.id,
          tenantEventId: booth.id,
          participantId: selectedParticipant.id,
          buyerQrCode: selectedParticipant.qr_code,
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

      const checkoutRes = await apiClient.processPosCheckout({
        client_tx_id: clientTxId,
        event_id: event.id,
        tenant_event_id: booth.id,
        buyer_qr_code: selectedParticipant.qr_code,
        actual_amount_idr: chargeIdr,
        items: checkoutItems,
      });

      onDatasetChange((prev) => ({
        ...prev,
        transactions: [
          checkoutRes.transaction,
          ...prev.transactions.filter((tx) => tx.id !== checkoutRes.transaction.id),
        ],
        event_participants: prev.event_participants.map((p) =>
          p.id === checkoutRes.participant.id ? checkoutRes.participant : p
        ),
        tenant_events: upsertById(prev.tenant_events, checkoutRes.tenant_event),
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
      }));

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
        detail: `${buyerName} (+${formatIdr(checkoutRes.transaction.leaderboard_amount_idr)} Leaderboard IDR${
          checkoutRes.transaction.multiplier_applied > 1
            ? ` @ ${checkoutRes.transaction.multiplier_applied}x`
            : ''
        })${checkoutRes.unlocked_stamp ? ' • Booth Stamp Unlocked!' : ''}${tenderNote}`,
      });
      resetCheckoutInputs();
    } catch (err) {
      await soundFeedback.playErrorTone();
      triggerBorderFlash('crimson');
      setLastReceiptBanner({
        type: 'error',
        title: 'Checkout Rejected',
        detail: err instanceof Error ? err.message : 'Unable to process transaction.',
      });
    } finally {
      setCheckoutBusy(false);
    }

    function resetCheckoutInputs() {
      setCart([]);
      setKeypadDraftIdr(0);
      setSelectedParticipantId(null);
      // Next sale starts clean: default tender, no cash amount picked.
      setTenderMethod('qris');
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
        event_participants: prev.event_participants.map((p) =>
          p.id === selectedParticipant!.id
            ? {
                ...p,
                actual_spent_idr: calc.newParticipantActualSpentIdr,
                leaderboard_idr: calc.newParticipantLeaderboardIdr,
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
      if (voidTargetTx || hiddenBountyAlert) return;

      if (/^[0-9]$/.test(e.key)) {
        e.preventDefault();
        setWorkspaceTab('keypad');
        appendDigit(e.key);
      } else if (e.key === 'Backspace') {
        e.preventDefault();
        backspaceDigit();
      } else if (e.key === 'Escape') {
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
    confirmStep,
  ]);

  // Organizer-PIN-Protected Transaction Void
  const handleConfirmVoid = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!voidTargetTx) return;
    setVoidError(null);
    setVoidBusy(true);

    try {
      const reverseRes = await apiClient.reversePosTransaction(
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
          p.id === reverseRes.participant.id ? reverseRes.participant : p
        ),
        tenant_events: upsertById(prev.tenant_events, reverseRes.tenant_event),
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
      setVoidError(
        raw.includes('INVALID_VOID_PIN') ? 'Invalid Organizer Admin PIN.' : raw
      );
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
            borderFlash === 'emerald' ? 'border-emerald-400' : 'border-rose-500'
          }`}
        />
      )}

      {/* Feedback toast: fixed, so it never pushes the terminal around */}
      {lastReceiptBanner && (
        <div
          role={lastReceiptBanner.type === 'error' ? 'alert' : 'status'}
          className={`fixed right-4 top-20 z-40 flex w-[min(24rem,calc(100vw-2rem))] items-start justify-between gap-3 rounded-xl border px-4 py-3 text-xs shadow-2xl backdrop-blur ${
            lastReceiptBanner.type === 'success'
              ? 'border-emerald-500/40 bg-emerald-950/90 text-emerald-100'
              : lastReceiptBanner.type === 'offline'
                ? 'border-amber-500/40 bg-amber-950/90 text-amber-100'
                : 'border-rose-500/40 bg-rose-950/90 text-rose-100'
          }`}
        >
          <div className="min-w-0">
            <p className="text-sm font-bold">{lastReceiptBanner.title}</p>
            <p className="opacity-90">{lastReceiptBanner.detail}</p>
          </div>
          <button
            type="button"
            onClick={() => setLastReceiptBanner(null)}
            className="rounded p-1 hover:bg-black/20"
            aria-label="Dismiss notification"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
      )}

      {/* POS Header Status Strip */}
      <div className="mb-3 flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-slate-800 bg-slate-900/90 px-4 py-2.5 lg:mb-2 lg:rounded-xl lg:px-3 lg:py-1">
        <div className="flex flex-wrap items-center gap-2.5">
          <span className="rounded-lg bg-emerald-500/20 px-2.5 py-1 font-mono text-xs font-bold text-emerald-300">
            {booth.booth_number}
          </span>
          <span className="text-sm font-bold text-white">{booth.brand_name}</span>
          {booth.is_cold_bounty && (
            <span className="inline-flex items-center gap-1 rounded-full border border-amber-400/50 bg-amber-500/15 px-2.5 py-0.5 text-[11px] font-bold text-amber-300">
              <Sparkles className="h-3 w-3" />
              Cold-Booth {booth.cold_bounty_multiplier ?? event.cold_bounty_multiplier}x Active
            </span>
          )}
          {booth.is_hidden_bounty && (
            <span className="inline-flex items-center gap-1 rounded-full border border-violet-400/40 bg-violet-500/15 px-2.5 py-0.5 text-[11px] font-bold text-violet-200">
              <Gift className="h-3 w-3" />
              Hidden Bounty Active
            </span>
          )}
        </div>

        <div className="flex items-center gap-2">
          {/* IndexedDB Offline Queue Badge */}
          {offlineStatus.badgeState === 'offline_queued' ? (
            <span className="inline-flex items-center gap-1.5 rounded-full border border-amber-500/40 bg-amber-500/15 px-3 py-1 text-xs font-semibold text-amber-200">
              <WifiOff className="h-3.5 w-3.5" />
              Offline — {offlineStatus.pendingCount} Scans Queued
            </span>
          ) : (
            <span className="inline-flex items-center gap-1.5 rounded-full border border-emerald-500/40 bg-emerald-500/10 px-3 py-1 text-xs font-semibold text-emerald-300">
              <CheckCircle2 className="h-3.5 w-3.5" />
              Synced
            </span>
          )}

          <button
            type="button"
            onClick={toggleSoundMute}
            className="rounded-xl border border-slate-700 bg-slate-800 p-2 text-slate-300 hover:text-white lg:p-1.5"
            title={soundMuted ? 'Unmute POS Chimes' : 'Mute POS Chimes'}
            aria-label={soundMuted ? 'Unmute POS Chimes' : 'Mute POS Chimes'}
          >
            {soundMuted ? <VolumeX className="h-4 w-4" /> : <Volume2 className="h-4 w-4" />}
          </button>
        </div>
      </div>

      {/* Terminal: fills the viewport on lg+, columns scroll internally */}
      <div
        ref={terminalRef}
        style={terminalHeight ? { height: terminalHeight } : undefined}
        className="grid gap-4 lg:grid-cols-12 lg:gap-3"
      >
        {/* LEFT: Catalog | Keypad workspace */}
        <section className="flex min-h-0 flex-col rounded-2xl border border-slate-800 bg-slate-900/90 p-3 shadow-xl lg:col-span-7">
          <div
            role="tablist"
            aria-label="POS input mode"
            className="grid shrink-0 grid-cols-2 gap-1 rounded-xl border border-slate-800 bg-slate-950 p-1"
          >
            <button
              type="button"
              role="tab"
              aria-selected={workspaceTab === 'catalog'}
              onClick={() => setWorkspaceTab('catalog')}
              className={`flex min-h-[36px] items-center justify-center gap-1.5 rounded-lg text-xs font-bold transition ${
                workspaceTab === 'catalog'
                  ? 'bg-emerald-600 text-white shadow'
                  : 'text-slate-400 hover:text-white'
              }`}
            >
              <LayoutGrid className="h-3.5 w-3.5" />
              Catalog ({activeCatalogItems.length})
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={workspaceTab === 'keypad'}
              onClick={() => setWorkspaceTab('keypad')}
              className={`flex min-h-[36px] items-center justify-center gap-1.5 rounded-lg text-xs font-bold transition ${
                workspaceTab === 'keypad'
                  ? 'bg-indigo-600 text-white shadow'
                  : 'text-slate-400 hover:text-white'
              }`}
            >
              <Keyboard className="h-3.5 w-3.5" />
              Keypad
              {keypadDraftIdr > 0 && (
                <span className="rounded bg-black/30 px-1.5 font-mono text-[10px]">
                  {formatIdr(keypadDraftIdr)}
                </span>
              )}
            </button>
          </div>

          {workspaceTab === 'catalog' ? (
            <div className="mt-2 min-h-0 flex-1 overflow-y-auto pr-1">
              {activeCatalogItems.length === 0 ? (
                <div className="flex h-full min-h-[160px] flex-col items-center justify-center rounded-xl border border-dashed border-slate-800 p-6 text-center text-xs text-slate-400">
                  <p>No active menu items yet.</p>
                  <p className="mt-1">
                    Add items in <strong>Booth Setup</strong>, or switch to{' '}
                    <button
                      type="button"
                      onClick={() => setWorkspaceTab('keypad')}
                      className="font-semibold text-indigo-300 hover:underline"
                    >
                      Keypad
                    </button>{' '}
                    for a custom amount.
                  </p>
                </div>
              ) : (
                <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 xl:grid-cols-4">
                  {activeCatalogItems.map((item) => {
                    const inCart = cartQuantityByItemId.get(item.id) ?? 0;
                    return (
                      <button
                        key={item.id}
                        type="button"
                        onClick={() => tapCatalogItem(item)}
                        className={`relative flex min-h-[64px] flex-col items-start justify-between rounded-xl border p-2.5 text-left transition active:scale-95 ${
                          inCart > 0
                            ? 'border-emerald-500/60 bg-emerald-500/10'
                            : 'border-slate-800 bg-slate-950/80 hover:border-emerald-500/50 hover:bg-slate-800'
                        }`}
                      >
                        <span className="line-clamp-2 pr-6 text-xs font-semibold text-white">
                          {item.item_name}
                        </span>
                        <span className="mt-1 font-mono text-xs font-bold text-emerald-300">
                          {formatIdr(item.price_idr)}
                        </span>
                        {inCart > 0 && (
                          <span className="absolute right-1.5 top-1.5 rounded-full bg-emerald-500 px-1.5 font-mono text-[10px] font-bold text-slate-950">
                            {inCart}
                          </span>
                        )}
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
              <div className="sticky top-0 z-10 shrink-0 rounded-xl border border-slate-800 bg-slate-950 px-3 py-2">
                <div className="flex items-center justify-between gap-2">
                  <span
                    className="text-[11px] font-semibold uppercase tracking-wider text-slate-400"
                    title="Typed amounts join the cart as their own line and never change items already in it."
                  >
                    Custom Amount (draft)
                  </span>
                  <button
                    type="button"
                    onClick={clearKeypadDraft}
                    disabled={keypadDraftIdr === 0}
                    className="rounded-md border border-slate-700 bg-slate-800 px-2 py-0.5 text-[11px] font-semibold text-slate-300 hover:bg-slate-700 disabled:opacity-40"
                  >
                    Clear (Esc)
                  </button>
                </div>
                <p className="font-mono text-2xl font-extrabold leading-tight tracking-tight text-white">
                  {formatIdr(keypadDraftIdr)}
                </p>
              </div>

              <div className="grid shrink-0 grid-cols-4 gap-1.5">
                {KEYPAD_QUICK_ADDS.map((val) => (
                  <button
                    key={val}
                    type="button"
                    onClick={() => addQuickAmountToDraft(val)}
                    className="rounded-lg border border-indigo-500/30 bg-indigo-500/10 py-1.5 text-[11px] font-bold text-indigo-200 transition hover:bg-indigo-500/20 active:scale-95"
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
                    className="flex min-h-[38px] items-center justify-center rounded-xl border border-slate-800 bg-slate-950 font-mono text-lg font-bold text-white transition hover:bg-slate-800 active:scale-95"
                  >
                    {key}
                  </button>
                ))}
                <button
                  type="button"
                  onClick={backspaceDigit}
                  className="flex min-h-[38px] items-center justify-center rounded-xl border border-slate-800 bg-slate-950 text-slate-300 transition hover:bg-slate-800 active:scale-95"
                  aria-label="Backspace digit"
                >
                  <Delete className="h-5 w-5" />
                </button>
              </div>

              <button
                type="button"
                onClick={commitKeypadDraft}
                disabled={keypadDraftIdr <= 0}
                className="flex min-h-[42px] shrink-0 items-center justify-center gap-2 rounded-xl bg-indigo-600 px-4 text-sm font-bold text-white transition hover:bg-indigo-500 disabled:cursor-not-allowed disabled:opacity-40"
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
          <div className="shrink-0 rounded-2xl border border-slate-800 bg-slate-900/90 p-2.5 shadow-xl">
            <div className="flex items-center gap-2">
              {selectedParticipant ? (
                <div className="min-w-0 flex-1 rounded-xl border border-slate-800 bg-slate-950/80 px-2.5 py-1">
                  <p className="truncate text-sm font-bold text-white">
                    <QrCode className="mr-1 inline h-3.5 w-3.5 text-emerald-400" />
                    {selectedParticipantUsername}{' '}
                    <span className="font-mono text-xs text-indigo-300">
                      ({selectedParticipant.qr_code})
                    </span>
                  </p>
                  {selectedBuyerGuardrail?.cooldownBlocked ? (
                    <p className="flex items-center gap-1 text-[11px] font-semibold text-rose-300">
                      <Clock className="h-3 w-3" />
                      Same-booth cooldown{' '}
                      <span className="font-mono">
                        {formatSecondsMmSs(selectedBuyerGuardrail.remainingCooldownSeconds)}
                      </span>
                    </p>
                  ) : (
                    <p className="flex flex-wrap items-center gap-1 text-[11px] text-emerald-300">
                      <CheckCircle2 className="h-3 w-3" />
                      Ready
                      {anomalyLabels.length > 0 && (
                        <span
                          className="inline-flex items-center gap-1 rounded bg-amber-500/20 px-1.5 font-semibold text-amber-200"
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
                  <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-500" />
                  <input
                    type="text"
                    value={manualQuery}
                    onChange={(e) => {
                      setManualQuery(e.target.value);
                      setLookupError(null);
                    }}
                    aria-label="Find buyer"
                    placeholder="Buyer: username or EV-XXXXXX..."
                    className="w-full rounded-xl border border-slate-700 bg-slate-950 py-2 pl-9 pr-3 text-xs text-white placeholder-slate-500 focus:border-emerald-500 focus:outline-none"
                  />
                  {/* Results overlay the cart instead of pushing it down */}
                  {searchCandidates.length > 0 && (
                    <div className="absolute left-0 right-0 top-full z-20 mt-1 divide-y divide-slate-800 rounded-xl border border-slate-700 bg-slate-950 shadow-2xl">
                      {searchCandidates.map((cand: EventParticipant) => (
                        <button
                          key={cand.id}
                          type="button"
                          onClick={() => void selectBuyerByCodeOrId(cand.qr_code)}
                          className="flex w-full items-center justify-between px-3.5 py-2 text-left text-xs hover:bg-slate-800"
                        >
                          <span className="font-semibold text-white">
                            {userNameMap.get(cand.user_id) ?? 'Attendee'}
                          </span>
                          <span className="font-mono font-bold text-indigo-300">
                            {cand.qr_code}
                          </span>
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              )}

              {scannerActive && (
                <button
                  type="button"
                  disabled={!torchSupported}
                  onClick={() => void handleToggleTorch()}
                  className={`inline-flex shrink-0 items-center gap-1 rounded-lg border px-2 py-1.5 text-xs font-semibold transition ${
                    torchOn
                      ? 'border-amber-400 bg-amber-500/20 text-amber-200'
                      : 'border-slate-700 bg-slate-800 text-slate-300 disabled:opacity-40'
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
                className={`inline-flex shrink-0 items-center gap-1.5 rounded-xl px-3 py-2 text-xs font-bold text-white transition ${
                  scannerActive ? 'bg-rose-600 hover:bg-rose-500' : 'bg-indigo-600 hover:bg-indigo-500'
                }`}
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
                  className="shrink-0 rounded-lg p-1.5 text-slate-400 hover:bg-slate-800 hover:text-white"
                  aria-label="Clear selected buyer"
                >
                  <X className="h-4 w-4" />
                </button>
              )}
            </div>

            {lookupError && <p className="mt-1 text-xs font-medium text-rose-300">{lookupError}</p>}
            {cameraError && (
              <div className="mt-2 rounded-xl border border-rose-500/40 bg-rose-500/15 px-3 py-2 text-xs text-rose-200">
                {cameraError}
              </div>
            )}
            {/* Live Camera Preview Mount */}
            {scannerActive && (
              <div className="mt-2 overflow-hidden rounded-xl border border-indigo-500/40 bg-black">
                <div id={scannerMountId} className="w-full" />
              </div>
            )}
          </div>

          {/* Cart Receipt: gets the remaining height (>= ~4 lines), lines scroll inside */}
          <div className="flex min-h-[260px] flex-1 flex-col rounded-2xl border border-slate-800 bg-slate-900/90 p-3 shadow-xl">
            <div className="flex shrink-0 items-center justify-between gap-2">
              <h3 className="flex items-center gap-2 text-sm font-bold text-white">
                <ShoppingCart className="h-4 w-4 text-emerald-400" />
                Cart Receipt
                <span className="text-xs font-semibold text-slate-400">
                  ({cartItemCount} {cartItemCount === 1 ? 'item' : 'items'})
                </span>
              </h3>
              <button
                type="button"
                onClick={clearCart}
                disabled={cart.length === 0}
                className="rounded-lg border border-slate-700 bg-slate-800 px-2.5 py-1 text-[11px] font-semibold text-slate-300 hover:bg-slate-700 disabled:opacity-40"
              >
                Clear Cart
              </button>
            </div>

            <ul aria-label="Cart lines" className="mt-2 min-h-0 flex-1 space-y-1 overflow-y-auto pr-2">
              {cart.length === 0 ? (
                <li className="flex h-full min-h-[80px] items-center justify-center rounded-xl border border-dashed border-slate-800 text-center text-xs text-slate-500">
                  Tap catalog items or add a custom amount.
                </li>
              ) : (
                cart.map((line) => {
                  const key = cartLineKey(line);
                  return (
                    <li
                      key={key}
                      className="flex items-center gap-2 rounded-lg border border-slate-800 bg-slate-950/70 px-2 py-1 text-xs"
                    >
                      <div className="min-w-0 flex-1">
                        <p className="truncate font-semibold leading-tight text-white">{line.item_name}</p>
                        <p className="font-mono text-[10px] leading-tight text-slate-400">
                          {formatIdr(line.unit_price_idr)}
                        </p>
                      </div>
                      <div className="flex shrink-0 items-center gap-1">
                        <button
                          type="button"
                          onClick={() => stepCartLine(key, -1)}
                          className="flex h-7 w-7 items-center justify-center rounded-lg border border-slate-700 bg-slate-800 text-slate-200 hover:bg-slate-700"
                          aria-label={`Remove one ${line.item_name}`}
                        >
                          <Minus className="h-3.5 w-3.5" />
                        </button>
                        <span className="w-7 text-center font-mono text-sm font-bold text-white">
                          {line.quantity}
                        </span>
                        <button
                          type="button"
                          onClick={() => stepCartLine(key, +1)}
                          className="flex h-7 w-7 items-center justify-center rounded-lg border border-slate-700 bg-slate-800 text-slate-200 hover:bg-slate-700"
                          aria-label={`Add one ${line.item_name}`}
                        >
                          <Plus className="h-3.5 w-3.5" />
                        </button>
                      </div>
                      <span className="w-24 shrink-0 text-right font-mono font-bold text-emerald-300">
                        {formatIdr(line.unit_price_idr * line.quantity)}
                      </span>
                    </li>
                  );
                })
              )}
            </ul>

            <div className="mt-2 flex shrink-0 items-end justify-between gap-2 border-t border-slate-800 pt-2">
              <div className="text-[11px]">
                <p className="font-semibold uppercase tracking-wider text-slate-400">Total</p>
                {cartTotal === 0 ? null : cartTotal >= event.min_stamp_spend_idr ? (
                  <p className="inline-flex items-center gap-1 font-semibold text-emerald-300">
                    <CheckCircle2 className="h-3 w-3" />
                    Booth stamp
                  </p>
                ) : (
                  <p className="text-slate-400">
                    +{formatIdr(event.min_stamp_spend_idr - cartTotal)} for a stamp
                  </p>
                )}
              </div>
              <span className="font-mono text-2xl font-extrabold text-white">
                {formatIdr(cartTotal)}
              </span>
            </div>
          </div>

          {/* Tender: QRIS | Cash, kembalian beside the toggle, bills in one row */}
          <div className="shrink-0 rounded-2xl border border-slate-800 bg-slate-900/90 p-2 shadow-xl">
            <div className="flex items-center gap-2">
              <div className="grid w-44 shrink-0 grid-cols-2 gap-1 rounded-xl border border-slate-800 bg-slate-950 p-1">
                <button
                  type="button"
                  aria-pressed={tenderMethod === 'qris'}
                  onClick={() => setTenderMethod('qris')}
                  className={`flex min-h-[30px] items-center justify-center gap-1.5 rounded-lg text-xs font-bold transition ${
                    tenderMethod === 'qris' ? 'bg-sky-600 text-white' : 'text-slate-400 hover:text-white'
                  }`}
                >
                  <Smartphone className="h-3.5 w-3.5" />
                  QRIS
                </button>
                <button
                  type="button"
                  aria-pressed={tenderMethod === 'cash'}
                  onClick={() => setTenderMethod('cash')}
                  className={`flex min-h-[30px] items-center justify-center gap-1.5 rounded-lg text-xs font-bold transition ${
                    tenderMethod === 'cash' ? 'bg-amber-500 text-slate-950' : 'text-slate-400 hover:text-white'
                  }`}
                >
                  <Banknote className="h-3.5 w-3.5" />
                  Cash
                </button>
              </div>
              <div className="flex min-w-0 flex-1 items-center justify-between gap-2 rounded-lg bg-slate-950/70 px-2.5 py-1.5 text-xs">
                {tenderMethod === 'qris' ? (
                  <span className="truncate text-slate-400">Buyer scans QRIS, you confirm payment.</span>
                ) : cartTotal === 0 ? (
                  <span className="truncate text-slate-500">Exact cash (or pick bill)</span>
                ) : cashSelection.kind === 'exact' ? (
                  <>
                    <span className="truncate font-semibold text-amber-200">Uang pas</span>
                    <span className="truncate text-[11px] text-slate-400">no change · or pick bill</span>
                  </>
                ) : cashChange.shortIdr > 0 ? (
                  <>
                    <span className="font-semibold text-rose-300">Kurang</span>
                    <span className="font-mono font-extrabold text-rose-300">
                      {formatIdr(cashChange.shortIdr)}
                    </span>
                  </>
                ) : (
                  <>
                    <span className="font-semibold text-amber-200">Kembalian</span>
                    <span className="font-mono text-sm font-extrabold text-amber-300">
                      {formatIdr(cashChange.changeIdr)}
                    </span>
                  </>
                )}
              </div>
            </div>

            {tenderMethod === 'cash' && cartTotal > 0 && (
              // Uang Pas + 2 round-ups on laptops (3 on wide screens), and an
              // "Other" field wide enough for "Rp 1.000.000".
              <div className="mt-1.5 grid grid-cols-[repeat(3,minmax(0,1fr))_minmax(8rem,1.35fr)] gap-1.5 2xl:grid-cols-[repeat(4,minmax(0,1fr))_minmax(8rem,1.35fr)]">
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
                      className={`truncate rounded-lg border px-1 py-1.5 text-[11px] font-bold transition ${
                        index === 3 ? 'hidden 2xl:block' : ''
                      } ${
                        active
                          ? 'border-amber-400 bg-amber-500/20 text-amber-200'
                          : 'border-slate-700 bg-slate-950 text-slate-200 hover:bg-slate-800'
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
                  className={`min-w-0 bg-slate-950 ${
                    cashSelection.kind === 'other' ? 'border-amber-400' : ''
                  }`}
                  inputClassName="py-1.5 text-[11px]"
                />
              </div>
            )}
          </div>

          {/* Primary Charge Button */}
          <button
            type="button"
            disabled={!canCharge}
            onClick={requestCheckout}
            className="sticky bottom-0 z-10 flex min-h-[48px] w-full shrink-0 items-center justify-center gap-2 rounded-xl bg-gradient-to-r from-emerald-600 to-indigo-600 px-4 py-2.5 text-sm font-extrabold text-white shadow-lg shadow-emerald-500/20 transition hover:from-emerald-500 hover:to-indigo-500 disabled:cursor-not-allowed disabled:opacity-45"
          >
            {checkoutBusy
              ? 'Processing...'
              : !selectedParticipant
                ? 'Scan or Select Buyer to Charge'
                : cartTotal === 0
                  ? 'Add Items to Charge'
                  : isCashShort
                    ? 'Cash received is short'
                    : `Charge ${formatIdr(cartTotal)} • ${tenderMethod === 'cash' ? 'Cash' : 'QRIS'}`}
          </button>
        </section>
      </div>

      {/* Live Booth Order Feed (with PIN-Protected Voids) - below the terminal */}
      <div className="mt-6 rounded-2xl border border-slate-800 bg-slate-900/90 p-5 shadow-xl">
        <div className="flex items-center justify-between gap-2">
          <h3 className="text-sm font-bold uppercase tracking-wider text-slate-300">
            Booth Live Order Feed ({boothTransactions.length - boothVoidedCount} orders
            {boothVoidedCount > 0 ? ` · ${boothVoidedCount} voided` : ''})
          </h3>
          <span className="inline-flex items-center gap-1 text-[11px] text-slate-400">
            <Lock className="h-3 w-3" />
            Voids require Organizer PIN
          </span>
        </div>

        <div className="mt-3 max-h-80 space-y-2 overflow-y-auto pr-1">
          {boothTransactions.length === 0 ? (
            <p className="py-6 text-center text-xs text-slate-500">
              No orders recorded at this booth yet.
            </p>
          ) : (
            boothTransactions.slice(0, 20).map((tx) => {
              const part = eventParticipants.find((p) => p.id === tx.participant_id);
              const buyerLabel = part
                ? userNameMap.get(part.user_id) ?? part.qr_code
                : 'Buyer';
              const isVoided = tx.status === 'voided';

              return (
                <div
                  key={tx.id}
                  className={`flex items-center justify-between gap-3 rounded-xl border px-3.5 py-2.5 text-xs ${
                    isVoided
                      ? 'border-slate-800/60 bg-slate-950/30 opacity-55'
                      : 'border-slate-800 bg-slate-950/75'
                  }`}
                >
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span
                        className={`font-bold ${
                          isVoided ? 'line-through text-slate-400' : 'text-white'
                        }`}
                      >
                        {buyerLabel}
                      </span>
                      {part && (
                        <span className="font-mono text-[10px] text-slate-400">
                          {part.qr_code}
                        </span>
                      )}
                      {tx.multiplier_applied > 1 && !isVoided && (
                        <span className="rounded bg-amber-500/20 px-1.5 py-0.5 text-[10px] font-bold text-amber-300">
                          {tx.multiplier_applied}x
                        </span>
                      )}
                      {tx.hit_hidden_bounty && !isVoided && (
                        <span className="rounded bg-violet-500/20 px-1.5 py-0.5 text-[10px] font-bold text-violet-300">
                          Bounty
                        </span>
                      )}
                      {tx.is_flagged && (
                        <span
                          className="inline-flex items-center gap-0.5 rounded bg-rose-500/20 px-1.5 py-0.5 text-[10px] font-bold text-rose-300"
                          title={tx.flag_reason ?? 'Flagged anomaly'}
                        >
                          <ShieldAlert className="h-3 w-3" />
                          Flagged
                        </span>
                      )}
                    </div>
                    <p className="mt-0.5 text-[11px] text-slate-400">
                      {formatEventClock(tx.created_at)} {EVENT_TIME_ZONE_LABEL}
                      {isVoided && ' • VOIDED'}
                    </p>
                    <TransactionItemsList
                      items={tx.items}
                      voided={isVoided}
                      className="mt-1"
                    />
                  </div>

                  <div className="flex items-center gap-2.5 shrink-0">
                    <span
                      className={`font-mono text-sm font-extrabold ${
                        isVoided ? 'line-through text-slate-500' : 'text-emerald-300'
                      }`}
                    >
                      {formatIdr(tx.actual_amount_idr)}
                    </span>

                    {!isVoided && (
                      <button
                        type="button"
                        onClick={() => {
                          setVoidTargetTx(tx);
                          setVoidPinInput('');
                          setVoidError(null);
                        }}
                        className="inline-flex items-center gap-1 rounded-lg border border-rose-500/35 bg-rose-500/10 px-2 py-1 text-[11px] font-semibold text-rose-300 hover:bg-rose-500/25"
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

      {/* Charge confirmation: "Awaiting QRIS Payment" or cash high-value check */}
      {confirmStep && selectedParticipant && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/85 p-4 backdrop-blur-sm"
          role="dialog"
          aria-modal="true"
          aria-labelledby="charge-confirm-title"
        >
          <div
            className={`w-full max-w-sm rounded-2xl border bg-slate-900 p-5 shadow-2xl ${
              confirmStep === 'qris' ? 'border-sky-400/50' : 'border-amber-400/50'
            }`}
          >
            <div
              className={`flex items-center gap-2 ${
                confirmStep === 'qris' ? 'text-sky-300' : 'text-amber-300'
              }`}
            >
              {confirmStep === 'qris' ? (
                <Smartphone className="h-5 w-5" />
              ) : (
                <AlertTriangle className="h-5 w-5" />
              )}
              <h3 id="charge-confirm-title" className="flex-1 text-base font-bold text-white">
                {confirmStep === 'qris' ? 'Awaiting QRIS Payment' : 'Confirm Large Charge'}
              </h3>
              <button
                type="button"
                onClick={() => setConfirmStep(null)}
                className="rounded-lg p-1 text-slate-400 hover:bg-slate-800 hover:text-white"
                aria-label="Back to cart"
                title="Back to cart (Esc)"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <p className="mt-1.5 text-xs text-slate-300">
              {confirmStep === 'qris' ? (
                <>
                  Ask <strong>{selectedParticipantUsername}</strong> to scan and pay the exact
                  amount. Confirm only after the payment shows as received.
                </>
              ) : (
                <>
                  This sale is at or above {formatIdr(HIGH_VALUE_CONFIRM_IDR)}. Check the cart with{' '}
                  <strong>{selectedParticipantUsername}</strong> before charging.
                </>
              )}
            </p>

            <p
              className={`mt-3 text-center font-mono text-3xl font-extrabold ${
                confirmStep === 'qris' ? 'text-sky-200' : 'text-amber-300'
              }`}
            >
              {formatIdr(cartTotal)}
            </p>

            {confirmStep === 'qris' &&
              (qrisImageUrl ? (
                <img
                  src={qrisImageUrl}
                  alt={`${booth.brand_name} QRIS code`}
                  className="mx-auto mt-3 max-h-56 rounded-xl bg-white p-2"
                />
              ) : (
                <p className="mt-2 text-center text-[11px] text-slate-500">
                  Show your QRIS standee. Add a QRIS image in Booth Setup to display it here.
                </p>
              ))}

            <ul className="mt-3 max-h-36 space-y-0.5 overflow-y-auto rounded-xl border border-slate-800 bg-slate-950/60 p-2.5 text-[11px] text-slate-300">
              {cart.map((line) => (
                <li key={cartLineKey(line)} className="flex items-baseline justify-between gap-3">
                  <span className="min-w-0 truncate">
                    <span className="font-semibold">{line.quantity}&times;</span> {line.item_name}
                  </span>
                  <span className="shrink-0 font-mono">
                    {formatIdr(line.unit_price_idr * line.quantity)}
                  </span>
                </li>
              ))}
            </ul>

            {confirmStep === 'qris' && requiresHighValueConfirmation(cartTotal) && (
              <p className="mt-2 rounded-lg bg-amber-500/15 px-2.5 py-1.5 text-[11px] font-semibold text-amber-200">
                Large sale (≥ {formatIdr(HIGH_VALUE_CONFIRM_IDR)}): double-check the amount received.
              </p>
            )}
            {anomalyLabels.length > 0 && (
              <p className="mt-2 rounded-lg bg-amber-500/15 px-2.5 py-1.5 text-[11px] font-semibold text-amber-200">
                Will be flagged for organizer review: {anomalyLabels.join(' · ')}
              </p>
            )}

            <div className="mt-4 flex flex-wrap items-center justify-end gap-2">
              {/* Back keeps the current tender (e.g. to add a forgotten item). */}
              <button
                type="button"
                onClick={() => setConfirmStep(null)}
                className="rounded-xl border border-slate-700 px-3.5 py-2 text-xs font-semibold text-slate-300 hover:bg-slate-800"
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
                  className="inline-flex items-center gap-1 rounded-xl border border-amber-500/40 px-3.5 py-2 text-xs font-semibold text-amber-200 hover:bg-amber-500/10"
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
                className={`rounded-xl px-4 py-2 text-xs font-bold disabled:opacity-60 ${
                  confirmStep === 'qris'
                    ? 'bg-sky-500 text-slate-950 hover:bg-sky-400'
                    : 'bg-amber-500 text-slate-950 hover:bg-amber-400'
                }`}
              >
                {confirmStep === 'qris' ? 'Confirm QRIS Paid' : `Charge ${formatIdr(cartTotal)}`}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Hourly Hidden Bounty Celebratory Alert Modal */}
      {hiddenBountyAlert && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/85 p-4 backdrop-blur-sm"
          role="dialog"
          aria-modal="true"
        >
          <div className="w-full max-w-md rounded-2xl border-2 border-amber-400 bg-gradient-to-br from-amber-950/80 via-slate-900 to-violet-950/80 p-6 text-center shadow-2xl">
            <div className="mx-auto flex h-14 w-14 items-center justify-center rounded-2xl bg-amber-500/20 text-amber-300 ring-2 ring-amber-400/50">
              <Award className="h-8 w-8" />
            </div>
            <h3 className="mt-3 text-xl font-extrabold text-amber-300">
              HOURLY HIDDEN BOUNTY HIT!
            </h3>
            <p className="mt-2 text-sm text-white">
              <strong>{hiddenBountyAlert.buyerName}</strong> triggered this booth&apos;s secret
              hourly bounty!
            </p>
            <div className="mt-4 rounded-xl border border-amber-400/40 bg-slate-950/70 p-3.5 text-xs text-amber-100">
              <p className="font-bold">Cashier Action:</p>
              <p className="mt-1">
                Award a surprise physical prize at the counter!{' '}
                {hiddenBountyAlert.bonusIdr > 0 && (
                  <>
                    A flat <strong>+{formatIdr(hiddenBountyAlert.bonusIdr)}</strong> bonus was
                    also added to their Leaderboard IDR.
                  </>
                )}
              </p>
            </div>
            <button
              type="button"
              onClick={() => setHiddenBountyAlert(null)}
              className="mt-5 w-full rounded-xl bg-amber-500 px-4 py-2.5 text-sm font-bold text-slate-950 hover:bg-amber-400"
            >
              Awesome — Prize Awarded!
            </button>
          </div>
        </div>
      )}

      {/* Organizer Admin PIN Void Confirmation Modal */}
      {voidTargetTx && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/85 p-4 backdrop-blur-sm"
          role="dialog"
          aria-modal="true"
        >
          <div className="w-full max-w-sm rounded-2xl border border-rose-500/40 bg-slate-900 p-6 shadow-2xl">
            <div className="flex items-center gap-2 text-rose-300">
              <AlertOctagon className="h-5 w-5" />
              <h3 className="text-base font-bold text-white">PIN-Protected Void</h3>
            </div>
            <p className="mt-2 text-xs text-slate-300">
              Voiding <strong>{formatIdr(voidTargetTx.actual_amount_idr)}</strong> automatically
              deducts Dual-IDR totals and reverses any stamp unlocked solely by this order.
              The receipt lines below are kept for the audit trail.
            </p>
            <TransactionItemsList
              items={voidTargetTx.items}
              showTotal
              className="mt-3 rounded-xl border border-slate-800 bg-slate-950/60 p-2.5"
            />

            {voidError && (
              <div className="mt-3 rounded-xl border border-rose-500/40 bg-rose-500/15 px-3 py-2 text-xs text-rose-200">
                {voidError}
              </div>
            )}

            <form onSubmit={handleConfirmVoid} className="mt-4 space-y-3">
              <div>
                <label
                  htmlFor="void-admin-pin"
                  className="mb-1 block text-xs font-semibold uppercase tracking-wider text-slate-400"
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
                  placeholder="Enter Admin PIN (Demo: 123456)"
                  className="w-full rounded-xl border border-slate-700 bg-slate-950 px-3.5 py-2.5 font-mono text-sm text-white focus:border-rose-500 focus:outline-none"
                />
              </div>

              <div className="flex items-center justify-end gap-2 pt-1">
                <button
                  type="button"
                  onClick={() => setVoidTargetTx(null)}
                  className="rounded-xl border border-slate-700 px-3.5 py-2 text-xs font-semibold text-slate-300 hover:bg-slate-800"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={voidBusy}
                  className="rounded-xl bg-rose-600 px-4 py-2 text-xs font-bold text-white hover:bg-rose-500 disabled:opacity-60"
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
