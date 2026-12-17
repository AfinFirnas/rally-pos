import { DEMO_SEED_DATA, USER_IDS } from '../db/seed';
import {
  calculateDualIdrCheckout,
  cartTotalIdr,
  computeLeaderboardStanding,
  countTotalBuyers,
  CUSTOM_AMOUNT_ITEM_NAME,
  evaluateVoidReversal,
  formatIdr,
  generateCryptographicQrCode,
  validateAntiFraudAndCooldown,
  withTotalBuyers,
} from '../lib/ledgerEngine';
import { normalizeQrisInput, parseQris } from '../lib/qris';
import {
  CLAIM_EXPIRED_MESSAGE,
  CLAIM_NOT_FOUND_MESSAGE,
  CLAIM_TAKEN_MESSAGE,
  CLAIM_TTL_SECONDS,
  CLAIM_VOIDED_MESSAGE,
  NOT_WALK_UP_MESSAGE,
  UNCLAIMED_LABEL,
  WALK_UP_LABEL,
  checkInRequiredMessage,
} from '../lib/walkUp';
import { publishLiveEvent } from '../lib/liveEventBus';
import {
  leaderboardAvatar,
  leaderboardHandle,
  normalizeDisplayName,
  DISPLAY_NAME_TAKEN,
  localDisplayNameAvailability,
  type DisplayNameAvailability,
} from '../lib/accountSettings';
import {
  MEETUP_DURATION_DEFAULT_MINUTES,
  canCloseMeetup,
  clampMeetupDuration,
  computeMeetupExpiresAt,
  getMeetupStatus,
} from '../lib/meetupTimers';
import { isAcceptableSquareImageUrl } from '../lib/squareImage';
import {
  normalizeEventSchedule,
  type EventSchedule,
  type EventScheduleInput,
} from '../lib/eventSchedule';
import { isServerSetupMessage, toUserFacingMessage } from '../lib/userFacingError';
import { SseParser, toLiveEvent, type LiveEvent } from '../lib/liveEvents';
import {
  demoVoidPinLimiter,
  INVALID_VOID_PIN_MESSAGE,
  voidPinLockedMessage,
  voidPinMatches,
} from '../lib/voidPinGuard';
import { buildBoothMap, findUserBrands, isOrganizerOwnedBooth, upsertById } from '../lib/booths';
import {
  isLegacyDemoDataset,
  isPrePhase2DemoDataset,
  migrateLegacyDemoDataset,
  migratePhase2DemoDataset,
  type Phase1Dataset,
} from '../lib/demoMigration';
import {
  BUYER,
  grantRole,
  isMerchant,
  isOrganizer,
  MERCHANT,
  STAFF,
  TICKET_CLAIMABLE_ROLES,
  toApiUser,
  toUserRecord,
} from '../lib/roles';
import {
  decideAllowed,
  defaultConfigView,
  EXTERNAL_TICKET_TAKEN_MESSAGE,
  hasRecentAllowedScan,
  httpStatusFor,
  KYUUCON_DEFAULT_ENDPOINT,
  loadDemoTicketingStore,
  maskTicketCode,
  mockLookup,
  normalizeTicketCode,
  notLinkedVerification,
  PROVIDER_LABELS,
  resetDemoTicketingStore,
  saveDemoTicketingStore,
  TICKET_NOT_LINKED_MESSAGE,
  toVerification,
  type EventTicketingStatus,
  type LookupResult,
  type TicketingConfigInput,
  type TicketingConfigView,
  type TicketingLogEntry,
  type TicketingTestResult,
  type TicketTriggerSource,
  type TicketVerification,
} from '../lib/ticketVerification';
import {
  deductStock,
  OUT_OF_STOCK_CODE,
  outOfStockMessage,
  restoreStock,
  type OutOfStockInfo,
} from '../lib/itemStock';
import {
  emailForNewKyuuconAccount,
  encodeDemoOnboardingToken,
  KYUUCON_PASSWORD_SENTINEL,
  readOnboardingClaims,
  resolveDemoKyuuconAccount,
  type DemoKyuuconAccount,
  type KyuuconSsoConfig,
} from '../lib/kyuuconSso';
import { DEFAULT_MEETUP_LOCATIONS } from '../types/types';
import type {
  ChatMessageType,
  ChatSenderRole,
  CheckoutItemInput,
  ClientDataset,
  DemoSeedDataset,
  Event,
  EventChatMessage,
  EventParticipant,
  LeaderboardEntry,
  Stamp,
  Tenant,
  TenantEvent,
  TenantItem,
  TicketRoleType,
  TicketUid,
  Transaction,
  TransactionItem,
  User,
  UserRecord,
  UserTypeCode,
  ViewMode,
} from '../types/types';

// ============================================================================
// CONFIGURATION & CONSTANTS
// ============================================================================

const RAW_API_BASE_URL = (import.meta.env?.VITE_API_BASE_URL as string | undefined) ?? '';
export const API_BASE_URL = RAW_API_BASE_URL.trim().replace(/\/+$/, '');
export const isRemoteApiConfigured = Boolean(API_BASE_URL);

const AUTH_TOKEN_KEY = 'rallypos_auth_token_v1';
export const DEMO_STORE_KEY = 'rallypos_demo_dataset_v1';
const DEMO_SESSION_USER_ID_KEY = 'rallypos_demo_session_user_id_v1';
const TICKET_ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';

export type DemoPresetRole = 'fresh_buyer' | 'active_buyer' | 'merchant' | 'admin';

export class ApiHttpError extends Error {
  public readonly status: number;

  /** Phase 13: set on a 409 out-of-stock checkout (which item, how many left). */
  public readonly stock?: OutOfStockInfo;

  constructor(message: string, status: number, stock?: OutOfStockInfo) {
    super(message);
    this.name = 'ApiHttpError';
    this.status = status;
    if (stock) this.stock = stock;
  }
}

/** Phase 13: the sale was rejected because an item is sold out / short. */
export function isOutOfStockError(err: unknown): err is ApiHttpError & { stock: OutOfStockInfo } {
  return err instanceof ApiHttpError && err.status === 409 && err.stock?.code === OUT_OF_STOCK_CODE;
}

// ============================================================================
// API PAYLOAD & RESPONSE CONTRACTS
// ============================================================================

export interface AuthResponse {
  token: string;
  user: User;
}

/** Phase 15 Demo Mode: the simulated KYUUCON modal's outcome. */
export type DemoKyuuconSignInResult =
  | { kind: 'session'; auth: AuthResponse; linked: boolean }
  | { kind: 'onboarding'; onboardingToken: string };

export interface EventsBootstrapResponse {
  events: Event[];
  participants: EventParticipant[];
  tenants: Tenant[];
  tenant_events: TenantEvent[];
  tenant_items: TenantItem[];
  stamps: Stamp[];
  transactions: Transaction[];
  ticket_uids: TicketUid[];
  meetups: EventChatMessage[];
  users: User[];
}

const SCHEDULE_KEYS = ['start_date', 'end_date', 'event_time', 'venue_location'] as const;

/**
 * Demo stores saved before migration 008 lack schedule fields: seeded events
 * get the seed's values (like the migration's backfill), others stay unset.
 */
function backfillDemoEventSchedule(event: Event): Event {
  const seedEvent = DEMO_SEED_DATA.events.find((e) => e.id === event.id);
  if (!seedEvent) return event;
  const next = { ...event };
  for (const key of SCHEDULE_KEYS) {
    if (next[key] === undefined) next[key] = seedEvent[key] ?? null;
  }
  return next;
}

function normalizeEventMeetupLocations(event: Event): Event {
  // Servers before migration 008 omit the schedule fields: treat as unset.
  const schedule = Object.fromEntries(
    SCHEDULE_KEYS.map((key) => [key, event[key] ?? null])
  ) as Pick<Event, (typeof SCHEDULE_KEYS)[number]>;
  return {
    ...event,
    ...schedule,
    meetup_locations: Array.isArray(event.meetup_locations)
      ? event.meetup_locations
      : [...DEFAULT_MEETUP_LOCATIONS],
  };
}

function normalizeTransaction(tx: Transaction): Transaction {
  return { ...tx, items: Array.isArray(tx.items) ? tx.items : [] };
}

export const CHECKOUT_FOREIGN_ITEMS_MESSAGE = "Checkout items must come from this booth's own menu.";
export const CHECKOUT_ZERO_TOTAL_MESSAGE = 'Checkout total must be greater than zero.';

export function visitorQrNotRegisteredMessage(normalizedQr: string): string {
  return `Visitor QR "${normalizedQr}" is not registered in this event.`;
}

/**
 * Demo Mode mirror of backend price_checkout_lines(): catalog lines always take
 * the current menu price and name (client prices/totals are ignored), ad-hoc
 * lines keep the typed amount, and a keypad-only sale becomes one
 * "Custom Amount" line.
 */
export function priceCheckoutLines(
  lines: readonly CheckoutItemInput[],
  menu: readonly TenantItem[],
  brandId: string,
  keypadAmountIdr: number
): { lines: CheckoutItemInput[]; totalIdr: number } {
  let priced: CheckoutItemInput[];
  if (lines.length === 0) {
    priced = [
      { tenant_item_id: null, item_name: CUSTOM_AMOUNT_ITEM_NAME, unit_price_idr: keypadAmountIdr, quantity: 1 },
    ];
  } else {
    priced = lines.map((line) => {
      if (!line.tenant_item_id) {
        return { ...line, item_name: line.item_name.trim() || CUSTOM_AMOUNT_ITEM_NAME };
      }
      const item = menu.find((i) => i.id.toLowerCase() === line.tenant_item_id!.toLowerCase());
      if (!item || item.tenant_id !== brandId) {
        throw new ApiHttpError(CHECKOUT_FOREIGN_ITEMS_MESSAGE, 422);
      }
      return {
        tenant_item_id: item.id,
        item_name: item.item_name,
        unit_price_idr: item.price_idr,
        quantity: line.quantity,
      };
    });
  }
  const totalIdr = cartTotalIdr(priced);
  if (totalIdr <= 0) {
    throw new ApiHttpError(CHECKOUT_ZERO_TOTAL_MESSAGE, 422);
  }
  return { lines: priced, totalIdr };
}

/** Demo Mode mirror of the backend 422 for a negative / non-integer stock. */
function assertValidStock(stockQty: number | null | undefined): void {
  if (stockQty === undefined || stockQty === null) return;
  if (!Number.isSafeInteger(stockQty) || stockQty < 0) {
    throw new ApiHttpError('Stock must be a whole number of 0 or more.', 422);
  }
}

/** Demo Mode mirror of backend deduct_stock(): throws the same 409. */
function demoDeductStock(
  menu: readonly TenantItem[],
  lines: readonly CheckoutItemInput[]
): { menu: TenantItem[]; touched: TenantItem[] } {
  const res = deductStock(menu, lines);
  if (!res.ok) {
    throw new ApiHttpError(
      outOfStockMessage(res.error.item_name, res.error.available_qty),
      409,
      res.error
    );
  }
  return res;
}

/** Immutable receipt lines for a Demo Mode checkout (lines already server-priced). */
function toTransactionItems(
  transactionId: string,
  pricedLines: readonly CheckoutItemInput[],
  createdAt: string
): TransactionItem[] {
  return pricedLines.map((line) => ({
    id: createUuid(),
    transaction_id: transactionId,
    tenant_item_id: line.tenant_item_id ?? null,
    item_name_snapshot: line.item_name,
    unit_price_idr: line.unit_price_idr,
    quantity: line.quantity,
    subtotal_idr: line.unit_price_idr * line.quantity,
    created_at: createdAt,
  }));
}

function boothNumberTakenMessage(boothNumber: string): string {
  return `Booth number "${boothNumber}" is already taken at this event. Choose a different booth number.`;
}

/**
 * Merchant tickets register this event's booth for the caller's global brand.
 * Returning merchants reuse their brand + menu; brand_name / brand_description
 * only create a brand when they have none. tenant_id picks one of several brands.
 */
export interface CheckInRequest {
  uid_code: string;
  booth_number?: string;
  tenant_id?: string;
  brand_name?: string;
  brand_description?: string;
}

export interface CheckInResponse {
  event: Event;
  role_type: UserTypeCode;
  participant: EventParticipant;
  tenant: Tenant | null;
  tenant_event: TenantEvent | null;
  is_new_brand: boolean;
  check_in_stamp: Stamp;
  ticket_uid?: TicketUid;
  user?: User;
  is_new_join: boolean;
  /** Phase 12: set when the visitor checked in with an external ticket code. */
  ticket_verification?: TicketVerification | null;
}

export type LinkBoothRequest = CheckInRequest;

/** GET /api/events/{id}/participants/lookup: POS pass scan. */
export interface ParticipantLookupResponse {
  participant: EventParticipant;
  username: string;
  /** null when the event does not verify tickets. */
  ticket_verification: TicketVerification | null;
}

/**
 * Phase 11: one-time, account-level Tenant brand (POST /api/tenants). No event,
 * booth number or ticket code: booths are added per event with linkBooth().
 */
export interface CreateTenantProfileRequest {
  brand_name: string;
  description?: string;
  /** Static EMVCo QRIS string (validated CRC-16); omit to add it later in Booth Setup. */
  qris_payload?: string;
  /** Instagram / X handle or portfolio link. */
  social_handle?: string;
}

export interface TenantProfileResponse {
  user: User;
  tenant: Tenant;
}

export const SOCIAL_HANDLE_MAX_LENGTH = 120;

/** Collapse whitespace; blank = not set. Mirrors backend normalize_social_handle. */
export function normalizeSocialHandle(raw: string | null | undefined): string | null {
  const value = (raw ?? '').split(/\s+/).filter(Boolean).join(' ');
  if (!value) return null;
  if (value.length > SOCIAL_HANDLE_MAX_LENGTH) {
    throw new ApiHttpError(
      `Social / portfolio handle must be at most ${SOCIAL_HANDLE_MAX_LENGTH} characters.`,
      422
    );
  }
  return value;
}

export function alreadyHasBoothMessage(boothNumber: string, eventName: string): string {
  return `You already have booth ${boothNumber} at ${eventName}. Open the Event Hub to manage it.`;
}

export interface LinkBoothResponse {
  user: User;
  tenant: Tenant;
  tenant_event: TenantEvent;
  is_new_brand: boolean;
  participant: EventParticipant;
  check_in_stamp: Stamp;
  ticket_uid?: TicketUid;
}

export interface UpdateBoothProfileRequest {
  brand_name?: string;
  description?: string;
  default_stamp_image_url?: string | null;
  booth_number?: string;
  stamp_image_url?: string | null;
  /** Brand-level static EMVCo QRIS string; "" / null removes it. */
  qris_payload?: string | null;
  /** Brand-level social / portfolio handle; "" / null removes it. */
  social_handle?: string | null;
}

export interface BoothEnvelope {
  tenant: Tenant;
  tenant_event: TenantEvent;
}

export interface PosCheckoutRequest {
  client_tx_id: string;
  event_id: string;
  tenant_event_id: string;
  /** Omitted / null / blank = walk-up sale (response carries a claim_token). */
  buyer_qr_code?: string | null;
  actual_amount_idr: number;
  /** Keranjang lines; must add up to actual_amount_idr. Empty/null = "Custom Amount". */
  items: CheckoutItemInput[] | null;
}

export interface PosCheckoutResponse {
  transaction: Transaction;
  /** null for a walk-up sale. */
  participant: EventParticipant | null;
  tenant_event: TenantEvent;
  unlocked_stamp: Stamp | null;
  hidden_bounty_triggered: boolean;
  hidden_bounty_bonus_idr: number;
  /** Walk-up sales only: Claim Receipt QR secret and its expiry. */
  claim_token?: string | null;
  claim_expires_at?: string | null;
  /** Phase 13: current stock of this receipt's catalog items (live tile sync). */
  stock_items?: TenantItem[];
}

export interface ClaimOrderResponse {
  transaction: Transaction;
  participant: EventParticipant;
  event_id: string;
  event_name: string;
  tenant_event_id: string;
  booth_number: string;
  brand_name: string;
  unlocked_stamp: Stamp | null;
  already_had_stamp: boolean;
  stamp_min_spend_idr: number;
  hidden_bounty_triggered: boolean;
  hidden_bounty_bonus_idr: number;
  /** false when the same visitor re-opens a receipt they already claimed. */
  newly_claimed: boolean;
  /** Phase 12: the fresh ticket lookup done before the claim. */
  ticket_verification?: TicketVerification | null;
}

export interface RevokeClaimResponse {
  transaction: Transaction;
  tenant_event: TenantEvent;
  claim_token: string;
  claim_expires_at: string;
  participant: EventParticipant | null;
  reversed_stamp_id: string | null;
}

export interface PosCheckoutOptions {
  /**
   * Stable per checkout attempt (reused on retries of the same sale). The
   * backend replays the stored response for a repeated key instead of
   * creating a second order.
   */
  idempotencyKey?: string;
}

export interface LedgerEntry {
  transaction: Transaction;
  event_name: string;
  booth_number: string;
  brand_name: string;
  visitor_username: string;
  visitor_qr: string;
  /** Unclaimed walk-up sale ("Walk-Up" / "Unclaimed"). */
  is_walk_up?: boolean;
}

export type LedgerStatusFilter = 'all' | 'completed' | 'voided' | 'flagged';

export interface LedgerQuery {
  eventId?: string | null;
  status?: LedgerStatusFilter;
  q?: string;
  limit?: number;
  cursor?: string | null;
}

export interface LedgerPageResponse {
  entries: LedgerEntry[];
  total_count: number;
  has_more: boolean;
  next_cursor: string | null;
  limit: number;
}

export const LEDGER_DEFAULT_LIMIT = 25;
export const INVALID_LEDGER_CURSOR_MESSAGE = 'Invalid ledger cursor. Reload the ledger from the first page.';

export interface PosReverseRequest {
  transaction_id: string;
  admin_void_pin?: string;
}

export interface PosReverseResponse {
  transaction: Transaction;
  /** null when an unclaimed walk-up sale is voided. */
  participant: EventParticipant | null;
  tenant_event: TenantEvent;
  reversed_stamp_id: string | null;
  deduct_actual_idr: number;
  deduct_leaderboard_idr: number;
  /** Phase 13: catalog items whose stock the void put back (current values). */
  stock_items?: TenantItem[];
}

export interface LeaderboardResponse {
  event_id: string;
  entries: LeaderboardEntry[];
}

export interface UpdateProfileRequest {
  username?: string;
  anonymous_leaderboard?: boolean;
  /** Phase 6: 1:1 photo data URL / link; null removes it. Omitted = unchanged. */
  avatar_url?: string | null;
}

const INVALID_IMAGE_MESSAGE = 'Image must be a PNG, JPEG or WebP upload, an http(s) link, or a /path.';

/** Trim an avatar / item image; '' and null mean "remove". Throws on invalid values. */
function cleanImageUrl(value: string | null): string | null {
  const v = value?.trim() ?? '';
  if (!v) return null;
  if (!isAcceptableSquareImageUrl(v)) throw new ApiHttpError(INVALID_IMAGE_MESSAGE, 422);
  return v;
}

export interface ChangePasswordRequest {
  current_password: string;
  new_password: string;
}

export const DEMO_PASSWORD_CHANGE_MESSAGE =
  'Password changes need Synced mode. Demo Mode accounts have no real password.';

export interface MeetupsListResponse {
  event_id: string;
  messages: EventChatMessage[];
}

/** POST .../meetups/{id}/close (Phase 14): closing permanently deletes the meetup. */
export interface MeetupDeletedResponse {
  ok: boolean;
  deleted: boolean;
  message_id: string;
  event_id: string;
}

/**
 * Phase 14 Demo Mode twin of the server purge: closed or expired looking_for
 * posts are removed (announcements never expire). Returns the survivors and
 * the removed rows.
 */
export function purgeFinishedMeetups(
  messages: readonly EventChatMessage[],
  nowMs: number,
  eventId?: string
): { kept: EventChatMessage[]; removed: EventChatMessage[] } {
  const kept: EventChatMessage[] = [];
  const removed: EventChatMessage[] = [];
  for (const m of messages) {
    const inScope = eventId === undefined || m.event_id === eventId;
    if (inScope && m.message_type === 'looking_for' && getMeetupStatus(m, nowMs) !== 'active') {
      removed.push(m);
    } else {
      kept.push(m);
    }
  }
  return { kept, removed };
}

export interface CreateMeetupRequest {
  message_type: ChatMessageType;
  announcement_text?: string | null;
  is_pinned?: boolean;
  target_character?: string | null;
  target_location?: string | null;
  target_activity?: string | null;
  sender_role?: ChatSenderRole;
  /** Phase 6 live timer for looking_for posts (5-180, default 30). */
  duration_minutes?: number;
}

// ============================================================================
// INTERNAL STORAGE & NETWORK FALLBACK HELPERS
// ============================================================================

let inMemoryFallbackFlag = !isRemoteApiConfigured;
let warnedUnreachableOnce = false;
let memoryDatasetCache: DemoSeedDataset | null = null;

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

function cloneSeedDataset(): DemoSeedDataset {
  return JSON.parse(JSON.stringify(DEMO_SEED_DATA)) as DemoSeedDataset;
}

export function loadLocalDataset(): DemoSeedDataset {
  if (typeof window === 'undefined') {
    if (!memoryDatasetCache) {
      memoryDatasetCache = cloneSeedDataset();
    }
    return memoryDatasetCache;
  }
  try {
    const raw = window.localStorage.getItem(DEMO_STORE_KEY);
    if (!raw) {
      const fresh = cloneSeedDataset();
      memoryDatasetCache = fresh;
      return fresh;
    }
    let parsed = JSON.parse(raw) as DemoSeedDataset;
    let migrated = false;
    if (isLegacyDemoDataset(parsed)) {
      // Pre-Phase-1 save (per-event tenants, item_summary): upgrade in place once.
      parsed = migrateLegacyDemoDataset(parsed, createUuid) as unknown as DemoSeedDataset;
      migrated = true;
    }
    if (isPrePhase2DemoDataset(parsed)) {
      // Pre-Phase-2 save (users.is_merchant / is_admin): move to role assignments.
      parsed = migratePhase2DemoDataset(parsed as unknown as Phase1Dataset, createUuid);
      migrated = true;
    }
    if (
      !Array.isArray(parsed.users) ||
      !Array.isArray(parsed.events) ||
      !Array.isArray(parsed.tenants) ||
      !Array.isArray(parsed.tenant_events) ||
      !Array.isArray(parsed.user_types) ||
      !Array.isArray(parsed.user_role_assignments)
    ) {
      const fresh = cloneSeedDataset();
      memoryDatasetCache = fresh;
      return fresh;
    }
    const transactions = (parsed.transactions ?? []).map(normalizeTransaction);
    const normalized: DemoSeedDataset = {
      ...parsed,
      events: parsed.events.map((e) => normalizeEventMeetupLocations(backfillDemoEventSchedule(e))),
      transactions,
      // total_buyers is derived; always recompute it from local transactions.
      tenant_events: withTotalBuyers(parsed.tenant_events, transactions),
    };
    if (migrated) {
      saveLocalDataset(normalized);
    }
    memoryDatasetCache = normalized;
    return normalized;
  } catch {
    const fresh = cloneSeedDataset();
    memoryDatasetCache = fresh;
    return fresh;
  }
}

export function saveLocalDataset(dataset: DemoSeedDataset): void {
  memoryDatasetCache = dataset;
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(DEMO_STORE_KEY, JSON.stringify(dataset));
  } catch {
    // Ignore storage quota exceptions
  }
}

/** The Demo Mode store as the UI sees it: users hydrated with their roles. */
export function toClientDataset(dataset: DemoSeedDataset): ClientDataset {
  const { user_types: _types, user_role_assignments: assignments, ...rest } = dataset;
  return {
    ...rest,
    // Like the live API, the UI never holds walk-up claim secrets.
    transactions: dataset.transactions.map((tx) => (tx.claim_token ? withoutClaimToken(tx) : tx)),
    users: dataset.users.map((u) => toApiUser(u, assignments)),
  };
}

export function loadClientDataset(): ClientDataset {
  return toClientDataset(loadLocalDataset());
}

/**
 * Persist UI state to the Demo Mode store. Role tables are never taken from
 * the UI: every role change goes through apiClient, so the stored
 * user_types / user_role_assignments are always the source of truth.
 */
export function saveClientDataset(dataset: ClientDataset): void {
  const stored = loadLocalDataset();
  // Walk-up claim secrets live only in the store: keep them (the UI copy has none).
  const storedTokens = new Map(
    stored.transactions.filter((tx) => tx.claim_token).map((tx) => [tx.id, tx.claim_token])
  );
  saveLocalDataset({
    ...dataset,
    transactions: dataset.transactions.map((tx) =>
      storedTokens.has(tx.id) && !tx.claim_token ? { ...tx, claim_token: storedTokens.get(tx.id) } : tx
    ),
    users: dataset.users.map(toUserRecord),
    user_types: stored.user_types,
    user_role_assignments: stored.user_role_assignments,
  });
}

function mutateLocalDataset<T>(mutator: (draft: DemoSeedDataset) => { next: DemoSeedDataset; result: T }): T {
  const current = loadLocalDataset();
  const { next, result } = mutator(current);
  saveLocalDataset(next);
  return result;
}

export function getAuthToken(): string | null {
  if (typeof window === 'undefined') return null;
  try {
    return window.localStorage.getItem(AUTH_TOKEN_KEY);
  } catch {
    return null;
  }
}

export function setAuthToken(token: string | null): void {
  if (typeof window === 'undefined') return;
  try {
    if (token) {
      window.localStorage.setItem(AUTH_TOKEN_KEY, token);
    } else {
      window.localStorage.removeItem(AUTH_TOKEN_KEY);
    }
  } catch {
    // Ignore storage quota exceptions
  }
}

export function getLocalSessionUserId(): string | null {
  if (typeof window === 'undefined') return null;
  try {
    return window.localStorage.getItem(DEMO_SESSION_USER_ID_KEY);
  } catch {
    return null;
  }
}

export function setLocalSessionUserId(userId: string | null): void {
  if (typeof window === 'undefined') return;
  try {
    if (userId) {
      window.localStorage.setItem(DEMO_SESSION_USER_ID_KEY, userId);
    } else {
      window.localStorage.removeItem(DEMO_SESSION_USER_ID_KEY);
    }
  } catch {
    // Ignore storage quota exceptions
  }
}

function resolveCurrentLocalUserId(explicitUserId?: string): string {
  const id = explicitUserId ?? getLocalSessionUserId();
  if (!id) {
    throw new Error('Authentication required. Please sign in first.');
  }
  return id;
}

/** Demo Mode equivalent of attach_roles(): a stored user row plus its roles. */
function hydrateUser(ds: Pick<DemoSeedDataset, 'user_role_assignments'>, record: UserRecord): User {
  return toApiUser(record, ds.user_role_assignments);
}

/** Organizer-owned booths of an event (never bounty targets; see backend roles.py). */
function organizerBoothIds(ds: DemoSeedDataset, eventId: string): Set<string> {
  const usersById = new Map(ds.users.map((u) => [u.id, hydrateUser(ds, u)]));
  return new Set(
    ds.tenant_events
      .filter((te) => te.event_id === eventId && isOrganizerOwnedBooth(te, ds.tenants, usersById))
      .map((te) => te.id)
  );
}

function isNetworkFailure(err: unknown): boolean {
  if (err instanceof ApiHttpError) return false;
  if (err instanceof TypeError) return true;
  if (err instanceof DOMException && err.name === 'AbortError') return true;
  if (err instanceof Error) {
    return /failed to fetch|networkerror|load failed|econnrefused|fetch failed|network request failed/i.test(
      err.message
    );
  }
  return false;
}

async function requestWithFallback<T>(
  path: string,
  options: RequestInit,
  fallbackFn: () => T | Promise<T>
): Promise<T> {
  if (!API_BASE_URL) {
    inMemoryFallbackFlag = true;
    return fallbackFn();
  }

  const token = getAuthToken();
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...(options.headers as Record<string, string> | undefined),
  };
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }

  let response: Response;
  try {
    response = await fetch(`${API_BASE_URL}${path}`, {
      ...options,
      headers,
    });
  } catch (err) {
    // A caller-cancelled request (AbortController) is not an outage: never
    // fall back to Demo Mode for it.
    if (options.signal?.aborted) throw err;
    if (isNetworkFailure(err)) {
      inMemoryFallbackFlag = true;
      if (!warnedUnreachableOnce) {
        warnedUnreachableOnce = true;
        console.warn(
          `[RallyPOS apiClient] Backend at ${API_BASE_URL} is unreachable. Falling back to standalone local state.`
        );
      }
      return fallbackFn();
    }
    throw err;
  }

  inMemoryFallbackFlag = false;

  if (!response.ok) {
    let message = `Request failed (${response.status})`;
    let stockInfo: OutOfStockInfo | undefined;
    try {
      const body = (await response.json()) as {
        error?: string;
        message?: string;
        stock?: OutOfStockInfo;
      };
      message = body.error || body.message || message;
      if (body.stock?.code === OUT_OF_STOCK_CODE) stockInfo = body.stock;
    } catch {
      // Response body wasn't JSON
    }
    if (isServerSetupMessage(message)) {
      // e.g. "apply sql/migrations/004_....sql": for operators, not attendees.
      console.warn(`[RallyPOS apiClient] ${path} -> ${response.status}: ${message}`);
      message = toUserFacingMessage(message);
    }
    throw new ApiHttpError(message, response.status, stockInfo);
  }

  if (response.status === 204) {
    return undefined as T;
  }

  return (await response.json()) as T;
}

/** 24 random bytes as URL-safe base64 (32 chars), like secrets.token_urlsafe(24). */
function createClaimToken(): string {
  const bytes = new Uint8Array(24);
  globalThis.crypto.getRandomValues(bytes);
  let binary = '';
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function mergeFlagReasons(existing: string | null, extra: string | null): string | null {
  const parts: string[] = [];
  for (const text of [existing, extra]) {
    for (const part of (text ?? '').split('; ')) {
      const clean = part.trim();
      if (clean && !parts.includes(clean)) parts.push(clean);
    }
  }
  return parts.length > 0 ? parts.join('; ') : null;
}

/** Demo Mode live notice: this tab + the other tabs of this browser. */
function publishDemoLiveEvent(
  type: LiveEvent['type'],
  eventId: string,
  data: Partial<LiveEvent>
): void {
  publishLiveEvent(
    { id: createUuid(), type, event_id: eventId, at: new Date().toISOString(), ...data },
    { crossTab: true }
  );
}

/** The local store keeps claim_token; the UI-facing copy never needs it. */
function withoutClaimToken(tx: Transaction): Transaction {
  const { claim_token: _secret, ...rest } = tx;
  return rest;
}

function generateTicketCode(role: TicketRoleType, existingSet: Set<string>): string {
  const suffix = role === 'merchant' ? 'SLR' : 'BYR';
  const cryptoApi = globalThis.crypto;
  for (let attempt = 0; attempt < 30; attempt++) {
    let mid = '';
    if (cryptoApi?.getRandomValues) {
      const buf = new Uint8Array(4);
      cryptoApi.getRandomValues(buf);
      for (let i = 0; i < 4; i++) {
        mid += TICKET_ALPHABET[buf[i] % TICKET_ALPHABET.length];
      }
    } else {
      mid = Math.random().toString(36).slice(2, 6).toUpperCase();
    }
    const candidate = `TKT-${mid}-${suffix}`;
    if (!existingSet.has(candidate)) {
      existingSet.add(candidate);
      return candidate;
    }
  }
  return `TKT-${Date.now().toString(36).slice(-4).toUpperCase()}-${suffix}`;
}

function encodeLedgerCursor(tx: Transaction): string {
  return btoa(JSON.stringify({ t: tx.created_at, id: tx.id }))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

function decodeLedgerCursor(cursor: string): { t: string; id: string } {
  try {
    const b64 = cursor.replace(/-/g, '+').replace(/_/g, '/');
    const parsed = JSON.parse(atob(b64 + '='.repeat((4 - (b64.length % 4)) % 4))) as {
      t?: unknown;
      id?: unknown;
    };
    if (typeof parsed.t !== 'string' || typeof parsed.id !== 'string' || Number.isNaN(Date.parse(parsed.t))) {
      throw new Error('bad cursor');
    }
    return { t: parsed.t, id: parsed.id };
  } catch {
    throw new ApiHttpError(INVALID_LEDGER_CURSOR_MESSAGE, 400);
  }
}

/** Demo Mode mirror of backend fetch_ledger_page(): same filters, order and cursor rules. */
export function buildLocalLedgerPage(
  ds: DemoSeedDataset,
  query: LedgerQuery & { limit: number; status: LedgerStatusFilter }
): LedgerPageResponse {
  const eventsById = new Map(ds.events.map((e) => [e.id, e]));
  const boothMap = buildBoothMap(ds);
  const participantsById = new Map(ds.event_participants.map((p) => [p.id, p]));
  const usersById = new Map(ds.users.map((u) => [u.id, u]));
  const term = (query.q ?? '').trim().toLowerCase();

  const rows: LedgerEntry[] = [];
  for (const tx of ds.transactions) {
    if (query.eventId && tx.event_id !== query.eventId) continue;
    if (query.status === 'completed' && tx.status !== 'completed') continue;
    if (query.status === 'voided' && tx.status !== 'voided') continue;
    if (query.status === 'flagged' && !tx.is_flagged) continue;
    const booth = boothMap.get(tx.tenant_event_id);
    const isWalkUp = tx.participant_id === null;
    const participant = tx.participant_id ? participantsById.get(tx.participant_id) : undefined;
    const entry: LedgerEntry = {
      transaction: normalizeTransaction(withoutClaimToken(tx)),
      event_name: eventsById.get(tx.event_id)?.name ?? 'Event',
      booth_number: booth?.booth_number ?? '-',
      brand_name: booth?.brand_name ?? 'Booth',
      visitor_username: isWalkUp
        ? WALK_UP_LABEL
        : (participant && usersById.get(participant.user_id)?.username) || 'Visitor',
      visitor_qr: isWalkUp ? UNCLAIMED_LABEL : participant?.qr_code ?? '-',
      is_walk_up: isWalkUp,
    };
    if (
      term &&
      ![entry.visitor_username, entry.visitor_qr, entry.brand_name, entry.booth_number, entry.event_name].some(
        (field) => field.toLowerCase().includes(term)
      )
    ) {
      continue;
    }
    rows.push(entry);
  }

  // Newest first by (created_at, id), exactly like ORDER BY created_at DESC, id DESC.
  const key = (tx: Transaction): [number, string] => [Date.parse(tx.created_at), tx.id];
  const isBefore = (a: [number, string], b: [number, string]) => a[0] < b[0] || (a[0] === b[0] && a[1] < b[1]);
  rows.sort((x, y) => {
    const a = key(x.transaction);
    const b = key(y.transaction);
    return isBefore(a, b) ? 1 : isBefore(b, a) ? -1 : 0;
  });

  let remaining = rows;
  if (query.cursor) {
    const cursor = decodeLedgerCursor(query.cursor);
    const cursorKey: [number, string] = [Date.parse(cursor.t), cursor.id];
    remaining = rows.filter((row) => isBefore(key(row.transaction), cursorKey));
  }
  const page = remaining.slice(0, query.limit);
  const hasMore = remaining.length > query.limit;
  return {
    entries: page,
    total_count: rows.length,
    has_more: hasMore,
    next_cursor: hasMore && page.length > 0 ? encodeLedgerCursor(page[page.length - 1].transaction) : null,
    limit: query.limit,
  };
}

// ============================================================================
// STANDALONE REST API CLIENT (WITH AUTOMATIC LOCAL FALLBACK)
// ============================================================================


// ============================================================================
// PHASE 12: DEMO MODE TICKET VERIFICATION (mirror of the backend service)
// Demo Mode always answers from the built-in mock KYUUCON table, whatever
// provider is configured: a browser must never hold or send live API keys.
// ============================================================================
function demoEnabledTicketingConfig(eventId: string): TicketingConfigView | null {
  const config = loadDemoTicketingStore().configs[eventId];
  return config && config.enabled ? config : null;
}

function demoTicketLookup(args: {
  eventId: string;
  code: string;
  source: TicketTriggerSource;
  participant: EventParticipant | null;
  config: TicketingConfigView;
}): { result: LookupResult; verification: TicketVerification } {
  const code = normalizeTicketCode(args.code);
  const masked = maskTicketCode(code);
  const result = mockLookup(code, args.config.accepted_event_ids);
  const { allowed, warning } = decideAllowed(
    result,
    args.config.failure_policy,
    args.participant?.last_verified_at ?? null
  );
  const nowIso = new Date().toISOString();
  const store = loadDemoTicketingStore();
  const log: TicketingLogEntry = {
    id: createUuid(),
    event_id: args.eventId,
    participant_id: args.participant?.id ?? null,
    trigger_source: args.source,
    ticket_code_masked: masked,
    result_status: result.status,
    allowed,
    http_status: result.http_status,
    upstream_request_id: result.upstream_request_id,
    rate_limit_remaining: result.rate_limit_remaining,
    daily_quota_remaining: result.daily_quota_remaining,
    latency_ms: result.latency_ms,
    created_at: nowIso,
  };
  saveDemoTicketingStore({ ...store, logs: [log, ...store.logs] });
  return { result, verification: toVerification(result, allowed, masked, warning, nowIso) };
}

/** A VALID lookup refreshes the pass's holder snapshot (never a validity cache). */
function withHolderSnapshot(participant: EventParticipant, result: LookupResult, nowIso: string): EventParticipant {
  if (result.status !== 'VALID') return participant;
  return {
    ...participant,
    holder_name: result.holder_name,
    ticket_tier: result.ticket_tier,
    last_verified_at: nowIso,
  };
}

/**
 * Fresh lookup of the ticket a pass checked in with. null when the event
 * does not verify tickets. Throws 403 / 503 (like the backend) when
 * `enforce` is set and the pass may not be used.
 */
function demoVerifyPass(
  participant: EventParticipant,
  source: TicketTriggerSource,
  enforce: boolean
): { verification: TicketVerification; participant: EventParticipant } | null {
  const config = demoEnabledTicketingConfig(participant.event_id);
  if (!config) return null;
  const code = loadDemoTicketingStore().external_codes[participant.id];
  if (!code) {
    if (enforce) throw new ApiHttpError(TICKET_NOT_LINKED_MESSAGE, 403);
    return { verification: notLinkedVerification(), participant };
  }
  const { result, verification } = demoTicketLookup({
    eventId: participant.event_id,
    code,
    source,
    participant,
    config,
  });
  if (enforce && !verification.allowed) {
    throw new ApiHttpError(verification.message ?? TICKET_NOT_LINKED_MESSAGE, httpStatusFor(result.status));
  }
  return { verification, participant: withHolderSnapshot(participant, result, verification.checked_at) };
}

function replaceParticipant(ds: DemoSeedDataset, participant: EventParticipant): DemoSeedDataset {
  return {
    ...ds,
    event_participants: ds.event_participants.map((p) => (p.id === participant.id ? participant : p)),
  };
}

function demoConfigFromInput(
  eventId: string,
  input: TicketingConfigInput,
  saved: TicketingConfigView
): TicketingConfigView {
  const endpoint =
    input.endpoint_url.trim() || (input.provider_type === 'kyuucon_2026' ? KYUUCON_DEFAULT_ENDPOINT : saved.endpoint_url);
  if (input.provider_type !== 'mock' && !/^https:\/\//i.test(endpoint)) {
    throw new ApiHttpError('Endpoint URL must use https://.', 422);
  }
  if (input.provider_type === 'custom_rest' && !input.custom_adapter_config?.response_mapping) {
    throw new ApiHttpError("Custom adapter config is invalid: map at least 'valid' or 'ticket_status'.", 422);
  }
  const apiKey = input.clear_api_key ? null : input.api_key?.trim() || null;
  const hasApiKey = input.clear_api_key ? false : Boolean(apiKey) || saved.has_api_key;
  const hasSigning = input.clear_signing_secret ? false : Boolean(input.signing_secret?.trim()) || saved.has_signing_secret;
  if (input.enabled && input.provider_type !== 'mock' && !hasApiKey && !input.secret_env_key) {
    throw new ApiHttpError('Add an API key (or a KYUUCON_* env var name) before enabling live verification.', 422);
  }
  if (input.hmac_enabled && !hasSigning) {
    throw new ApiHttpError('HMAC signing is on but no signing secret is saved.', 422);
  }
  return {
    ...saved,
    event_id: eventId,
    enabled: input.enabled,
    provider_type: input.provider_type,
    endpoint_url: endpoint,
    has_api_key: hasApiKey,
    // Demo Mode keeps only the masked hint, never the key itself.
    api_key_hint: apiKey ? (apiKey.length >= 12 ? `••••${apiKey.slice(-4)}` : null) : input.clear_api_key ? null : saved.api_key_hint,
    api_key_source: hasApiKey ? 'stored' : 'none',
    secret_env_key: input.secret_env_key?.trim() || null,
    has_signing_secret: hasSigning,
    hmac_enabled: input.hmac_enabled,
    accepted_event_ids: [...input.accepted_event_ids],
    requested_fields: input.requested_fields && input.requested_fields.length > 0 ? [...input.requested_fields] : null,
    custom_adapter_config: input.custom_adapter_config,
    timeout_ms: input.timeout_ms,
    failure_policy: input.failure_policy,
    updated_at: new Date().toISOString(),
  };
}


/** Phase 12 Demo Mode mirror of the backend's external-ticket check-in. */
function demoExternalCheckIn(
  prev: DemoSeedDataset,
  event: Event,
  currentUser: UserRecord,
  code: string,
  config: TicketingConfigView
): { next: DemoSeedDataset; result: CheckInResponse } {
  const store = loadDemoTicketingStore();
  const existing =
    prev.event_participants.find((p) => p.event_id === event.id && p.user_id === currentUser.id) ?? null;
  const takenBy = Object.entries(store.external_codes).find(
    ([pid, c]) => c === code && pid !== existing?.id && prev.event_participants.some((p) => p.id === pid && p.event_id === event.id)
  );
  if (takenBy) throw new ApiHttpError(EXTERNAL_TICKET_TAKEN_MESSAGE, 409);

  const { result, verification } = demoTicketLookup({
    eventId: event.id,
    code,
    source: 'event_check_in',
    participant: existing,
    config,
  });
  if (!verification.allowed) {
    throw new ApiHttpError(verification.message ?? TICKET_NOT_LINKED_MESSAGE, httpStatusFor(result.status));
  }

  const nowIso = verification.checked_at;
  const isNew = !existing;
  const base: EventParticipant = existing ?? {
    id: createUuid(),
    event_id: event.id,
    user_id: currentUser.id,
    qr_code: generateCryptographicQrCode(
      new Set(prev.event_participants.filter((p) => p.event_id === event.id).map((p) => p.qr_code))
    ),
    actual_spent_idr: 0,
    leaderboard_idr: 0,
    streak_expires_at: null,
    created_at: nowIso,
    updated_at: nowIso,
  };
  const participant: EventParticipant = {
    ...withHolderSnapshot(base, result, nowIso),
    external_ticket_masked: maskTicketCode(code),
    updated_at: nowIso,
  };
  const stamp: Stamp =
    prev.stamps.find(
      (s) => s.event_id === event.id && s.participant_id === participant.id && s.stamp_type === 'checkin'
    ) ?? {
      id: createUuid(),
      event_id: event.id,
      participant_id: participant.id,
      tenant_event_id: null,
      stamp_type: 'checkin',
      unlocked_at: nowIso,
    };
  saveDemoTicketingStore({
    ...loadDemoTicketingStore(),
    external_codes: { ...loadDemoTicketingStore().external_codes, [participant.id]: code },
  });

  const assignments = grantRole(prev.user_role_assignments, {
    userId: currentUser.id,
    role: BUYER,
    eventId: null,
    createdAt: nowIso,
    createId: createUuid,
  });
  const brandIds = new Set(findUserBrands(prev, currentUser.id).map((b) => b.id));
  const joined = new Set([
    ...prev.event_participants.filter((p) => p.user_id === currentUser.id).map((p) => p.event_id),
    ...prev.tenant_events.filter((te) => brandIds.has(te.tenant_id)).map((te) => te.event_id),
    event.id,
  ]);
  const updatedUser: UserRecord = { ...currentUser, events_count: joined.size, updated_at: nowIso };
  const next: DemoSeedDataset = {
    ...prev,
    event_participants: isNew
      ? [...prev.event_participants, participant]
      : prev.event_participants.map((p) => (p.id === participant.id ? participant : p)),
    stamps: prev.stamps.some((s) => s.id === stamp.id) ? prev.stamps : [...prev.stamps, stamp],
    users: prev.users.map((u) => (u.id === currentUser.id ? updatedUser : u)),
    user_role_assignments: assignments,
  };
  return {
    next,
    result: {
      event,
      role_type: BUYER,
      participant,
      tenant: null,
      tenant_event: null,
      is_new_brand: false,
      check_in_stamp: stamp,
      user: hydrateUser(next, updatedUser),
      is_new_join: isNew,
      ticket_verification: verification,
    },
  };
}

export const apiClient = {
  isRemoteConfigured(): boolean {
    return isRemoteApiConfigured;
  },

  isFallbackActive(): boolean {
    return inMemoryFallbackFlag;
  },

  resetLocalState(): void {
    const fresh = cloneSeedDataset();
    saveLocalDataset(fresh);
    resetDemoTicketingStore();
    setAuthToken(null);
    setLocalSessionUserId(null);
  },

  // --------------------------------------------------------------------------
  // AUTHENTICATION & SESSION
  // --------------------------------------------------------------------------

  async login(payload: { email: string; password: string }): Promise<AuthResponse> {
    const normalizedEmail = payload.email.trim().toLowerCase();
    const res = await requestWithFallback<AuthResponse>(
      '/api/auth/login',
      {
        method: 'POST',
        body: JSON.stringify({ email: normalizedEmail, password: payload.password }),
      },
      () => {
        const dataset = loadLocalDataset();
        const matched = dataset.users.find(
          (u) => u.email.toLowerCase() === normalizedEmail
        );
        if (!matched) {
          throw new Error('No account found with that email. Try Demo Preview or Create Account.');
        }
        const isSeededDemoUser = matched.password_hash.startsWith('DEMO_HASH_');
        const expectedLocalPassword = `DEMO_PW_${payload.password}`;
        if (!isSeededDemoUser && matched.password_hash !== expectedLocalPassword) {
          throw new Error('Incorrect password.');
        }
        if (payload.password.length < 1) {
          throw new Error('Please enter your password.');
        }
        setLocalSessionUserId(matched.id);
        return {
          token: `local-jwt-${matched.id}`,
          user: hydrateUser(dataset, matched),
        };
      }
    );

    setAuthToken(res.token);
    setLocalSessionUserId(res.user.id);
    return res;
  },

  /**
   * GET /api/auth/display-name-available (Phase 14 live sign-up check).
   * Returns only {available, reason}. Demo Mode checks the local users. Pass an
   * AbortSignal to cancel stale checks; an aborted check rejects with AbortError.
   */
  async checkDisplayNameAvailable(
    name: string,
    options: { signal?: AbortSignal } = {}
  ): Promise<DisplayNameAvailability> {
    return requestWithFallback<DisplayNameAvailability>(
      `/api/auth/display-name-available?name=${encodeURIComponent(name)}`,
      { method: 'GET', signal: options.signal },
      () => localDisplayNameAvailability(name, loadLocalDataset().users)
    );
  },

  async register(payload: {
    email: string;
    username: string;
    password: string;
  }): Promise<AuthResponse> {
    const normalizedEmail = payload.email.trim().toLowerCase();
    const cleanUsername = normalizeDisplayName(payload.username);

    const res = await requestWithFallback<AuthResponse>(
      '/api/auth/register',
      {
        method: 'POST',
        body: JSON.stringify({
          email: normalizedEmail,
          username: cleanUsername,
          password: payload.password,
        }),
      },
      () =>
        mutateLocalDataset((prev) => {
          if (prev.users.some((u) => u.email.toLowerCase() === normalizedEmail)) {
            throw new Error('An account with this email already exists.');
          }
          if (!localDisplayNameAvailability(cleanUsername, prev.users).available) {
            throw new ApiHttpError(DISPLAY_NAME_TAKEN, 409);
          }
          const nowIso = new Date().toISOString();
          const newUser: UserRecord = {
            id: createUuid(),
            email: normalizedEmail,
            username: cleanUsername,
            password_hash: `DEMO_PW_${payload.password}`,
            active_view_mode: 'buyer',
            lifetime_actual_spent_idr: 0,
            lifetime_sales_idr: 0,
            events_count: 0,
            earned_badges: [],
            created_at: nowIso,
            updated_at: nowIso,
          };
          setLocalSessionUserId(newUser.id);
          const next: DemoSeedDataset = {
            ...prev,
            users: [...prev.users, newUser],
            user_role_assignments: grantRole(prev.user_role_assignments, {
              userId: newUser.id,
              role: BUYER,
              createdAt: nowIso,
              createId: createUuid,
            }),
          };
          return {
            next,
            result: { token: `local-jwt-${newUser.id}`, user: hydrateUser(next, newUser) },
          };
        })
    );

    setAuthToken(res.token);
    setLocalSessionUserId(res.user.id);
    return res;
  },

  async loginDemo(preset: DemoPresetRole = 'fresh_buyer'): Promise<AuthResponse> {
    const res = await requestWithFallback<AuthResponse>(
      '/api/auth/demo',
      {
        method: 'POST',
        body: JSON.stringify({ preset }),
      },
      () =>
        mutateLocalDataset((prev) => {
          if (preset === 'fresh_buyer') {
            const existingGuest = prev.users.find(
              (u) => u.email === 'demo.explorer@rallypos.id'
            );
            if (existingGuest) {
              setLocalSessionUserId(existingGuest.id);
              return {
                next: prev,
                result: {
                  token: `local-jwt-${existingGuest.id}`,
                  user: hydrateUser(prev, existingGuest),
                },
              };
            }

            const nowIso = new Date().toISOString();
            const freshDemoBuyer: UserRecord = {
              id: createUuid(),
              email: 'demo.explorer@rallypos.id',
              username: 'DemoExplorer',
              password_hash: 'DEMO_HASH_EXPLORER',
              active_view_mode: 'buyer',
              lifetime_actual_spent_idr: 0,
              lifetime_sales_idr: 0,
              events_count: 0,
              earned_badges: [],
              created_at: nowIso,
              updated_at: nowIso,
            };
            setLocalSessionUserId(freshDemoBuyer.id);
            const next: DemoSeedDataset = {
              ...prev,
              users: [...prev.users, freshDemoBuyer],
              user_role_assignments: grantRole(prev.user_role_assignments, {
                userId: freshDemoBuyer.id,
                role: BUYER,
                createdAt: nowIso,
                createId: createUuid,
              }),
            };
            return {
              next,
              result: {
                token: `local-jwt-${freshDemoBuyer.id}`,
                user: hydrateUser(next, freshDemoBuyer),
              },
            };
          }

          const targetId =
            preset === 'active_buyer'
              ? USER_IDS.BUYER_01
              : preset === 'merchant'
                ? USER_IDS.MERCHANT_01
                : USER_IDS.ADMIN;

          const user = prev.users.find((u) => u.id === targetId);
          if (!user) {
            throw new Error(
              'Demo account could not be found. Try resetting demo state.'
            );
          }
          setLocalSessionUserId(user.id);
          return {
            next: prev,
            result: { token: `local-jwt-${user.id}`, user: hydrateUser(prev, user) },
          };
        })
    );

    setAuthToken(res.token);
    setLocalSessionUserId(res.user.id);
    return res;
  },

  async getSession(): Promise<{ user: User | null }> {
    const token = getAuthToken();
    const localId = getLocalSessionUserId();
    if (!token && !localId) {
      return { user: null };
    }

    return requestWithFallback<{ user: User | null }>(
      '/api/auth/me',
      { method: 'GET' },
      () => {
        const dataset = loadLocalDataset();
        const record = localId ? dataset.users.find((u) => u.id === localId) : undefined;
        return { user: record ? hydrateUser(dataset, record) : null };
      }
    );
  },

  async logout(): Promise<{ ok: boolean }> {
    try {
      return await requestWithFallback<{ ok: boolean }>(
        '/api/auth/logout',
        { method: 'POST' },
        () => ({ ok: true })
      );
    } finally {
      setAuthToken(null);
      setLocalSessionUserId(null);
    }
  },

  async switchViewMode(mode: ViewMode, userId?: string): Promise<{ user: User }> {
    return requestWithFallback<{ user: User }>(
      '/api/auth/view-mode',
      {
        method: 'PATCH',
        body: JSON.stringify({ active_view_mode: mode }),
      },
      () =>
        mutateLocalDataset((prev) => {
          const targetId = resolveCurrentLocalUserId(userId);
          const nowIso = new Date().toISOString();
          let updatedUser: UserRecord | null = null;
          const nextUsers = prev.users.map((u) => {
            if (u.id !== targetId) return u;
            if (mode === 'merchant' && !isMerchant(hydrateUser(prev, u))) {
              throw new ApiHttpError('Unlock a Tenant booth first.', 403);
            }
            updatedUser = { ...u, active_view_mode: mode, updated_at: nowIso };
            return updatedUser;
          });
          if (!updatedUser) {
            throw new Error('User not found.');
          }
          return {
            next: { ...prev, users: nextUsers },
            result: { user: hydrateUser(prev, updatedUser) },
          };
        })
    );
  },

  /** PATCH /api/auth/me: display name and/or leaderboard privacy. Demo Mode updates the local store. */
  async updateProfile(payload: UpdateProfileRequest, userId?: string): Promise<{ user: User }> {
    const body: UpdateProfileRequest = {};
    if (payload.username !== undefined) body.username = normalizeDisplayName(payload.username);
    if (payload.anonymous_leaderboard !== undefined) {
      body.anonymous_leaderboard = payload.anonymous_leaderboard;
    }
    if (payload.avatar_url !== undefined) body.avatar_url = cleanImageUrl(payload.avatar_url);
    if (
      body.username === undefined &&
      body.anonymous_leaderboard === undefined &&
      body.avatar_url === undefined
    ) {
      throw new Error('Nothing to update.');
    }

    return requestWithFallback<{ user: User }>(
      '/api/auth/me',
      { method: 'PATCH', body: JSON.stringify(body) },
      () =>
        mutateLocalDataset((prev) => {
          const targetId = resolveCurrentLocalUserId(userId);
          const nextName = body.username;
          if (
            nextName !== undefined &&
            !localDisplayNameAvailability(nextName, prev.users, targetId).available
          ) {
            throw new ApiHttpError(DISPLAY_NAME_TAKEN, 409);
          }
          let updatedUser: UserRecord | null = null;
          const nextUsers = prev.users.map((u) => {
            if (u.id !== targetId) return u;
            updatedUser = {
              ...u,
              ...(nextName !== undefined ? { username: nextName } : {}),
              ...(body.anonymous_leaderboard !== undefined
                ? { anonymous_leaderboard: body.anonymous_leaderboard }
                : {}),
              ...(body.avatar_url !== undefined ? { avatar_url: body.avatar_url } : {}),
              updated_at: new Date().toISOString(),
            };
            return updatedUser;
          });
          if (!updatedUser) {
            throw new Error('User not found.');
          }
          return {
            next: { ...prev, users: nextUsers },
            result: { user: hydrateUser(prev, updatedUser) },
          };
        })
    );
  },

  /**
   * POST /api/auth/change-password. Demo Mode keeps no real credentials, so it
   * refuses with a clear message instead of pretending to change anything.
   */
  async changePassword(payload: ChangePasswordRequest): Promise<{ ok: boolean }> {
    const response = await requestWithFallback<{ ok: boolean; token?: string }>(
      '/api/auth/change-password',
      { method: 'POST', body: JSON.stringify(payload) },
      () => {
        throw new ApiHttpError(DEMO_PASSWORD_CHANGE_MESSAGE, 409);
      }
    );
    // The server signs out every session issued before the change, including
    // this one, and returns a fresh token for this device.
    if (response.token) {
      setAuthToken(response.token);
    }
    return { ok: response.ok };
  },

  // --------------------------------------------------------------------------
  // EVENTS & DATASET HYDRATION
  // --------------------------------------------------------------------------

  async getEvents(): Promise<EventsBootstrapResponse> {
    const response = await requestWithFallback<EventsBootstrapResponse>(
      '/api/events',
      { method: 'GET' },
      () => {
        const ds = loadLocalDataset();
        return {
          events: ds.events,
          participants: ds.event_participants,
          tenants: ds.tenants,
          tenant_events: ds.tenant_events,
          tenant_items: ds.tenant_items,
          stamps: ds.stamps,
          transactions: ds.transactions,
          ticket_uids: ds.ticket_uids,
          meetups: ds.event_chat_messages,
          users: ds.users.map((u) => hydrateUser(ds, u)),
        };
      }
    );
    return {
      ...response,
      events: response.events.map(normalizeEventMeetupLocations),
      transactions: response.transactions.map(normalizeTransaction),
    };
  },

  /**
   * One event's slice of the bootstrap (GET /api/events?event_id=...), used by
   * live refreshes so a sale elsewhere does not reload every event.
   */
  async getEventScope(eventId: string): Promise<EventsBootstrapResponse> {
    const response = await requestWithFallback<EventsBootstrapResponse>(
      `/api/events?event_id=${encodeURIComponent(eventId)}`,
      { method: 'GET' },
      () => {
        const ds = loadLocalDataset();
        const tenantEvents = ds.tenant_events.filter((te) => te.event_id === eventId);
        const brandIds = new Set(tenantEvents.map((te) => te.tenant_id));
        return {
          events: ds.events.filter((e) => e.id === eventId),
          participants: ds.event_participants.filter((p) => p.event_id === eventId),
          tenants: ds.tenants.filter((t) => brandIds.has(t.id)),
          tenant_events: tenantEvents,
          tenant_items: ds.tenant_items.filter((i) => brandIds.has(i.tenant_id)),
          stamps: ds.stamps.filter((st) => st.event_id === eventId),
          transactions: ds.transactions.filter((tx) => tx.event_id === eventId),
          ticket_uids: ds.ticket_uids.filter((t) => t.event_id === eventId),
          meetups: ds.event_chat_messages.filter((m) => m.event_id === eventId),
          users: ds.users.map((u) => hydrateUser(ds, u)),
        };
      }
    );
    return {
      ...response,
      events: response.events.map(normalizeEventMeetupLocations),
      transactions: response.transactions.map(normalizeTransaction),
    };
  },

  /**
   * Opens the live SSE stream for an event with fetch() so the Bearer token
   * travels in a header (never in the URL). Resolves when the stream ends;
   * rejects on HTTP/network errors. Returns false without connecting in Demo
   * Mode / without a session (nothing to stream).
   */
  async streamEventUpdates(
    eventId: string,
    onEvent: (event: LiveEvent) => void,
    options: { signal: AbortSignal; onOpen?: () => void }
  ): Promise<boolean> {
    const token = getAuthToken();
    if (!API_BASE_URL || inMemoryFallbackFlag || !token) return false;
    const response = await fetch(
      `${API_BASE_URL}/api/events/${encodeURIComponent(eventId)}/stream`,
      {
        method: 'GET',
        headers: { Accept: 'text/event-stream', Authorization: `Bearer ${token}` },
        cache: 'no-store',
        signal: options.signal,
      }
    );
    if (!response.ok || !response.body) {
      throw new ApiHttpError(`Live updates unavailable (${response.status})`, response.status);
    }
    options.onOpen?.();
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    const parser = new SseParser();
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        for (const frame of parser.feed(decoder.decode(value, { stream: true }))) {
          const live = toLiveEvent(frame);
          if (live) onEvent(live);
        }
      }
    } finally {
      reader.releaseLock();
    }
    return true;
  },

  async getEventLeaderboard(eventId: string): Promise<LeaderboardResponse> {
    return requestWithFallback<LeaderboardResponse>(
      `/api/events/${encodeURIComponent(eventId)}/leaderboard`,
      { method: 'GET' },
      () => {
        const ds = loadLocalDataset();
        const userMap = new Map(ds.users.map((u) => [u.id, u]));
        const rawEntries: LeaderboardEntry[] = ds.event_participants
          .filter((p) => p.event_id === eventId)
          .map((p) => ({
            participant_id: p.id,
            event_id: p.event_id,
            user_id: p.user_id,
            username: leaderboardHandle(userMap.get(p.user_id)),
            leaderboard_idr: p.leaderboard_idr,
            streak_expires_at: p.streak_expires_at,
            stamps_count: ds.stamps.filter(
              (s) => s.event_id === eventId && s.participant_id === p.id
            ).length,
            rank_position: 0,
            avatar_url: leaderboardAvatar(userMap.get(p.user_id)),
          }));

        const { ranked } = computeLeaderboardStanding(rawEntries);
        return { event_id: eventId, entries: ranked };
      }
    );
  },

  // --------------------------------------------------------------------------
  // EVENT CHECK-IN & BOOTH ONBOARDING / SETUP
  // --------------------------------------------------------------------------

  async checkInEvent(
    eventId: string,
    payload: CheckInRequest,
    userId?: string
  ): Promise<CheckInResponse> {
    const normalizedCode = payload.uid_code.trim().toUpperCase();
    return requestWithFallback<CheckInResponse>(
      `/api/events/${encodeURIComponent(eventId)}/check-in`,
      {
        method: 'POST',
        body: JSON.stringify({
          ...payload,
          uid_code: normalizedCode,
        }),
      },
      () =>
        mutateLocalDataset((prev) => {
          const targetUserId = resolveCurrentLocalUserId(userId);
          const currentUser = prev.users.find((u) => u.id === targetUserId);
          if (!currentUser) {
            throw new Error('Please sign in before joining an event.');
          }
          if (!normalizedCode) {
            throw new Error('Please enter your Event Ticket Code.');
          }

          const targetEvent = prev.events.find((e) => e.id === eventId);
          if (!targetEvent) {
            throw new Error('Selected event was not found.');
          }
          if (targetEvent.status !== 'active') {
            throw new Error('Only active events accept new Event Ticket Code check-ins.');
          }

          const ticket = prev.ticket_uids.find(
            (t) =>
              t.event_id === eventId && t.uid_code.toUpperCase() === normalizedCode
          );
          if (!ticket) {
            const ticketing = demoEnabledTicketingConfig(eventId);
            if (ticketing) {
              return demoExternalCheckIn(prev, targetEvent, currentUser, normalizedCode, ticketing);
            }
            throw new Error(
              `Event Ticket Code "${normalizedCode}" is invalid for ${targetEvent.name}.`
            );
          }
          if (!TICKET_CLAIMABLE_ROLES.has(ticket.role_type)) {
            throw new ApiHttpError(
              'This Event Ticket Code cannot be claimed at check-in. Ask the organizer for access.',
              403
            );
          }
          if (
            ticket.claimed_by_user_id &&
            ticket.claimed_by_user_id !== currentUser.id
          ) {
            throw new Error('This Event Ticket Code has already been claimed by another attendee.');
          }

          const nowIso = new Date().toISOString();
          const existingCodes = new Set(
            prev.event_participants
              .filter((p) => p.event_id === eventId)
              .map((p) => p.qr_code)
          );

          let participant =
            prev.event_participants.find(
              (p) => p.event_id === eventId && p.user_id === currentUser.id
            ) ?? null;

          let checkInStamp =
            (participant &&
              prev.stamps.find(
                (s) =>
                  s.event_id === eventId &&
                  s.participant_id === participant?.id &&
                  s.stamp_type === 'checkin'
              )) ??
            null;

          let isNewParticipant = false;
          if (!participant) {
            isNewParticipant = true;
            participant = {
              id: createUuid(),
              event_id: eventId,
              user_id: currentUser.id,
              qr_code: generateCryptographicQrCode(existingCodes),
              actual_spent_idr: 0,
              leaderboard_idr: 0,
              streak_expires_at: null,
              created_at: nowIso,
              updated_at: nowIso,
            };
          }

          if (!checkInStamp) {
            checkInStamp = {
              id: createUuid(),
              event_id: eventId,
              participant_id: participant.id,
              tenant_event_id: null,
              stamp_type: 'checkin',
              unlocked_at: nowIso,
            };
          }

          // Merchant ticket: register this event's booth for the user's global brand.
          const ownedBrands = findUserBrands(prev, currentUser.id);
          const ownedBrandIds = new Set(ownedBrands.map((b) => b.id));
          let tenantEvent: TenantEvent | null =
            prev.tenant_events.find(
              (te) => te.event_id === eventId && ownedBrandIds.has(te.tenant_id)
            ) ?? null;
          let brand: Tenant | null = tenantEvent
            ? prev.tenants.find((t) => t.id === tenantEvent?.tenant_id) ?? null
            : null;
          let isNewTenantEvent = false;
          let isNewBrand = false;

          if (ticket.role_type === 'merchant' && !tenantEvent) {
            isNewTenantEvent = true;
            const existingBooths = new Set(
              prev.tenant_events
                .filter((te) => te.event_id === eventId)
                .map((te) => te.booth_number.toUpperCase())
            );
            let cleanBoothNumber = payload.booth_number?.trim().toUpperCase() ?? '';
            if (cleanBoothNumber && existingBooths.has(cleanBoothNumber)) {
              // Same contract as the backend's 409 Conflict.
              throw new ApiHttpError(boothNumberTakenMessage(cleanBoothNumber), 409);
            }
            if (!cleanBoothNumber) {
              let idx = existingBooths.size + 1;
              while (existingBooths.has(`E-${String(idx).padStart(2, '0')}`)) idx += 1;
              cleanBoothNumber = `E-${String(idx).padStart(2, '0')}`;
            }

            if (payload.tenant_id) {
              brand = ownedBrands.find((b) => b.id === payload.tenant_id) ?? null;
              if (!brand) {
                throw new ApiHttpError('That brand was not found on your account.', 404);
              }
            } else if (ownedBrands.length > 0) {
              // Returning merchant: reuse the most recently active brand + its menu.
              brand = ownedBrands[0];
            } else {
              const brandName =
                payload.brand_name?.trim() || `${currentUser.username}'s Booth`;
              if (brandName.length < 2) {
                throw new ApiHttpError('Brand name must be at least 2 characters.', 422);
              }
              brand = {
                id: createUuid(),
                owner_user_id: currentUser.id,
                brand_name: brandName,
                description:
                  payload.brand_description?.trim() ||
                  'Independent creator booth at the event.',
                default_stamp_image_url: null,
                created_at: nowIso,
                updated_at: nowIso,
              };
              isNewBrand = true;
            }

            tenantEvent = {
              id: createUuid(),
              tenant_id: brand.id,
              event_id: eventId,
              booth_number: cleanBoothNumber,
              stamp_image_url: null,
              event_sales_idr: 0,
              unique_stamps_count: 0,
              total_buyers: 0,
              is_cold_bounty: false,
              cold_bounty_expires_at: null,
              cold_bounty_multiplier: null,
              is_hidden_bounty: false,
              hidden_bounty_bonus_idr: targetEvent.hidden_bounty_bonus_idr,
              created_at: nowIso,
              updated_at: nowIso,
            };
          }

          const joinedEventIds = new Set([
            ...prev.event_participants
              .filter((p) => p.user_id === currentUser.id)
              .map((p) => p.event_id),
            ...prev.tenant_events
              .filter((te) => ownedBrandIds.has(te.tenant_id))
              .map((te) => te.event_id),
            eventId,
          ]);

          const claimedTicket: TicketUid = {
            ...ticket,
            claimed_by_user_id: currentUser.id,
            claimed_at: ticket.claimed_at ?? nowIso,
          };

          // Role grants (idempotent): merchant access is global; staff tickets
          // grant access to this event only (same as the backend check-in).
          const grant = (
            assignments: DemoSeedDataset['user_role_assignments'],
            role: UserTypeCode,
            scopedEventId: string | null = null
          ) =>
            grantRole(assignments, {
              userId: currentUser.id,
              role,
              eventId: scopedEventId,
              createdAt: nowIso,
              createId: createUuid,
            });
          let nextAssignments = grant(prev.user_role_assignments, BUYER);
          if (ticket.role_type === MERCHANT) nextAssignments = grant(nextAssignments, MERCHANT);
          if (ticket.role_type === STAFF) nextAssignments = grant(nextAssignments, STAFF, eventId);

          const upgradingToMerchant = ticket.role_type === MERCHANT;
          const updatedUser: UserRecord = {
            ...toUserRecord(currentUser),
            active_view_mode: upgradingToMerchant
              ? 'merchant'
              : currentUser.active_view_mode,
            events_count: joinedEventIds.size,
            updated_at: nowIso,
          };

          const finalParticipant = participant;
          const finalCheckInStamp = checkInStamp;
          const finalTenantEvent = tenantEvent;
          const finalBrand = brand;

          const next: DemoSeedDataset = {
            ...prev,
            ticket_uids: prev.ticket_uids.map((t) =>
              t.id === ticket.id ? claimedTicket : t
            ),
            event_participants: isNewParticipant
              ? [...prev.event_participants, finalParticipant]
              : prev.event_participants,
            stamps: prev.stamps.some((s) => s.id === finalCheckInStamp.id)
              ? prev.stamps
              : [...prev.stamps, finalCheckInStamp],
            tenants:
              isNewBrand && finalBrand ? [...prev.tenants, finalBrand] : prev.tenants,
            tenant_events:
              isNewTenantEvent && finalTenantEvent
                ? [...prev.tenant_events, finalTenantEvent]
                : prev.tenant_events,
            users: prev.users.map((u) => (u.id === currentUser.id ? updatedUser : u)),
            user_role_assignments: nextAssignments,
          };

          return {
            next,
            result: {
              event: targetEvent,
              role_type: ticket.role_type,
              participant: finalParticipant,
              tenant: finalBrand,
              tenant_event: finalTenantEvent,
              is_new_brand: isNewBrand,
              check_in_stamp: finalCheckInStamp,
              ticket_uid: claimedTicket,
              user: hydrateUser(next, updatedUser),
              is_new_join: isNewParticipant || isNewTenantEvent,
            },
          };
        })
    );
  },

  /**
   * Phase 11: create the caller's reusable Tenant brand without joining an
   * event. Grants the merchant role (Visitor / Tenant switcher) and switches
   * the user to Tenant mode, exactly like POST /api/tenants.
   */
  async createTenantProfile(
    payload: CreateTenantProfileRequest,
    userId?: string
  ): Promise<TenantProfileResponse> {
    const body: CreateTenantProfileRequest = {
      brand_name: payload.brand_name.split(/\s+/).filter(Boolean).join(' '),
      description: payload.description?.trim() || undefined,
      qris_payload: payload.qris_payload ? normalizeQrisInput(payload.qris_payload) || undefined : undefined,
      social_handle: payload.social_handle?.trim() || undefined,
    };

    return requestWithFallback<TenantProfileResponse>(
      '/api/tenants',
      {
        method: 'POST',
        body: JSON.stringify(body),
      },
      () =>
        mutateLocalDataset((prev) => {
          const currentUser = prev.users.find((u) => u.id === resolveCurrentLocalUserId(userId));
          if (!currentUser) throw new ApiHttpError('Please sign in first.', 401);

          const brandName = body.brand_name;
          if (brandName.length < 2) {
            throw new ApiHttpError('Brand / Booth name must be at least 2 characters.', 422);
          }
          if (brandName.length > 100) {
            throw new ApiHttpError('Brand / Booth name must be at most 100 characters.', 422);
          }
          let qrisPayload: string | null = null;
          if (body.qris_payload) {
            const parsed = parseQris(body.qris_payload);
            if (!parsed.ok) throw new ApiHttpError(parsed.error, 422);
            qrisPayload = body.qris_payload;
          }
          const socialHandle = normalizeSocialHandle(body.social_handle);
          if (
            prev.tenants.some(
              (t) =>
                t.owner_user_id === currentUser.id &&
                t.brand_name.trim().toLowerCase() === brandName.toLowerCase()
            )
          ) {
            throw new ApiHttpError('You already have a Tenant brand with this name.', 409);
          }

          const nowIso = new Date().toISOString();
          const brand: Tenant = {
            id: createUuid(),
            owner_user_id: currentUser.id,
            brand_name: brandName,
            description: body.description || 'Independent creator booth.',
            default_stamp_image_url: null,
            qris_payload: qrisPayload,
            social_handle: socialHandle,
            created_at: nowIso,
            updated_at: nowIso,
          };
          const grant = (assignments: DemoSeedDataset['user_role_assignments'], role: UserTypeCode) =>
            grantRole(assignments, {
              userId: currentUser.id,
              role,
              eventId: null,
              createdAt: nowIso,
              createId: createUuid,
            });
          const nextAssignments = grant(grant(prev.user_role_assignments, BUYER), MERCHANT);
          const updatedUser: UserRecord = {
            ...toUserRecord(currentUser),
            active_view_mode: 'merchant',
            updated_at: nowIso,
          };
          const next: DemoSeedDataset = {
            ...prev,
            tenants: [...prev.tenants, brand],
            users: prev.users.map((u) => (u.id === currentUser.id ? updatedUser : u)),
            user_role_assignments: nextAssignments,
          };
          return { next, result: { user: hydrateUser(next, updatedUser), tenant: brand } };
        })
    );
  },

  async linkBooth(
    eventId: string,
    payload: LinkBoothRequest,
    userId?: string
  ): Promise<LinkBoothResponse> {
    const normalizedCode = payload.uid_code.trim().toUpperCase();
    const body = {
      uid_code: normalizedCode,
      booth_number: payload.booth_number?.trim() || undefined,
      tenant_id: payload.tenant_id || undefined,
      brand_name: payload.brand_name?.trim() || undefined,
      brand_description: payload.brand_description?.trim() || undefined,
    };

    return requestWithFallback<LinkBoothResponse>(
      `/api/events/${encodeURIComponent(eventId)}/link-booth`,
      {
        method: 'POST',
        body: JSON.stringify(body),
      },
      async () => {
        const dataset = loadLocalDataset();
        const ticket = dataset.ticket_uids.find(
          (t) =>
            t.event_id === eventId && t.uid_code.toUpperCase() === normalizedCode
        );
        if (!ticket) {
          throw new Error('Booth Event Ticket Code not found for this event.');
        }
        if (ticket.role_type !== 'merchant') {
          throw new Error(
            'This Event Ticket Code is an Attendee ticket. Please enter a Booth Event Ticket Code.'
          );
        }
        // Same order and status codes as the backend's link-booth.
        const linkUserId = resolveCurrentLocalUserId(userId);
        if (ticket.claimed_by_user_id && ticket.claimed_by_user_id !== linkUserId) {
          throw new ApiHttpError(
            'This Event Ticket Code has already been claimed by another attendee.',
            409
          );
        }
        const ownedBrandIds = new Set(
          findUserBrands(dataset, linkUserId).map((b) => b.id)
        );
        const existingBooth = dataset.tenant_events.find(
          (te) => te.event_id === eventId && ownedBrandIds.has(te.tenant_id)
        );
        if (existingBooth && ticket.claimed_by_user_id !== linkUserId) {
          const eventName = dataset.events.find((e) => e.id === eventId)?.name ?? 'this event';
          throw new ApiHttpError(alreadyHasBoothMessage(existingBooth.booth_number, eventName), 409);
        }

        // Same flow as check-in: reuse the user's brand, or create one if they have none.
        const joinRes = await apiClient.checkInEvent(eventId, body, userId);
        if (!joinRes.tenant_event || !joinRes.tenant || !joinRes.user) {
          throw new Error('Tenant booth could not be provisioned for this ticket.');
        }
        return {
          user: joinRes.user,
          tenant: joinRes.tenant,
          tenant_event: joinRes.tenant_event,
          is_new_brand: joinRes.is_new_brand,
          participant: joinRes.participant,
          check_in_stamp: joinRes.check_in_stamp,
          ticket_uid: joinRes.ticket_uid,
        };
      }
    );
  },

  /**
   * Partial booth update. Brand-level fields (brand_name, description,
   * default_stamp_image_url) apply to every event; booth_number and
   * stamp_image_url (per-event override, null clears) apply to this booth only.
   */
  async updateBoothProfile(
    tenantEventId: string,
    payload: UpdateBoothProfileRequest
  ): Promise<BoothEnvelope> {
    return requestWithFallback<BoothEnvelope>(
      `/api/booths/${encodeURIComponent(tenantEventId)}`,
      {
        method: 'PATCH',
        body: JSON.stringify(payload),
      },
      () =>
        mutateLocalDataset((prev) => {
          const nowIso = new Date().toISOString();
          const booth = prev.tenant_events.find((te) => te.id === tenantEventId);
          const brand = booth ? prev.tenants.find((t) => t.id === booth.tenant_id) : null;
          if (!booth || !brand) throw new ApiHttpError('Booth not found.', 404);

          const boothNumber = payload.booth_number?.trim().toUpperCase();
          if (
            boothNumber &&
            prev.tenant_events.some(
              (te) =>
                te.event_id === booth.event_id &&
                te.id !== booth.id &&
                te.booth_number.toUpperCase() === boothNumber
            )
          ) {
            throw new ApiHttpError(boothNumberTakenMessage(boothNumber), 409);
          }
          const brandName = payload.brand_name?.trim();
          if (
            brandName &&
            prev.tenants.some(
              (t) =>
                t.owner_user_id === brand.owner_user_id &&
                t.id !== brand.id &&
                t.brand_name.trim().toLowerCase() === brandName.toLowerCase()
            )
          ) {
            throw new ApiHttpError('You already have another brand with this name.', 409);
          }

          let qrisPayload = brand.qris_payload ?? null;
          if (payload.qris_payload !== undefined) {
            const raw = normalizeQrisInput(payload.qris_payload ?? '');
            if (raw) {
              const parsed = parseQris(raw);
              if (!parsed.ok) throw new ApiHttpError(parsed.error, 422);
            }
            qrisPayload = raw || null;
          }

          const socialHandle =
            payload.social_handle !== undefined
              ? normalizeSocialHandle(payload.social_handle)
              : brand.social_handle ?? null;

          const updatedBrand: Tenant = {
            ...brand,
            qris_payload: qrisPayload,
            social_handle: socialHandle,
            brand_name: brandName ?? brand.brand_name,
            description: payload.description?.trim() ?? brand.description,
            default_stamp_image_url:
              payload.default_stamp_image_url !== undefined
                ? payload.default_stamp_image_url?.trim() || null
                : brand.default_stamp_image_url,
            updated_at: nowIso,
          };
          const updatedBooth: TenantEvent = {
            ...booth,
            booth_number: boothNumber ?? booth.booth_number,
            stamp_image_url:
              payload.stamp_image_url !== undefined
                ? payload.stamp_image_url?.trim() || null
                : booth.stamp_image_url,
            updated_at: nowIso,
          };
          return {
            next: {
              ...prev,
              tenants: upsertById(prev.tenants, updatedBrand),
              tenant_events: upsertById(prev.tenant_events, updatedBooth),
            },
            result: { tenant: updatedBrand, tenant_event: updatedBooth },
          };
        })
    );
  },

  // Global brand menu (tenant_items keyed by tenants.id, shared by every event booth)
  async createBoothItem(
    tenantId: string,
    payload: {
      item_name: string;
      price_idr: number;
      sort_order?: number;
      is_active?: boolean;
      /** Phase 6: optional 1:1 tile photo. */
      image_url?: string | null;
      /** Phase 13: null / omitted = unlimited, 0 = Sold Out. */
      stock_qty?: number | null;
    }
  ): Promise<{ item: TenantItem }> {
    assertValidStock(payload.stock_qty);
    const imageUrl = payload.image_url ? cleanImageUrl(payload.image_url) : null;
    const body = { ...payload, image_url: undefined, ...(imageUrl ? { image_url: imageUrl } : {}) };
    return requestWithFallback<{ item: TenantItem }>(
      `/api/tenants/${encodeURIComponent(tenantId)}/items`,
      {
        method: 'POST',
        body: JSON.stringify(body),
      },
      () =>
        mutateLocalDataset((prev) => {
          const nextSort =
            payload.sort_order ??
            prev.tenant_items
              .filter((i) => i.tenant_id === tenantId)
              .reduce((max, i) => Math.max(max, i.sort_order), 0) + 1;

          const item: TenantItem = {
            id: createUuid(),
            tenant_id: tenantId,
            item_name: payload.item_name,
            price_idr: payload.price_idr,
            sort_order: nextSort,
            is_active: payload.is_active ?? true,
            image_url: imageUrl,
            stock_qty: payload.stock_qty ?? null,
            created_at: new Date().toISOString(),
          };
          return {
            next: { ...prev, tenant_items: [...prev.tenant_items, item] },
            result: { item },
          };
        })
    );
  },

  /** Editing a menu price never changes past receipts (transaction items are snapshots). */
  async updateBoothItem(
    tenantId: string,
    itemId: string,
    payload: {
      item_name?: string;
      price_idr?: number;
      is_active?: boolean;
      sort_order?: number;
      /** Phase 6: new 1:1 tile photo, or null to remove it. Omitted = unchanged. */
      image_url?: string | null;
      /** Phase 13: a count sets / restocks, null = unlimited, omitted = unchanged. */
      stock_qty?: number | null;
    }
  ): Promise<{ item: TenantItem }> {
    assertValidStock(payload.stock_qty);
    const body =
      payload.image_url === undefined
        ? payload
        : { ...payload, image_url: cleanImageUrl(payload.image_url) };
    return requestWithFallback<{ item: TenantItem }>(
      `/api/tenants/${encodeURIComponent(tenantId)}/items/${encodeURIComponent(itemId)}`,
      {
        method: 'PATCH',
        body: JSON.stringify(body),
      },
      () =>
        mutateLocalDataset((prev) => {
          let updated: TenantItem | null = null;
          const tenant_items = prev.tenant_items.map((i) => {
            if (i.id !== itemId || i.tenant_id !== tenantId) return i;
            updated = {
              ...i,
              ...body,
            };
            return updated;
          });
          if (!updated) throw new Error('Catalog item not found.');
          return { next: { ...prev, tenant_items }, result: { item: updated } };
        })
    );
  },

  async deleteBoothItem(
    tenantId: string,
    itemId: string
  ): Promise<{ ok: boolean; id: string }> {
    return requestWithFallback<{ ok: boolean; id: string }>(
      `/api/tenants/${encodeURIComponent(tenantId)}/items/${encodeURIComponent(itemId)}`,
      { method: 'DELETE' },
      () =>
        mutateLocalDataset((prev) => ({
          next: {
            ...prev,
            tenant_items: prev.tenant_items.filter((i) => i.id !== itemId),
            // Receipt snapshots stay; only their link to the deleted item is cleared.
            transactions: prev.transactions.map((tx) =>
              tx.items.some((line) => line.tenant_item_id === itemId)
                ? {
                    ...tx,
                    items: tx.items.map((line) =>
                      line.tenant_item_id === itemId
                        ? { ...line, tenant_item_id: null }
                        : line
                    ),
                  }
                : tx
            ),
          },
          result: { ok: true, id: itemId },
        }))
    );
  },

  // --------------------------------------------------------------------------
  // POS CHECKOUT & VOID REVERSAL
  // --------------------------------------------------------------------------

  async processPosCheckout(
    payload: PosCheckoutRequest,
    options: PosCheckoutOptions = {}
  ): Promise<PosCheckoutResponse> {
    const headers: Record<string, string> = {};
    if (options.idempotencyKey) {
      headers['Idempotency-Key'] = options.idempotencyKey;
    }
    return requestWithFallback<PosCheckoutResponse>(
      '/api/pos/checkout',
      {
        method: 'POST',
        body: JSON.stringify(payload),
        headers,
      },
      () =>
        mutateLocalDataset<PosCheckoutResponse>((prev) => {
          // Idempotent check for offline-synced client_tx_id
          const existingTx = prev.transactions.find(
            (tx) => tx.client_tx_id && tx.client_tx_id === payload.client_tx_id
          );
          if (existingTx) {
            const participant = existingTx.participant_id
              ? prev.event_participants.find((p) => p.id === existingTx.participant_id)
              : null;
            const booth = prev.tenant_events.find((te) => te.id === existingTx.tenant_event_id);
            if (!booth || (existingTx.participant_id && !participant)) {
              throw new Error('Participant or booth record not found.');
            }
            const unclaimed = !participant && Boolean(existingTx.claim_token);
            return {
              next: prev,
              result: {
                transaction: withoutClaimToken(existingTx),
                participant: participant ?? null,
                tenant_event: booth,
                unlocked_stamp: null,
                hidden_bounty_triggered: existingTx.hit_hidden_bounty,
                hidden_bounty_bonus_idr: existingTx.hidden_bounty_bonus_idr,
                claim_token: unclaimed ? existingTx.claim_token ?? null : null,
                claim_expires_at: unclaimed ? existingTx.claim_expires_at ?? null : null,
                // A replay never deducts again; it only reports current stock.
                stock_items: prev.tenant_items.filter((i) =>
                  existingTx.items.some((line) => line.tenant_item_id === i.id)
                ),
              },
            };
          }

          const event = prev.events.find((e) => e.id === payload.event_id);
          if (!event) throw new Error('Event not found.');
          if (event.status !== 'active') throw new Error('Event is not active.');

          const booth = prev.tenant_events.find(
            (te) => te.id === payload.tenant_event_id && te.event_id === payload.event_id
          );
          if (!booth) throw new Error('Booth not found for this event.');
          const brand = prev.tenants.find((t) => t.id === booth.tenant_id);

          const normalizedQr = (payload.buyer_qr_code ?? '').trim().toUpperCase();
          if (normalizedQr) {
            // Phase 12: a verified event re-checks the visitor's ticket unless a
            // POS pass scan let them through in the last 10 minutes.
            const pass = prev.event_participants.find(
              (p) => p.event_id === event.id && p.qr_code.toUpperCase() === normalizedQr
            );
            if (
              pass &&
              demoEnabledTicketingConfig(event.id) &&
              !hasRecentAllowedScan(loadDemoTicketingStore().logs, pass.id)
            ) {
              demoVerifyPass(pass, 'pos_pass_scan', true);
            }
          }
          if (!normalizedQr) {
            // Walk-up sale: book it on the booth, credit a visitor when claimed.
            const priced = priceCheckoutLines(
              payload.items ?? [],
              prev.tenant_items,
              booth.tenant_id,
              payload.actual_amount_idr
            );
            const stock = demoDeductStock(prev.tenant_items, priced.lines);
            const nowMs = Date.now();
            const fraud = validateAntiFraudAndCooldown({
              participantId: '',
              tenantEventId: booth.id,
              actualAmountIdr: priced.totalIdr,
              recentParticipantTransactions: [],
              recentTenantTransactions: prev.transactions.filter(
                (tx) => tx.event_id === event.id && tx.tenant_event_id === booth.id
              ),
              now: nowMs,
              options: { cooldownSeconds: 0 },
            });
            const nowIso = new Date(nowMs).toISOString();
            const txId = createUuid();
            const claimToken = createClaimToken();
            const claimExpiresAt = new Date(nowMs + CLAIM_TTL_SECONDS * 1000).toISOString();
            const walkUpTx: Transaction = {
              id: txId,
              client_tx_id: payload.client_tx_id,
              event_id: event.id,
              participant_id: null,
              tenant_event_id: booth.id,
              actual_amount_idr: priced.totalIdr,
              leaderboard_amount_idr: priced.totalIdr,
              multiplier_applied: 1,
              hit_hidden_bounty: false,
              hidden_bounty_bonus_idr: 0,
              status: 'completed',
              is_flagged: fraud.isFlagged,
              flag_reason: fraud.flagDescription,
              items: toTransactionItems(txId, priced.lines, nowIso),
              voided_at: null,
              voided_by_user_id: null,
              claim_token: claimToken,
              claim_expires_at: claimExpiresAt,
              claimed_at: null,
              created_at: nowIso,
            };
            const nextTransactions = [walkUpTx, ...prev.transactions];
            const updatedBooth: TenantEvent = {
              ...booth,
              event_sales_idr: booth.event_sales_idr + priced.totalIdr,
              total_buyers: countTotalBuyers(nextTransactions, booth.id),
              updated_at: nowIso,
            };
            return {
              next: {
                ...prev,
                transactions: nextTransactions,
                tenant_events: upsertById(prev.tenant_events, updatedBooth),
                tenant_items: stock.menu,
                users: prev.users.map((u) =>
                  brand && u.id === brand.owner_user_id
                    ? { ...u, lifetime_sales_idr: u.lifetime_sales_idr + priced.totalIdr }
                    : u
                ),
              },
              result: {
                transaction: withoutClaimToken(walkUpTx),
                participant: null,
                tenant_event: updatedBooth,
                unlocked_stamp: null,
                hidden_bounty_triggered: false,
                hidden_bounty_bonus_idr: 0,
                claim_token: claimToken,
                claim_expires_at: claimExpiresAt,
                stock_items: stock.touched,
              },
            };
          }
          const participant = prev.event_participants.find(
            (p) =>
              p.event_id === payload.event_id &&
              p.qr_code.toUpperCase() === normalizedQr
          );
          if (!participant) {
            throw new ApiHttpError(visitorQrNotRegisteredMessage(normalizedQr), 404);
          }

          // Same server-side pricing as POST /api/pos/checkout: menu prices, not client totals.
          const priced = priceCheckoutLines(
            payload.items ?? [],
            prev.tenant_items,
            booth.tenant_id,
            payload.actual_amount_idr
          );

          const recentParticipantTransactions = prev.transactions.filter(
            (tx) =>
              tx.event_id === event.id && tx.participant_id === participant.id
          );
          const recentTenantTransactions = prev.transactions.filter(
            (tx) => tx.event_id === event.id && tx.tenant_event_id === booth.id
          );
          const existingBoothStamp = prev.stamps.some(
            (s) =>
              s.event_id === event.id &&
              s.participant_id === participant.id &&
              s.tenant_event_id === booth.id &&
              s.stamp_type === 'booth'
          );

          const calc = calculateDualIdrCheckout({
            actualAmountIdr: priced.totalIdr,
            event,
            participant,
            booth,
            recentParticipantTransactions,
            recentTenantTransactions,
            existingBoothStamp,
            now: Date.now(),
          });

          if (!calc.allowed) {
            throw new Error(`COOLDOWN_ACTIVE: ${calc.blockReason ?? 'Wait 180s.'}`);
          }

          // Phase 13: all-or-nothing stock deduction (409 names the short item).
          const stock = demoDeductStock(prev.tenant_items, priced.lines);

          const nowIso = new Date().toISOString();
          const txId = createUuid();
          const newTx: Transaction = {
            id: txId,
            client_tx_id: payload.client_tx_id,
            event_id: event.id,
            participant_id: participant.id,
            tenant_event_id: booth.id,
            actual_amount_idr: calc.actualAmountIdr,
            leaderboard_amount_idr: calc.leaderboardAmountIdr,
            multiplier_applied: calc.multiplierApplied,
            hit_hidden_bounty: calc.hiddenBounty.triggered,
            hidden_bounty_bonus_idr: calc.hiddenBounty.bonusIdr,
            status: 'completed',
            is_flagged: calc.cooldown.isFlagged,
            flag_reason: calc.cooldown.flagDescription,
            items: toTransactionItems(txId, priced.lines, nowIso),
            voided_at: null,
            voided_by_user_id: null,
            created_at: nowIso,
          };

          const updatedParticipant: EventParticipant = {
            ...participant,
            actual_spent_idr: calc.newParticipantActualSpentIdr,
            leaderboard_idr: calc.newParticipantLeaderboardIdr,
            streak_expires_at: calc.newStreakExpiresAt,
            updated_at: nowIso,
          };

          const nextTransactions = [newTx, ...prev.transactions];
          const updatedBooth: TenantEvent = {
            ...booth,
            event_sales_idr: booth.event_sales_idr + calc.actualAmountIdr,
            unique_stamps_count:
              booth.unique_stamps_count + (calc.shouldUnlockBoothStamp ? 1 : 0),
            total_buyers: countTotalBuyers(nextTransactions, booth.id),
            updated_at: nowIso,
          };

          const unlockedStamp: Stamp | null = calc.shouldUnlockBoothStamp
            ? {
                id: createUuid(),
                event_id: event.id,
                participant_id: participant.id,
                tenant_event_id: booth.id,
                stamp_type: 'booth',
                unlocked_at: nowIso,
              }
            : null;

          const next: DemoSeedDataset = {
            ...prev,
            transactions: nextTransactions,
            event_participants: prev.event_participants.map((p) =>
              p.id === participant.id ? updatedParticipant : p
            ),
            tenant_events: upsertById(prev.tenant_events, updatedBooth),
            tenant_items: stock.menu,
            stamps: unlockedStamp ? [...prev.stamps, unlockedStamp] : prev.stamps,
            users: prev.users.map((u) => {
              if (u.id === participant.user_id) {
                return {
                  ...u,
                  lifetime_actual_spent_idr:
                    u.lifetime_actual_spent_idr + calc.actualAmountIdr,
                };
              }
              if (brand && u.id === brand.owner_user_id) {
                return {
                  ...u,
                  lifetime_sales_idr: u.lifetime_sales_idr + calc.actualAmountIdr,
                };
              }
              return u;
            }),
          };

          return {
            next,
            result: {
              transaction: newTx,
              participant: updatedParticipant,
              tenant_event: updatedBooth,
              unlocked_stamp: unlockedStamp,
              hidden_bounty_triggered: calc.hiddenBounty.triggered,
              hidden_bounty_bonus_idr: calc.hiddenBounty.bonusIdr,
              stock_items: stock.touched,
            },
          };
        })
    );
  },

  async reversePosTransaction(
    payload: PosReverseRequest,
    actorUserId?: string
  ): Promise<PosReverseResponse> {
    return requestWithFallback<PosReverseResponse>(
      '/api/pos/reverse',
      {
        method: 'POST',
        body: JSON.stringify(payload),
      },
      () =>
        mutateLocalDataset((prev) => {
          const tx = prev.transactions.find((t) => t.id === payload.transaction_id);
          if (!tx) throw new Error('Transaction not found.');

          const event = prev.events.find((e) => e.id === tx.event_id);
          if (!event) throw new Error('Event not found.');

          const currentUserId = actorUserId ?? getLocalSessionUserId();
          const currentUser = currentUserId
            ? prev.users.find((u) => u.id === currentUserId)
            : null;
          const providedPin = payload.admin_void_pin?.trim() ?? '';

          const actorIsOrganizer = currentUser ? isOrganizer(hydrateUser(prev, currentUser)) : false;
          // Mirrors backend void_guard: booth owners always need the PIN,
          // organizers only when they type one; 5 failures/60s -> 429.
          const checksPin = Boolean(providedPin) || !actorIsOrganizer;
          const limiterKey = currentUserId ?? 'anonymous';
          if (checksPin) {
            const retryAfter = demoVoidPinLimiter.retryAfterSeconds(limiterKey);
            if (retryAfter !== null) {
              throw new ApiHttpError(voidPinLockedMessage(retryAfter), 429);
            }
            if (!voidPinMatches(providedPin, event.admin_void_pin)) {
              demoVoidPinLimiter.recordFailure(limiterKey);
              throw new ApiHttpError(INVALID_VOID_PIN_MESSAGE, 403);
            }
            demoVoidPinLimiter.reset(limiterKey);
          }

          // An unclaimed walk-up sale has no visitor: only booth totals move.
          const participant = tx.participant_id
            ? prev.event_participants.find((p) => p.id === tx.participant_id) ?? null
            : null;
          const booth = prev.tenant_events.find((te) => te.id === tx.tenant_event_id);
          if (!booth || (tx.participant_id && !participant)) {
            throw new Error('Participant or booth record not found.');
          }
          const brand = prev.tenants.find((t) => t.id === booth.tenant_id);

          const participantTxs = participant
            ? prev.transactions.filter(
                (item) =>
                  item.event_id === tx.event_id &&
                  item.participant_id === tx.participant_id
              )
            : [];
          const boothStamp = participant
            ? prev.stamps.find(
                (s) =>
                  s.event_id === tx.event_id &&
                  s.participant_id === tx.participant_id &&
                  s.tenant_event_id === tx.tenant_event_id &&
                  s.stamp_type === 'booth'
              )
            : undefined;

          const reversal = evaluateVoidReversal({
            transactionToVoid: tx,
            eventMinStampSpendIdr: event.min_stamp_spend_idr,
            participantRemainingTransactions: participantTxs,
            participantHasBoothStamp: Boolean(boothStamp),
          });
          if (!reversal.valid) {
            throw new Error(reversal.errorReason ?? 'Cannot void transaction.');
          }

          // Voids only flip status; the receipt line items stay untouched.
          const nowIso = new Date().toISOString();
          const voidedTx: Transaction = {
            ...tx,
            status: 'voided',
            is_flagged: false,
            voided_at: nowIso,
            voided_by_user_id: currentUserId ?? null,
          };

          const updatedParticipant: EventParticipant | null = participant
            ? {
                ...participant,
                actual_spent_idr: Math.max(
                  0,
                  participant.actual_spent_idr - reversal.deductActualIdr
                ),
                leaderboard_idr: Math.max(
                  0,
                  participant.leaderboard_idr - reversal.deductLeaderboardIdr
                ),
                updated_at: nowIso,
              }
            : null;

          const nextTransactions = prev.transactions.map((item) =>
            item.id === tx.id ? voidedTx : item
          );

          const updatedBooth: TenantEvent = {
            ...booth,
            total_buyers: countTotalBuyers(nextTransactions, booth.id),
            event_sales_idr: Math.max(0, booth.event_sales_idr - reversal.deductActualIdr),
            unique_stamps_count: Math.max(
              0,
              booth.unique_stamps_count - (reversal.shouldReverseBoothStamp ? 1 : 0)
            ),
            updated_at: nowIso,
          };

          const reversedStampId =
            reversal.shouldReverseBoothStamp && boothStamp ? boothStamp.id : null;
          // Phase 13: sold units go back on the shelf (tracked items only).
          const restored = restoreStock(prev.tenant_items, tx.items);

          const next: DemoSeedDataset = {
            ...prev,
            transactions: nextTransactions,
            event_participants: updatedParticipant
              ? prev.event_participants.map((p) =>
                  p.id === updatedParticipant.id ? updatedParticipant : p
                )
              : prev.event_participants,
            tenant_events: upsertById(prev.tenant_events, updatedBooth),
            tenant_items: restored.menu,
            stamps: reversedStampId
              ? prev.stamps.filter((s) => s.id !== reversedStampId)
              : prev.stamps,
            users: prev.users.map((u) => {
              if (participant && u.id === participant.user_id) {
                return {
                  ...u,
                  lifetime_actual_spent_idr: Math.max(
                    0,
                    u.lifetime_actual_spent_idr - reversal.deductActualIdr
                  ),
                };
              }
              if (brand && u.id === brand.owner_user_id) {
                return {
                  ...u,
                  lifetime_sales_idr: Math.max(0, u.lifetime_sales_idr - reversal.deductActualIdr),
                };
              }
              return u;
            }),
          };

          return {
            next,
            result: {
              transaction: withoutClaimToken(voidedTx),
              participant: updatedParticipant,
              tenant_event: updatedBooth,
              reversed_stamp_id: reversedStampId,
              deduct_actual_idr: reversal.deductActualIdr,
              deduct_leaderboard_idr: reversal.deductLeaderboardIdr,
              stock_items: restored.touched,
            },
          };
        })
    );
  },

  // --------------------------------------------------------------------------
  // WALK-UP CLAIM RECEIPTS (Phase 10)
  // --------------------------------------------------------------------------

  /**
   * Bind an unclaimed walk-up sale to the signed-in visitor's pass.
   * 404 unknown · 409 claimed by someone else · 410 expired / voided ·
   * 428 no pass for the event yet (token not consumed).
   */
  async claimOrder(claimToken: string, userId?: string): Promise<ClaimOrderResponse> {
    return requestWithFallback<ClaimOrderResponse>(
      '/api/orders/claim',
      { method: 'POST', body: JSON.stringify({ claim_token: claimToken }) },
      () => {
        type ClaimMutation = {
          response: ClaimOrderResponse;
          notice: { eventId: string; data: Partial<LiveEvent> } | null;
        };
        const result = mutateLocalDataset<ClaimMutation>((prev) => {
          const me = userId ?? getLocalSessionUserId();
          if (!me) throw new ApiHttpError('Please sign in to claim this receipt.', 401);
          const token = claimToken.trim();
          const tx = token ? prev.transactions.find((t) => t.claim_token === token) : undefined;
          if (!tx) throw new ApiHttpError(CLAIM_NOT_FOUND_MESSAGE, 404);
          const event = prev.events.find((e) => e.id === tx.event_id);
          const booth = prev.tenant_events.find((te) => te.id === tx.tenant_event_id);
          const brand = booth ? prev.tenants.find((t) => t.id === booth.tenant_id) : undefined;
          if (!event || !booth) throw new ApiHttpError(CLAIM_NOT_FOUND_MESSAGE, 404);
          if (tx.status === 'voided') throw new ApiHttpError(CLAIM_VOIDED_MESSAGE, 410);

          const receipt = (
            claimed: Transaction,
            participant: EventParticipant,
            unlocked: Stamp | null,
            alreadyHad: boolean,
            newly: boolean
          ): ClaimOrderResponse => ({
            transaction: withoutClaimToken(claimed),
            participant,
            event_id: event.id,
            event_name: event.name,
            tenant_event_id: booth.id,
            booth_number: booth.booth_number,
            brand_name: brand?.brand_name ?? 'Booth',
            unlocked_stamp: unlocked,
            already_had_stamp: alreadyHad,
            stamp_min_spend_idr: event.min_stamp_spend_idr,
            hidden_bounty_triggered: claimed.hit_hidden_bounty,
            hidden_bounty_bonus_idr: claimed.hidden_bounty_bonus_idr,
            newly_claimed: newly,
          });

          if (tx.participant_id) {
            const owner = prev.event_participants.find((p) => p.id === tx.participant_id);
            if (owner && owner.user_id === me) {
              const stamp =
                prev.stamps.find(
                  (s) =>
                    s.participant_id === owner.id &&
                    s.tenant_event_id === booth.id &&
                    s.stamp_type === 'booth'
                ) ?? null;
              return { next: prev, result: { response: receipt(tx, owner, stamp, false, false), notice: null } };
            }
            throw new ApiHttpError(CLAIM_TAKEN_MESSAGE, 409);
          }
          if (!tx.claim_expires_at || Date.parse(tx.claim_expires_at) <= Date.now()) {
            throw new ApiHttpError(CLAIM_EXPIRED_MESSAGE, 410);
          }
          const passBeforeCheck = prev.event_participants.find(
            (p) => p.event_id === event.id && p.user_id === me
          );
          if (!passBeforeCheck) throw new ApiHttpError(checkInRequiredMessage(event.name), 428);
          // Phase 12: fresh ticket lookup before binding; a throw here leaves
          // the claim token untouched (nothing is saved), like the backend.
          const ticketCheck = demoVerifyPass(passBeforeCheck, 'claim_receipt_qr', true);
          const participant = ticketCheck?.participant ?? passBeforeCheck;

          const existingStamp = prev.stamps.some(
            (s) =>
              s.event_id === event.id &&
              s.participant_id === participant.id &&
              s.tenant_event_id === booth.id &&
              s.stamp_type === 'booth'
          );
          // Credit as of the moment of sale; no cooldown (the sale already happened).
          const calc = calculateDualIdrCheckout({
            actualAmountIdr: tx.actual_amount_idr,
            event,
            participant,
            booth,
            recentParticipantTransactions: prev.transactions.filter(
              (t) => t.event_id === event.id && t.participant_id === participant.id
            ),
            recentTenantTransactions: [],
            existingBoothStamp: existingStamp,
            now: Date.parse(tx.created_at),
            options: { cooldownSeconds: 0 },
          });

          const nowIso = new Date().toISOString();
          const claimed: Transaction = {
            ...tx,
            participant_id: participant.id,
            claimed_at: nowIso,
            leaderboard_amount_idr: calc.leaderboardAmountIdr,
            multiplier_applied: calc.multiplierApplied,
            hit_hidden_bounty: calc.hiddenBounty.triggered,
            hidden_bounty_bonus_idr: calc.hiddenBounty.bonusIdr,
            is_flagged: tx.is_flagged || calc.cooldown.isFlagged,
            flag_reason: mergeFlagReasons(tx.flag_reason, calc.cooldown.flagDescription),
          };
          const updatedParticipant: EventParticipant = {
            ...participant,
            actual_spent_idr: participant.actual_spent_idr + calc.actualAmountIdr,
            leaderboard_idr: participant.leaderboard_idr + calc.leaderboardAmountIdr,
            streak_expires_at: calc.newStreakExpiresAt,
            updated_at: nowIso,
          };
          const unlocked: Stamp | null = calc.shouldUnlockBoothStamp
            ? {
                id: createUuid(),
                event_id: event.id,
                participant_id: participant.id,
                tenant_event_id: booth.id,
                stamp_type: 'booth',
                unlocked_at: nowIso,
              }
            : null;
          const nextTransactions = prev.transactions.map((t) => (t.id === tx.id ? claimed : t));
          const updatedBooth: TenantEvent = {
            ...booth,
            unique_stamps_count: booth.unique_stamps_count + (unlocked ? 1 : 0),
            total_buyers: countTotalBuyers(nextTransactions, booth.id),
            updated_at: nowIso,
          };
          const meRecord = prev.users.find((u) => u.id === me);
          return {
            next: {
              ...prev,
              transactions: nextTransactions,
              event_participants: prev.event_participants.map((p) =>
                p.id === participant.id ? updatedParticipant : p
              ),
              tenant_events: upsertById(prev.tenant_events, updatedBooth),
              stamps: unlocked ? [...prev.stamps, unlocked] : prev.stamps,
              users: prev.users.map((u) =>
                u.id === me
                  ? { ...u, lifetime_actual_spent_idr: u.lifetime_actual_spent_idr + calc.actualAmountIdr }
                  : u
              ),
            },
            result: {
              response: {
                ...receipt(claimed, updatedParticipant, unlocked, existingStamp, true),
                ticket_verification: ticketCheck?.verification ?? null,
              },
              notice: {
                eventId: event.id,
                data: {
                  transaction_id: tx.id,
                  tenant_event_id: booth.id,
                  order_id: tx.id,
                  booth_id: booth.id,
                  visitor_username: leaderboardHandle(meRecord),
                  claimed_at: nowIso,
                } as Partial<LiveEvent>,
              },
            },
          };
        });
        if (result.notice) publishDemoLiveEvent('order.claimed', result.notice.eventId, result.notice.data);
        return result.response;
      }
    );
  },

  /**
   * Booth owner / organizer: undo a (sniped) walk-up claim, reverse the
   * visitor's credit and booth stamp, and get a fresh 3-minute claim token.
   * Also re-issues an expired, never-claimed Claim QR.
   */
  async revokeOrderClaim(orderId: string, actorUserId?: string): Promise<RevokeClaimResponse> {
    return requestWithFallback<RevokeClaimResponse>(
      `/api/orders/${encodeURIComponent(orderId)}/revoke-claim`,
      { method: 'POST' },
      () => {
        const result = mutateLocalDataset<{ eventId: string; response: RevokeClaimResponse }>((prev) => {
          const tx = prev.transactions.find((t) => t.id === orderId);
          if (!tx) throw new ApiHttpError('Order not found.', 404);
          const booth = prev.tenant_events.find((te) => te.id === tx.tenant_event_id);
          const brand = booth ? prev.tenants.find((t) => t.id === booth.tenant_id) : undefined;
          const event = prev.events.find((e) => e.id === tx.event_id);
          if (!booth || !event) throw new ApiHttpError('Order not found.', 404);

          const actorId = actorUserId ?? getLocalSessionUserId();
          const actor = actorId ? prev.users.find((u) => u.id === actorId) : undefined;
          const actorIsOrganizer = actor ? isOrganizer(hydrateUser(prev, actor)) : false;
          if (!actorIsOrganizer && brand?.owner_user_id !== actorId) {
            throw new ApiHttpError("You do not have permission to manage this booth's orders.", 403);
          }
          if (!tx.claim_token) throw new ApiHttpError(NOT_WALK_UP_MESSAGE, 409);
          if (tx.status === 'voided') throw new ApiHttpError(CLAIM_VOIDED_MESSAGE, 410);

          const nowMs = Date.now();
          const nowIso = new Date(nowMs).toISOString();
          let next: DemoSeedDataset = prev;
          let updatedParticipant: EventParticipant | null = null;
          let reversedStampId: string | null = null;
          let uniqueStampsDelta = 0;

          const participant = tx.participant_id
            ? prev.event_participants.find((p) => p.id === tx.participant_id)
            : undefined;
          if (participant) {
            const boothStamp = prev.stamps.find(
              (s) =>
                s.participant_id === participant.id &&
                s.tenant_event_id === booth.id &&
                s.stamp_type === 'booth'
            );
            const reversal = evaluateVoidReversal({
              transactionToVoid: tx,
              eventMinStampSpendIdr: event.min_stamp_spend_idr,
              participantRemainingTransactions: prev.transactions.filter(
                (t) => t.event_id === event.id && t.participant_id === participant.id
              ),
              participantHasBoothStamp: Boolean(boothStamp),
            });
            if (reversal.shouldReverseBoothStamp && boothStamp) {
              reversedStampId = boothStamp.id;
              uniqueStampsDelta = -1;
            }
            updatedParticipant = {
              ...participant,
              actual_spent_idr: Math.max(0, participant.actual_spent_idr - reversal.deductActualIdr),
              leaderboard_idr: Math.max(0, participant.leaderboard_idr - reversal.deductLeaderboardIdr),
              updated_at: nowIso,
            };
            const changed = updatedParticipant;
            next = {
              ...next,
              event_participants: next.event_participants.map((p) => (p.id === changed.id ? changed : p)),
              stamps: reversedStampId ? next.stamps.filter((s) => s.id !== reversedStampId) : next.stamps,
              users: next.users.map((u) =>
                u.id === participant.user_id
                  ? {
                      ...u,
                      lifetime_actual_spent_idr: Math.max(
                        0,
                        u.lifetime_actual_spent_idr - reversal.deductActualIdr
                      ),
                    }
                  : u
              ),
            };
          }

          const claimToken = createClaimToken();
          const reissued: Transaction = {
            ...tx,
            participant_id: null,
            claimed_at: null,
            claim_token: claimToken,
            claim_expires_at: new Date(nowMs + CLAIM_TTL_SECONDS * 1000).toISOString(),
            leaderboard_amount_idr: tx.actual_amount_idr,
            multiplier_applied: 1,
            hit_hidden_bounty: false,
            hidden_bounty_bonus_idr: 0,
          };
          const nextTransactions = next.transactions.map((t) => (t.id === tx.id ? reissued : t));
          const updatedBooth: TenantEvent = {
            ...booth,
            unique_stamps_count: Math.max(0, booth.unique_stamps_count + uniqueStampsDelta),
            total_buyers: countTotalBuyers(nextTransactions, booth.id),
            updated_at: nowIso,
          };
          next = {
            ...next,
            transactions: nextTransactions,
            tenant_events: upsertById(next.tenant_events, updatedBooth),
          };
          return {
            next,
            result: {
              eventId: event.id,
              response: {
                transaction: withoutClaimToken(reissued),
                tenant_event: updatedBooth,
                claim_token: claimToken,
                claim_expires_at: reissued.claim_expires_at as string,
                participant: updatedParticipant,
                reversed_stamp_id: reversedStampId,
              },
            },
          };
        });
        publishDemoLiveEvent('order.claim_revoked', result.eventId, {
          transaction_id: orderId,
          tenant_event_id: result.response.tenant_event.id,
          order_id: orderId,
          booth_id: result.response.tenant_event.id,
        });
        return result.response;
      }
    );
  },

  // --------------------------------------------------------------------------
  // MEETUPS & ANNOUNCEMENTS
  // --------------------------------------------------------------------------

  async getEventMeetups(eventId: string): Promise<MeetupsListResponse> {
    return requestWithFallback<MeetupsListResponse>(
      `/api/events/${encodeURIComponent(eventId)}/meetups`,
      { method: 'GET' },
      () => {
        const { messages, removed } = mutateLocalDataset((prev) => {
          const { kept, removed } = purgeFinishedMeetups(prev.event_chat_messages, Date.now(), eventId);
          return {
            next: removed.length > 0 ? { ...prev, event_chat_messages: kept } : prev,
            result: { messages: kept.filter((m) => m.event_id === eventId), removed },
          };
        });
        for (const m of removed) {
          publishDemoLiveEvent('meetup.deleted', eventId, { message_id: m.id });
        }
        return { event_id: eventId, messages };
      }
    );
  },

  async createMeetupMessage(
    eventId: string,
    payload: CreateMeetupRequest,
    actorUser?: User
  ): Promise<{ message: EventChatMessage }> {
    return requestWithFallback<{ message: EventChatMessage }>(
      `/api/events/${encodeURIComponent(eventId)}/meetups`,
      {
        method: 'POST',
        body: JSON.stringify(payload),
      },
      () =>
        mutateLocalDataset((prev) => {
          const userId = actorUser?.id ?? resolveCurrentLocalUserId();
          const user =
            actorUser ?? prev.users.find((u) => u.id === userId) ?? null;
          if (!user) throw new Error('Authentication required.');

          const nowMs = Date.now();
          const isMeetup = payload.message_type === 'looking_for';
          const durationMinutes = isMeetup
            ? clampMeetupDuration(payload.duration_minutes ?? MEETUP_DURATION_DEFAULT_MINUTES) ??
              MEETUP_DURATION_DEFAULT_MINUTES
            : null;

          const message: EventChatMessage = {
            id: createUuid(),
            event_id: eventId,
            sender_user_id: user.id,
            sender_username: user.username,
            sender_role:
              payload.sender_role ??
              (payload.message_type === 'admin_announcement'
                ? 'organizer'
                : 'buyer'),
            message_type: payload.message_type,
            announcement_text: payload.announcement_text ?? null,
            target_character: payload.target_character ?? null,
            target_location: payload.target_location ?? null,
            target_activity: payload.target_activity ?? null,
            interested_user_ids: [],
            is_pinned: isMeetup ? false : Boolean(payload.is_pinned),
            // Official announcements never get a timer.
            expires_at:
              durationMinutes === null ? null : computeMeetupExpiresAt(nowMs, durationMinutes),
            closed_at: null,
            created_at: new Date(nowMs).toISOString(),
          };

          // Phase 14: expired posts never pile up in the local store either.
          const { kept } = purgeFinishedMeetups(prev.event_chat_messages, nowMs, eventId);
          return {
            next: {
              ...prev,
              event_chat_messages: [message, ...kept],
            },
            result: { message },
          };
        })
    );
  },

  async toggleMeetupInterest(
    messageId: string,
    userId?: string
  ): Promise<{ message: EventChatMessage; interested: boolean }> {
    return requestWithFallback<{ message: EventChatMessage; interested: boolean }>(
      `/api/meetups/${encodeURIComponent(messageId)}/interest`,
      {
        method: 'POST',
        body: JSON.stringify({}),
      },
      () => {
        const outcome = mutateLocalDataset<
          | { kind: 'ended'; message: EventChatMessage }
          | { kind: 'ok'; message: EventChatMessage; interested: boolean }
        >((prev) => {
          const actorId = resolveCurrentLocalUserId(userId);
          const target = prev.event_chat_messages.find((m) => m.id === messageId);
          if (!target) throw new ApiHttpError('Meetup post not found.', 404);
          if (target.message_type === 'looking_for' && getMeetupStatus(target, Date.now()) !== 'active') {
            // Phase 14: a finished meetup is deleted the moment anyone touches it.
            return {
              next: {
                ...prev,
                event_chat_messages: prev.event_chat_messages.filter((m) => m.id !== messageId),
              },
              result: { kind: 'ended', message: target },
            };
          }
          const exists = target.interested_user_ids.includes(actorId);
          const updated: EventChatMessage = {
            ...target,
            interested_user_ids: exists
              ? target.interested_user_ids.filter((id) => id !== actorId)
              : [...target.interested_user_ids, actorId],
          };
          return {
            next: {
              ...prev,
              event_chat_messages: prev.event_chat_messages.map((m) => (m.id === messageId ? updated : m)),
            },
            result: { kind: 'ok', message: updated, interested: !exists },
          };
        });
        if (outcome.kind === 'ended') {
          publishDemoLiveEvent('meetup.deleted', outcome.message.event_id, { message_id: messageId });
          throw new ApiHttpError('This meetup has ended.', 409);
        }
        return { message: outcome.message, interested: outcome.interested };
      }
    );
  },

  /**
   * POST /api/events/{eventId}/meetups/{messageId}/close. Phase 14: closing
   * PERMANENTLY DELETES the meetup (no "ended" copy is kept). Only its poster
   * or an organizer may (403 otherwise); announcements never close; a meetup
   * that is already gone is a 404.
   */
  async closeMeetup(
    eventId: string,
    messageId: string,
    actorUser?: User
  ): Promise<MeetupDeletedResponse> {
    return requestWithFallback<MeetupDeletedResponse>(
      `/api/events/${encodeURIComponent(eventId)}/meetups/${encodeURIComponent(messageId)}/close`,
      { method: 'POST', body: JSON.stringify({}) },
      () => {
        const res = mutateLocalDataset((prev) => {
          const actorId = actorUser?.id ?? resolveCurrentLocalUserId();
          const actorRecord = prev.users.find((u) => u.id === actorId);
          const actor = actorUser ?? (actorRecord ? hydrateUser(prev, actorRecord) : null);
          if (!actor) throw new ApiHttpError('Authentication required.', 401);

          const target = prev.event_chat_messages.find(
            (m) => m.id === messageId && m.event_id === eventId
          );
          if (!target) throw new ApiHttpError('Meetup post not found.', 404);
          if (target.message_type !== 'looking_for') {
            throw new ApiHttpError('Official announcements cannot be closed.', 403);
          }
          if (!canCloseMeetup(target, actor.id, isOrganizer(actor))) {
            throw new ApiHttpError('Only the poster or an organizer can close this meetup.', 403);
          }
          return {
            next: {
              ...prev,
              event_chat_messages: prev.event_chat_messages.filter((m) => m.id !== messageId),
            },
            result: { ok: true, deleted: true, message_id: messageId, event_id: eventId },
          };
        });
        publishDemoLiveEvent('meetup.deleted', eventId, { message_id: messageId });
        return res;
      }
    );
  },

  // --------------------------------------------------------------------------
  // ORGANIZER COMMAND CENTER ENDPOINTS
  // --------------------------------------------------------------------------

  async createEvent(
    payload: {
      name: string;
      description: string;
      min_stamp_spend_idr: number;
      admin_void_pin: string;
      cold_bounty_multiplier?: number;
      hidden_bounty_bonus_idr?: number;
      venue_zones?: string[];
      meetup_locations?: string[];
      /** Phase 15: optional 3rd-party ticketing API, saved with the event. */
      ticketing_verification?: TicketingConfigInput | null;
    } & EventScheduleInput,
    createdByUserId?: string
  ): Promise<{ event: Event }> {
    let schedule: EventSchedule;
    try {
      schedule = normalizeEventSchedule(payload);
    } catch (err) {
      // Same 422 the backend returns for a bad date range / overlong text.
      throw new ApiHttpError(err instanceof Error ? err.message : 'Invalid event schedule.', 422);
    }
    const { ticketing_verification: ticketing, ...eventFields } = payload;
    const body = { ...eventFields, ...schedule, ticketing_verification: ticketing ?? null };
    const response = await requestWithFallback<{ event: Event }>(
      '/api/organizer/events',
      {
        method: 'POST',
        body: JSON.stringify(body),
      },
      () => {
        // Phase 15: validate the ticketing config first, so a bad config
        // creates nothing (same as the backend's single transaction).
        const newEventId = createUuid();
        const ticketingView = ticketing
          ? demoConfigFromInput(newEventId, ticketing, defaultConfigView(newEventId))
          : null;
        const created = mutateLocalDataset((prev) => {
          const nowIso = new Date().toISOString();
          const newEvent: Event = {
            id: newEventId,
            name: payload.name,
            description: payload.description,
            status: 'draft',
            min_stamp_spend_idr: payload.min_stamp_spend_idr,
            admin_void_pin: payload.admin_void_pin,
            cold_bounty_multiplier: payload.cold_bounty_multiplier ?? 1.25,
            hidden_bounty_bonus_idr: payload.hidden_bounty_bonus_idr ?? 25000,
            venue_zones: payload.venue_zones ?? [
              'Main Stage',
              'Photo Zone A',
              'Photo Zone B',
              'Cosplay Lounge',
            ],
            meetup_locations:
              payload.meetup_locations ?? [...DEFAULT_MEETUP_LOCATIONS],
            event_date: nowIso,
            ...schedule,
            started_at: null,
            ended_at: null,
            created_by: createdByUserId ?? getLocalSessionUserId(),
            created_at: nowIso,
            updated_at: nowIso,
          };
          if (ticketingView) {
            newEvent.ticketing_provider_type = ticketingView.provider_type;
            newEvent.ticketing_enabled = ticketingView.enabled;
          }
          return {
            next: { ...prev, events: [newEvent, ...prev.events] },
            result: { event: newEvent },
          };
        });
        if (ticketingView) {
          const store = loadDemoTicketingStore();
          saveDemoTicketingStore({ ...store, configs: { ...store.configs, [newEventId]: ticketingView } });
        }
        return created;
      }
    );
    return { event: normalizeEventMeetupLocations(response.event) };
  },

  async updateEventMeetupLocations(
    eventId: string,
    meetupLocations: string[]
  ): Promise<{ event: Event }> {
    const response = await requestWithFallback<{ event: Event }>(
      `/api/organizer/events/${encodeURIComponent(eventId)}`,
      {
        method: 'PATCH',
        body: JSON.stringify({ meetup_locations: meetupLocations }),
      },
      () =>
        mutateLocalDataset((prev) => {
          let updatedEvent: Event | null = null;
          const events = prev.events.map((event) => {
            if (event.id !== eventId) return event;
            updatedEvent = {
              ...event,
              meetup_locations: [...meetupLocations],
              updated_at: new Date().toISOString(),
            };
            return updatedEvent;
          });
          if (!updatedEvent) throw new Error('Event not found.');
          return {
            next: { ...prev, events },
            result: { event: updatedEvent },
          };
        })
    );
    return { event: normalizeEventMeetupLocations(response.event) };
  },

  async updateEventStatus(
    eventId: string,
    status: 'active' | 'archived',
    actorUser?: User
  ): Promise<{ event: Event; welcome_announcement: EventChatMessage | null }> {
    return requestWithFallback<{
      event: Event;
      welcome_announcement: EventChatMessage | null;
    }>(
      `/api/organizer/events/${encodeURIComponent(eventId)}/status`,
      {
        method: 'PATCH',
        body: JSON.stringify({ status }),
      },
      () =>
        mutateLocalDataset((prev) => {
          const nowIso = new Date().toISOString();
          let updatedEvent: Event | null = null;
          const events = prev.events.map((item) => {
            if (item.id !== eventId) return item;
            updatedEvent = {
              ...item,
              status,
              started_at:
                status === 'active' ? item.started_at ?? nowIso : item.started_at,
              ended_at: status === 'archived' ? nowIso : item.ended_at,
              updated_at: nowIso,
            };
            return updatedEvent;
          });
          if (!updatedEvent) throw new Error('Event not found.');

          const targetEv: Event = updatedEvent;
          let welcomeAnnouncement: EventChatMessage | null = null;
          const actor =
            actorUser ??
            prev.users.find((u) => u.id === getLocalSessionUserId()) ??
            null;

          if (status === 'active' && actor) {
            const hasAnnouncement = prev.event_chat_messages.some(
              (m) =>
                m.event_id === targetEv.id &&
                m.message_type === 'admin_announcement'
            );
            if (!hasAnnouncement) {
              welcomeAnnouncement = {
                id: createUuid(),
                event_id: targetEv.id,
                sender_user_id: actor.id,
                sender_username: actor.username,
                sender_role: 'organizer',
                message_type: 'admin_announcement',
                announcement_text: `Welcome to ${targetEv.name}! Collect booth stamps (${formatIdr(
                  targetEv.min_stamp_spend_idr
                )}+ per booth) and visit 3 booths in 60 minutes for a 1.25x streak boost!`,
                target_character: null,
                target_location: null,
                target_activity: null,
                interested_user_ids: [],
                is_pinned: true,
                created_at: nowIso,
              };
            }
          }

          return {
            next: {
              ...prev,
              events,
              event_chat_messages: welcomeAnnouncement
                ? [welcomeAnnouncement, ...prev.event_chat_messages]
                : prev.event_chat_messages,
            },
            result: {
              event: targetEv,
              welcome_announcement: welcomeAnnouncement,
            },
          };
        })
    );
  },

  async createEventTickets(
    eventId: string,
    payload:
      | { mode: 'generate'; role_type: TicketRoleType; count: number }
      | {
          mode: 'import';
          tickets: Array<{ uid_code: string; role_type: TicketRoleType }>;
        }
  ): Promise<{ tickets: TicketUid[] }> {
    return requestWithFallback<{ tickets: TicketUid[] }>(
      `/api/organizer/events/${encodeURIComponent(eventId)}/tickets`,
      {
        method: 'POST',
        body: JSON.stringify(payload),
      },
      () =>
        mutateLocalDataset((prev) => {
          const existingSet = new Set(
            prev.ticket_uids.map((t) => t.uid_code.toUpperCase())
          );
          const nowIso = new Date().toISOString();

          let newRows: TicketUid[] = [];
          if (payload.mode === 'generate') {
            const count = Math.max(1, Math.min(50, payload.count));
            newRows = Array.from({ length: count }, () => ({
              id: createUuid(),
              event_id: eventId,
              uid_code: generateTicketCode(payload.role_type, existingSet),
              role_type: payload.role_type,
              claimed_by_user_id: null,
              claimed_at: null,
              created_at: nowIso,
            }));
          } else {
            for (const row of payload.tickets) {
              const cleanCode = row.uid_code.trim().toUpperCase();
              if (!cleanCode || existingSet.has(cleanCode)) continue;
              existingSet.add(cleanCode);
              newRows.push({
                id: createUuid(),
                event_id: eventId,
                uid_code: cleanCode,
                role_type: row.role_type,
                claimed_by_user_id: null,
                claimed_at: null,
                created_at: nowIso,
              });
            }
          }

          return {
            next: { ...prev, ticket_uids: [...newRows, ...prev.ticket_uids] },
            result: { tickets: newRows },
          };
        })
    );
  },

  async activateColdBounty(
    eventId: string,
    payload: { tenant_event_ids: string[]; multiplier: number; duration_minutes?: number },
    actorUser?: User
  ): Promise<{ tenant_events: TenantEvent[]; announcement: EventChatMessage | null }> {
    return requestWithFallback<{
      tenant_events: TenantEvent[];
      announcement: EventChatMessage | null;
    }>(
      `/api/organizer/events/${encodeURIComponent(eventId)}/cold-bounty`,
      {
        method: 'POST',
        body: JSON.stringify(payload),
      },
      () =>
        mutateLocalDataset((prev) => {
          const durationMinutes = payload.duration_minutes ?? 30;
          const expiresIso = new Date(
            Date.now() + durationMinutes * 60_000
          ).toISOString();
          const excluded = organizerBoothIds(prev, eventId);
          const targetSet = new Set(payload.tenant_event_ids.filter((id) => !excluded.has(id)));
          const updatedBooths: TenantEvent[] = [];

          const tenant_events = prev.tenant_events.map((te) => {
            if (!targetSet.has(te.id) || te.event_id !== eventId) return te;
            const nextBooth: TenantEvent = {
              ...te,
              is_cold_bounty: true,
              cold_bounty_expires_at: expiresIso,
              cold_bounty_multiplier: payload.multiplier,
            };
            updatedBooths.push(nextBooth);
            return nextBooth;
          });
          if (updatedBooths.length === 0) {
            throw new ApiHttpError('No matching booths found for cold-booth bounty.', 404);
          }

          const boothMap = buildBoothMap({ tenants: prev.tenants, tenant_events });
          const boostedNames = updatedBooths
            .map((b) => `${b.booth_number} ${boothMap.get(b.id)?.brand_name ?? 'Booth'}`)
            .sort();
          const actor =
            actorUser ??
            prev.users.find((u) => u.id === getLocalSessionUserId()) ??
            null;

          const announcement: EventChatMessage | null = actor
            ? {
                id: createUuid(),
                event_id: eventId,
                sender_user_id: actor.id,
                sender_username: actor.username,
                sender_role: 'organizer',
                message_type: 'admin_announcement',
                announcement_text: `GOLD COLD-BOOTH BOUNTY LIVE (${durationMinutes}m): ${boostedNames.join(
                  ', '
                )} now grant a ${payload.multiplier}x Leaderboard Spend Boost!`,
                target_character: null,
                target_location: null,
                target_activity: null,
                interested_user_ids: [],
                is_pinned: true,
                created_at: new Date().toISOString(),
              }
            : null;

          return {
            next: {
              ...prev,
              tenant_events,
              event_chat_messages: announcement
                ? [announcement, ...prev.event_chat_messages]
                : prev.event_chat_messages,
            },
            result: { tenant_events: updatedBooths, announcement },
          };
        })
    );
  },

  async clearColdBounty(
    eventId: string,
    tenantEventId: string
  ): Promise<{ tenant_event: TenantEvent }> {
    return requestWithFallback<{ tenant_event: TenantEvent }>(
      `/api/organizer/events/${encodeURIComponent(eventId)}/cold-bounty/${encodeURIComponent(
        tenantEventId
      )}`,
      { method: 'DELETE' },
      () =>
        mutateLocalDataset((prev) => {
          const booth = prev.tenant_events.find(
            (te) => te.id === tenantEventId && te.event_id === eventId
          );
          if (!booth) throw new ApiHttpError('Booth not found.', 404);
          const updated: TenantEvent = {
            ...booth,
            is_cold_bounty: false,
            cold_bounty_expires_at: null,
          };
          return {
            next: { ...prev, tenant_events: upsertById(prev.tenant_events, updated) },
            result: { tenant_event: updated },
          };
        })
    );
  },

  async toggleHiddenBounty(
    tenantEventId: string,
    isHiddenBounty: boolean
  ): Promise<{ tenant_event: TenantEvent }> {
    return requestWithFallback<{ tenant_event: TenantEvent }>(
      `/api/organizer/booths/${encodeURIComponent(tenantEventId)}/hidden-bounty`,
      {
        method: 'PATCH',
        body: JSON.stringify({ is_hidden_bounty: isHiddenBounty }),
      },
      () =>
        mutateLocalDataset((prev) => {
          const booth = prev.tenant_events.find((te) => te.id === tenantEventId);
          if (!booth) throw new ApiHttpError('Booth not found.', 404);
          if (isHiddenBounty && organizerBoothIds(prev, booth.event_id).has(booth.id)) {
            throw new ApiHttpError('Organizer booths cannot hold a hidden bounty.', 400);
          }
          const updated: TenantEvent = { ...booth, is_hidden_bounty: isHiddenBounty };
          return {
            next: { ...prev, tenant_events: upsertById(prev.tenant_events, updated) },
            result: { tenant_event: updated },
          };
        })
    );
  },

  async rotateHiddenBounties(
    eventId: string,
    count?: number
  ): Promise<{ tenant_events: TenantEvent[] }> {
    return requestWithFallback<{ tenant_events: TenantEvent[] }>(
      `/api/organizer/events/${encodeURIComponent(eventId)}/hidden-bounty/rotate`,
      {
        method: 'POST',
        body: JSON.stringify({ count }),
      },
      () =>
        mutateLocalDataset((prev) => {
          const excluded = organizerBoothIds(prev, eventId);
          const eventBooths = prev.tenant_events.filter(
            (te) => te.event_id === eventId && !excluded.has(te.id)
          );
          const targetCount = Math.min(
            eventBooths.length,
            count ?? Math.max(3, Math.min(5, Math.ceil(eventBooths.length / 2)))
          );
          const shuffled = [...eventBooths].sort(() => Math.random() - 0.5);
          const chosenIds = new Set(shuffled.slice(0, targetCount).map((b) => b.id));

          const updatedEventBooths: TenantEvent[] = [];
          const tenant_events = prev.tenant_events.map((te) => {
            if (te.event_id !== eventId) return te;
            const nextBooth = { ...te, is_hidden_bounty: chosenIds.has(te.id) };
            updatedEventBooths.push(nextBooth);
            return nextBooth;
          });

          return {
            next: { ...prev, tenant_events },
            result: { tenant_events: updatedEventBooths },
          };
        })
    );
  },

  /**
   * Organizer Master Dual-IDR Ledger, newest first, keyset-paginated
   * (GET /api/organizer/ledger). Pass `next_cursor` back as `cursor` to load
   * the next page; Demo Mode pages the local dataset the same way.
   */
  async getMasterLedger(query: LedgerQuery = {}): Promise<LedgerPageResponse> {
    const limit = Math.max(1, Math.min(100, query.limit ?? LEDGER_DEFAULT_LIMIT));
    const status = query.status ?? 'all';
    const params = new URLSearchParams({ limit: String(limit), status });
    if (query.eventId) params.set('event_id', query.eventId);
    if (query.q?.trim()) params.set('q', query.q.trim());
    if (query.cursor) params.set('cursor', query.cursor);

    const response = await requestWithFallback<LedgerPageResponse>(
      `/api/organizer/ledger?${params.toString()}`,
      { method: 'GET' },
      () => buildLocalLedgerPage(loadLocalDataset(), { ...query, limit, status })
    );
    return {
      ...response,
      entries: response.entries.map((entry) => ({
        ...entry,
        transaction: normalizeTransaction(entry.transaction),
      })),
    };
  },

  async dismissTransactionFlag(
    transactionId: string
  ): Promise<{ transaction: Transaction }> {
    return requestWithFallback<{ transaction: Transaction }>(
      `/api/organizer/transactions/${encodeURIComponent(transactionId)}/dismiss-flag`,
      {
        method: 'POST',
        body: JSON.stringify({}),
      },
      () =>
        mutateLocalDataset((prev) => {
          let updated: Transaction | null = null;
          const transactions = prev.transactions.map((tx) => {
            if (tx.id !== transactionId) return tx;
            updated = { ...tx, is_flagged: false };
            return updated;
          });
          if (!updated) throw new Error('Transaction not found.');
          return {
            next: { ...prev, transactions },
            result: { transaction: updated },
          };
        })
    );
  },
  // --------------------------------------------------------------------------
  // PHASE 12: 3RD-PARTY TICKET HOLDER VERIFICATION
  // --------------------------------------------------------------------------

  /** Public: does this event verify visitor tickets? */
  async getEventTicketing(eventId: string): Promise<EventTicketingStatus> {
    return requestWithFallback<EventTicketingStatus>(
      `/api/events/${encodeURIComponent(eventId)}/ticketing`,
      { method: 'GET' },
      () => {
        const config = demoEnabledTicketingConfig(eventId);
        return {
          event_id: eventId,
          enabled: Boolean(config),
          provider_type: config?.provider_type ?? null,
          provider_label: config ? PROVIDER_LABELS[config.provider_type] : null,
        };
      }
    );
  },

  /** POS pass scan: the visitor plus a FRESH ticket lookup on verified events. */
  async lookupParticipantForPos(eventId: string, code: string): Promise<ParticipantLookupResponse> {
    const clean = code.trim();
    return requestWithFallback<ParticipantLookupResponse>(
      `/api/events/${encodeURIComponent(eventId)}/participants/lookup?code=${encodeURIComponent(clean)}`,
      { method: 'GET' },
      () =>
        mutateLocalDataset((prev) => {
          const participant = prev.event_participants.find(
            (p) => p.event_id === eventId && (p.id === clean || p.qr_code.toUpperCase() === clean.toUpperCase())
          );
          if (!participant) throw new ApiHttpError(visitorQrNotRegisteredMessage(clean.toUpperCase()), 404);
          const username = prev.users.find((u) => u.id === participant.user_id)?.username ?? 'Visitor';
          const checked = demoVerifyPass(participant, 'pos_pass_scan', false);
          const next = checked ? replaceParticipant(prev, checked.participant) : prev;
          return {
            next,
            result: {
              participant: checked?.participant ?? participant,
              username,
              ticket_verification: checked?.verification ?? null,
            },
          };
        })
    );
  },

  async getTicketingConfig(eventId: string): Promise<TicketingConfigView> {
    return requestWithFallback<TicketingConfigView>(
      `/api/admin/events/${encodeURIComponent(eventId)}/ticketing-config`,
      { method: 'GET' },
      () => loadDemoTicketingStore().configs[eventId] ?? defaultConfigView(eventId)
    );
  },

  async saveTicketingConfig(eventId: string, input: TicketingConfigInput): Promise<TicketingConfigView> {
    return requestWithFallback<TicketingConfigView>(
      `/api/admin/events/${encodeURIComponent(eventId)}/ticketing-config`,
      { method: 'PUT', body: JSON.stringify(input) },
      () => {
        const store = loadDemoTicketingStore();
        const saved = store.configs[eventId] ?? defaultConfigView(eventId);
        const next = demoConfigFromInput(eventId, input, saved);
        saveDemoTicketingStore({ ...store, configs: { ...store.configs, [eventId]: next } });
        // Phase 15: keep the event card's provider badge in step.
        mutateLocalDataset((prev) => ({
          next: {
            ...prev,
            events: prev.events.map((e) =>
              e.id === eventId
                ? { ...e, ticketing_provider_type: next.provider_type, ticketing_enabled: next.enabled }
                : e
            ),
          },
          result: null,
        }));
        return next;
      }
    );
  },

  /** Live lookup preview through the saved config, or the unsaved form values. */
  async testTicketingConfig(
    eventId: string,
    ticketCode: string,
    draft?: TicketingConfigInput
  ): Promise<TicketingTestResult> {
    return requestWithFallback<TicketingTestResult>(
      `/api/admin/events/${encodeURIComponent(eventId)}/ticketing-config/test`,
      { method: 'POST', body: JSON.stringify({ ticket_code: ticketCode, config: draft ?? null }) },
      () => {
        const saved = loadDemoTicketingStore().configs[eventId] ?? defaultConfigView(eventId);
        const config = draft ? demoConfigFromInput(eventId, draft, saved) : saved;
        const { result } = demoTicketLookup({ eventId, code: ticketCode, source: 'admin_test', participant: null, config });
        const simulated =
          config.provider_type === 'mock'
            ? null
            : `Demo Mode: simulated with the built-in mock (no request was sent to ${PROVIDER_LABELS[config.provider_type]}).`;
        return {
          ...result,
          allowed: result.valid,
          warning_message: [result.warning_message, simulated].filter(Boolean).join(' ') || null,
          ticket_code_masked: maskTicketCode(ticketCode),
          locked_until: null,
          provider_type: config.provider_type,
          tested_saved_config: !draft,
        };
      }
    );
  },

  async getTicketingLogs(eventId: string): Promise<{ logs: TicketingLogEntry[] }> {
    return requestWithFallback<{ logs: TicketingLogEntry[] }>(
      `/api/admin/events/${encodeURIComponent(eventId)}/ticketing-config/logs`,
      { method: 'GET' },
      () => ({ logs: loadDemoTicketingStore().logs.filter((l) => l.event_id === eventId).slice(0, 20) })
    );
  },

  /**
   * Phase 15: "Test Connection" inside Create New Event, before the event
   * exists. Nothing is saved or logged; Demo Mode simulates with the mock.
   */
  async testDraftTicketingConfig(ticketCode: string, draft: TicketingConfigInput): Promise<TicketingTestResult> {
    return requestWithFallback<TicketingTestResult>(
      '/api/admin/ticketing-config/test',
      { method: 'POST', body: JSON.stringify({ ticket_code: ticketCode, config: draft }) },
      () => {
        const draftId = 'draft-event';
        const config = demoConfigFromInput(draftId, draft, defaultConfigView(draftId));
        // No log entry: the event does not exist yet.
        const result = mockLookup(normalizeTicketCode(ticketCode), config.accepted_event_ids);
        const simulated =
          config.provider_type === 'mock'
            ? null
            : `Demo Mode: simulated with the built-in mock (no request was sent to ${PROVIDER_LABELS[config.provider_type]}).`;
        return {
          ...result,
          allowed: result.valid,
          warning_message: [result.warning_message, simulated].filter(Boolean).join(' ') || null,
          ticket_code_masked: maskTicketCode(ticketCode),
          locked_until: null,
          provider_type: config.provider_type,
          tested_saved_config: false,
        };
      }
    );
  },

  // --------------------------------------------------------------------------
  // PHASE 15: "CONTINUE WITH KYUUCON" SSO
  // --------------------------------------------------------------------------

  /** Show the KYUUCON button? Demo Mode (no backend) uses the simulated modal. */
  async getKyuuconSsoConfig(): Promise<KyuuconSsoConfig> {
    try {
      return await requestWithFallback<KyuuconSsoConfig>('/api/auth/kyuucon/config', { method: 'GET' }, () => ({
        enabled: true,
        mode: 'demo',
      }));
    } catch {
      return { enabled: false, mode: 'live' };
    }
  },

  /** Full-page navigation target that starts the OAuth + PKCE flow server-side. */
  kyuuconStartUrl(redirectPath: string): string {
    return `${API_BASE_URL}/api/auth/kyuucon/start?redirect=${encodeURIComponent(redirectPath)}`;
  },

  /** Redeem the callback's single-use login ticket for a RallyPOS session. */
  async redeemKyuuconLoginTicket(loginTicket: string): Promise<AuthResponse> {
    const res = await requestWithFallback<AuthResponse>(
      '/api/auth/kyuucon/session',
      { method: 'POST', body: JSON.stringify({ login_ticket: loginTicket }) },
      () => {
        throw new ApiHttpError('This sign-in link has expired or was already used. Please sign in again.', 401);
      }
    );
    setAuthToken(res.token);
    setLocalSessionUserId(res.user.id);
    return res;
  },

  /** 1-step onboarding: unique display name -> new Visitor account bound to KYUUCON. */
  async completeKyuuconSignIn(onboardingToken: string, displayName: string): Promise<AuthResponse> {
    const cleanName = normalizeDisplayName(displayName);
    const res = await requestWithFallback<AuthResponse>(
      '/api/auth/kyuucon/complete',
      {
        method: 'POST',
        body: JSON.stringify({ onboarding_token: onboardingToken, display_name: cleanName }),
      },
      () =>
        mutateLocalDataset((prev) => {
          const claims = onboardingToken.startsWith('demo.') ? readOnboardingClaims(onboardingToken) : null;
          if (!claims || (claims.exp !== null && claims.exp * 1000 < Date.now())) {
            throw new ApiHttpError('Your KYUUCON sign-in expired. Please continue with KYUUCON again.', 401);
          }
          if (prev.users.some((u) => u.kyuucon_sub === claims.sub)) {
            throw new ApiHttpError(
              'This KYUUCON account already has a RallyPOS account. Continue with KYUUCON to sign in.',
              409
            );
          }
          if (!localDisplayNameAvailability(cleanName, prev.users).available) {
            throw new ApiHttpError(DISPLAY_NAME_TAKEN, 409);
          }
          const nowIso = new Date().toISOString();
          const newUser: UserRecord = {
            id: createUuid(),
            email: emailForNewKyuuconAccount(prev.users, claims),
            username: cleanName,
            password_hash: KYUUCON_PASSWORD_SENTINEL,
            kyuucon_sub: claims.sub,
            active_view_mode: 'buyer',
            lifetime_actual_spent_idr: 0,
            lifetime_sales_idr: 0,
            events_count: 0,
            earned_badges: [],
            created_at: nowIso,
            updated_at: nowIso,
          };
          const next: DemoSeedDataset = {
            ...prev,
            users: [...prev.users, newUser],
            user_role_assignments: grantRole(prev.user_role_assignments, {
              userId: newUser.id,
              role: BUYER,
              createdAt: nowIso,
              createId: createUuid,
            }),
          };
          return { next, result: { token: `local-jwt-${newUser.id}`, user: hydrateUser(next, newUser) } };
        })
    );
    setAuthToken(res.token);
    setLocalSessionUserId(res.user.id);
    return res;
  },

  /**
   * Demo Mode only: the simulated KYUUCON modal's choice, resolved with the
   * server's rules (sub first; link a verified email; else onboarding).
   */
  demoKyuuconSignIn(account: DemoKyuuconAccount): DemoKyuuconSignInResult {
    return mutateLocalDataset<DemoKyuuconSignInResult>((prev) => {
      const resolution = resolveDemoKyuuconAccount(prev.users, account);
      if (resolution.kind === 'onboarding') {
        return {
          next: prev,
          result: { kind: 'onboarding' as const, onboardingToken: encodeDemoOnboardingToken(account) },
        };
      }
      const users = resolution.linkSub
        ? prev.users.map((u) =>
            u.id === resolution.userId ? { ...u, kyuucon_sub: account.sub, updated_at: new Date().toISOString() } : u
          )
        : prev.users;
      const next = { ...prev, users };
      const record = users.find((u) => u.id === resolution.userId) as UserRecord;
      const auth: AuthResponse = { token: `local-jwt-${record.id}`, user: hydrateUser(next, record) };
      setAuthToken(auth.token);
      setLocalSessionUserId(record.id);
      return { next, result: { kind: 'session' as const, auth, linked: resolution.linkSub } };
    });
  },
};
