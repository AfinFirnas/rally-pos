// ============================================================================
// CORE DOMAIN TYPES & API DATA INTERFACES
// ============================================================================

export type ViewMode = 'buyer' | 'merchant';
export type EventStatus = 'draft' | 'active' | 'archived';
/** user_types.code. The four system types; the backend also allows custom codes. */
export type UserTypeCode = 'buyer' | 'merchant' | 'organizer' | 'staff';
/** Ticket codes an organizer can create (stored tickets may reference any UserTypeCode). */
export type TicketRoleType = 'buyer' | 'merchant';
export type StampType = 'checkin' | 'booth';
export type TransactionStatus = 'completed' | 'voided';
export type ChatSenderRole = 'organizer' | 'buyer' | 'merchant';
export type ChatMessageType = 'admin_announcement' | 'looking_for';
/** What a menu item hands over: merch, a photo pack in My Collection, or both. */
export type ItemType = 'physical' | 'digital' | 'bundle';
export type PhotoMimeType = 'image/jpeg' | 'image/png' | 'image/webp';

export const DEFAULT_MEETUP_LOCATIONS = [
  'Main Stage',
  'Photo Zone A',
  'Cosplay Lounge',
  'Food Court',
] as const;

/** Role catalog row (public.user_types). */
export interface UserType {
  code: UserTypeCode;
  display_name: string;
  description: string;
  is_system: boolean;
  created_at: string;
}

/** public.user_role_assignments: event_id null = global role, set = that event only. */
export interface UserRoleAssignment {
  id: string;
  user_id: string;
  user_type_code: UserTypeCode;
  event_id: string | null;
  granted_by_user_id: string | null;
  created_at: string;
}

/** An event-scoped role as exposed on User (e.g. staff for one event). */
export interface EventRole {
  event_id: string;
  role: UserTypeCode;
}

/** A public.users row as stored (Demo Mode dataset). Roles live in user_role_assignments. */
export interface UserRecord {
  id: string;
  email: string;
  username: string;
  password_hash: string;
  active_view_mode: ViewMode;
  lifetime_actual_spent_idr: number;
  lifetime_sales_idr: number;
  events_count: number;
  earned_badges: string[];
  /**
   * Phase 5: show "Anonymous" instead of the handle on public leaderboards and
   * TV displays. Optional because older Demo Mode saves (and APIs before
   * migration 003) do not have it; missing means false.
   */
  anonymous_leaderboard?: boolean;
  /**
   * Phase 6: optional 1:1 profile photo (256x256 compressed data URL or image
   * path). Missing / null means "show the letter initial".
   */
  avatar_url?: string | null;
  /**
   * Migration 017: the permanent User QR (RP- and 12 hex digits) any booth can
   * scan. The API sends it to its owner only; '' or missing for everyone else.
   */
  user_qr_code?: string;
  /**
   * Phase 15 (Demo Mode dataset only): the linked KYUUCON account id. The API
   * never returns it; it sends `kyuucon_linked` instead.
   */
  kyuucon_sub?: string | null;
  created_at: string;
  updated_at: string;
}

/**
 * A user as returned by the API: the row plus roles read from
 * user_role_assignments. Use lib/roles.ts (isMerchant, isOrganizer, hasRole)
 * for permission checks instead of reading these arrays directly.
 */
export interface User extends UserRecord {
  /** Global roles (assignments with event_id null), e.g. ['buyer', 'merchant']. */
  roles: UserTypeCode[];
  /** Event-scoped roles. */
  event_roles: EventRole[];
  /**
   * API only: false for accounts that sign in through Google alone (no
   * password to change). Missing (Demo Mode, older APIs) means true.
   */
  has_password?: boolean;
  /** Phase 15: signs in with "Continue with KYUUCON". Missing means false. */
  kyuucon_linked?: boolean;
}

/**
 * open: any signed-in visitor joins with their first purchase or claimed
 * receipt. ticket_required: visitors check in with a ticket first.
 */
export type CheckInMode = 'open' | 'ticket_required';

export interface Event {
  id: string;
  name: string;
  description: string;
  status: EventStatus;
  /** Migration 017. Missing (older APIs) = ticket_required. */
  check_in_mode?: CheckInMode;
  min_stamp_spend_idr: number;
  /** Migration 014, leaderboard points (features/sales/scoring.ts). Missing = defaults. */
  stamp_bonus_points?: number;
  /** Rupiah per +1 spend point. */
  spend_point_step?: number;
  /** Spend per visitor per booth that earns points; null = no cap. */
  max_pointable_spend_per_booth?: number | null;
  admin_void_pin: string;
  cold_bounty_multiplier: number;
  hidden_bounty_bonus_idr: number;
  venue_zones: string[];
  meetup_locations: string[];
  event_date: string | null;
  /** Migration 008: first day, ISO "YYYY-MM-DD" (null = not announced). */
  start_date?: string | null;
  /** Last day for multi-day conventions; null for single-day events. */
  end_date?: string | null;
  /** Free text, e.g. "10:00 – 18:00 WIB". */
  event_time?: string | null;
  /** Free text, e.g. "ICE BSD City, Hall 5–7". */
  venue_location?: string | null;
  started_at: string | null;
  ended_at: string | null;
  created_by: string | null;
  created_at: string;
  updated_at: string;
  /**
   * Phase 15: 3rd-party ticketing provider saved for this event (badge on the
   * organizer's event cards). Missing / null = RallyPOS ticket codes only.
   */
  ticketing_provider_type?: 'kyuucon_2026' | 'custom_rest' | 'mock' | null;
  ticketing_enabled?: boolean;
  /** Visitor count from the server, which does not list every visitor to everyone. */
  participants_count?: number | null;
}

export interface TicketUid {
  id: string;
  event_id: string;
  uid_code: string;
  role_type: UserTypeCode;
  claimed_by_user_id: string | null;
  claimed_at: string | null;
  created_at: string;
}

export interface EventParticipant {
  id: string;
  event_id: string;
  user_id: string;
  /** Pass code; '' unless it is yours, you scanned it, or you are an organizer. */
  qr_code: string;
  actual_spent_idr: number;
  leaderboard_idr: number;
  /** Event leaderboard points from the server; missing / null = compute them (scoring.ts). */
  leaderboard_points?: number | null;
  /** Stamps collected, from the server; missing / null = count dataset.stamps. */
  stamps_count?: number | null;
  streak_expires_at: string | null;
  created_at: string;
  updated_at: string;
  /**
   * Checked in with a ticket (event code, KYUUCON or another provider), not
   * only by buying at an open event. null / missing = not yours to know.
   */
  is_verified_attendee?: boolean | null;
  /**
   * Phase 12 (migration 009): the external ticket this pass was checked in
   * with, masked (`***-0001`), plus a display snapshot of the last verified
   * holder. Only the pass owner and organizers receive them.
   */
  external_ticket_masked?: string | null;
  holder_name?: string | null;
  ticket_tier?: string | null;
  last_verified_at?: string | null;
}

/** Global, persistent merchant brand (public.tenants). Reused across events. */
export interface Tenant {
  id: string;
  owner_user_id: string;
  brand_name: string;
  description: string;
  default_stamp_image_url: string | null;
  /**
   * Phase 10: the brand's STATIC EMVCo QRIS string (validated CRC-16). The POS
   * builds a dynamic code with the cart total from it. Missing / null = only
   * the device-local QRIS image (if any) is shown.
   */
  qris_payload?: string | null;
  /** Phase 11: optional Instagram / X handle or portfolio link (migration 007). */
  social_handle?: string | null;
  /** Migration 014: who sees this brand's Top Supporters. Missing = private. */
  supporter_board_visibility?: SupporterBoardVisibility;
  /** Migration 017, fanmeet page. Demo Mode keeps them here; the API sends them with the board. */
  fanmeet_goal_target_idr?: number | null;
  fanmeet_goal_label?: string | null;
  /** The brand's own tiers; null / missing = the defaults (features/fanmeet/fanmeetRules.ts). */
  supporter_tiers?: SupporterTier[] | null;
  created_at: string;
  updated_at: string;
}

export type SupporterBoardVisibility = 'private' | 'top3' | 'top10' | 'top20';

/** A supporter badge and the total spend it starts at. */
export interface SupporterTier {
  name: string;
  min_spend_idr: number;
}

/** Demo Mode row of public.booth_supporter_perks. event_id null = the All-Time board. */
export interface BoothSupporterPerk {
  id: string;
  tenant_id: string;
  event_id: string | null;
  buyer_user_id: string;
  perk_claimed: boolean;
  perk_note: string | null;
  claimed_at: string | null;
}

/** Demo Mode row of public.digital_albums: a photo pack a brand can sell. */
export interface DigitalAlbum {
  id: string;
  tenant_id: string;
  title: string;
  description: string;
  cover_photo_id: string | null;
  created_at: string;
  updated_at: string;
}

/** Demo Mode row of public.digital_album_photos. The files live in features/digital/demoPhotoFiles.ts. */
export interface DigitalAlbumPhoto {
  id: string;
  album_id: string;
  filename: string;
  mime_type: PhotoMimeType;
  master_size_bytes: number;
  preview_size_bytes: number;
  width: number;
  height: number;
  sort_order: number;
  /** null while the upload is still running. */
  uploaded_at: string | null;
  created_at: string;
}

/** Demo Mode row of public.digital_entitlements: who owns which photo pack. */
export interface DigitalEntitlement {
  id: string;
  user_id: string;
  album_id: string;
  booth_id: string;
  event_id: string;
  transaction_id: string;
  granted_at: string;
  revoked_at: string | null;
}

/** Demo Mode twin of tenants.storage_quota_mb (organizer override). */
export interface BrandStorageQuota {
  tenant_id: string;
  storage_quota_mb: number;
}

/** A brand's booth participation in one event (public.tenant_events). */
export interface TenantEvent {
  id: string;
  tenant_id: string;
  event_id: string;
  booth_number: string;
  /** Optional per-event artwork override; falls back to the brand default. */
  stamp_image_url: string | null;
  event_sales_idr: number;
  unique_stamps_count: number;
  /** Distinct buyers with >= 1 completed sale (server-computed in live mode). */
  total_buyers: number;
  is_cold_bounty: boolean;
  cold_bounty_expires_at: string | null;
  /** null falls back to the event's cold_bounty_multiplier. */
  cold_bounty_multiplier: number | null;
  is_hidden_bounty: boolean;
  hidden_bounty_bonus_idr: number;
  created_at: string;
  updated_at: string;
}

/** Read model for UI: a booth joined with its brand (see lib/booths.ts). */
export interface EventBooth extends TenantEvent {
  owner_user_id: string;
  brand_name: string;
  description: string;
  /** Phase 13: the brand's public social handle / link (null = none). */
  social_handle: string | null;
  /** tenant_events.stamp_image_url ?? tenants.default_stamp_image_url ?? '' */
  resolved_stamp_image_url: string;
}

/** Reusable menu item of a global brand (tenant_id = Tenant.id). */
export interface TenantItem {
  id: string;
  tenant_id: string;
  item_name: string;
  price_idr: number;
  sort_order: number;
  is_active: boolean;
  /** Phase 6: optional 1:1 POS tile thumbnail. Missing / null = text-only tile. */
  image_url?: string | null;
  /**
   * Phase 13 (migration 011): null / missing = unlimited, > 0 = tracked stock,
   * 0 = Sold Out. Seller-private: only the brand owner (and organizers) ever
   * receive menu items at all.
   */
  stock_qty?: number | null;
  /** Phase 17b (migration 015): missing = physical. Seller-private like the rest of the menu. */
  item_type?: ItemType;
  /** The photo pack a digital / bundle item unlocks. */
  digital_album_id?: string | null;
  created_at: string;
}

export interface Stamp {
  id: string;
  event_id: string;
  participant_id: string;
  /** null only for the check-in stamp (Stamp #1). */
  tenant_event_id: string | null;
  stamp_type: StampType;
  unlocked_at: string;
}

/** One keranjang line sent at checkout (tenant_item_id null = ad-hoc charge). */
export interface CheckoutItemInput {
  tenant_item_id: string | null;
  item_name: string;
  unit_price_idr: number;
  quantity: number;
}

/** Immutable receipt line snapshot (public.transaction_items). */
export interface TransactionItem {
  id: string;
  transaction_id: string;
  tenant_item_id: string | null;
  item_name_snapshot: string;
  unit_price_idr: number;
  quantity: number;
  subtotal_idr: number;
  /** The photo pack this line unlocks, as sold. */
  digital_album_id?: string | null;
  created_at: string;
}

export interface Transaction {
  id: string;
  client_tx_id: string | null;
  event_id: string;
  /** null = unclaimed walk-up sale (Phase 10): no visitor until the Claim QR is scanned. */
  participant_id: string | null;
  tenant_event_id: string;
  actual_amount_idr: number;
  leaderboard_amount_idr: number;
  multiplier_applied: number;
  hit_hidden_bounty: boolean;
  hidden_bounty_bonus_idr: number;
  status: TransactionStatus;
  is_flagged: boolean;
  flag_reason: string | null;
  /** Receipt lines; never edited after checkout (voids only flip status). */
  items: TransactionItem[];
  voided_at: string | null;
  voided_by_user_id: string | null;
  /** Walk-up claim window (Phase 10); absent / null for regular sales. */
  claim_expires_at?: string | null;
  claimed_at?: string | null;
  /**
   * Demo Mode only: the local store keeps the walk-up claim secret here. The
   * live API never sends it inside a transaction (only in the POS response).
   */
  claim_token?: string | null;
  created_at: string;
}

export interface EventChatMessage {
  id: string;
  event_id: string;
  sender_user_id: string;
  sender_username: string;
  sender_role: ChatSenderRole;
  message_type: ChatMessageType;
  announcement_text: string | null;
  target_character: string | null;
  target_location: string | null;
  target_activity: string | null;
  interested_user_ids: string[];
  is_pinned: boolean;
  /**
   * Phase 6 live meetup timer (looking_for posts only). Missing / null on
   * announcements, older posts and APIs before migration 004: never expires.
   */
  expires_at?: string | null;
  /** Set when the poster or an organizer closed the meetup early. */
  closed_at?: string | null;
  created_at: string;
}

/** Demo Mode storage shape: mirrors the database tables one-to-one. */
export interface DemoSeedDataset {
  users: UserRecord[];
  user_types: UserType[];
  user_role_assignments: UserRoleAssignment[];
  events: Event[];
  ticket_uids: TicketUid[];
  event_participants: EventParticipant[];
  tenants: Tenant[];
  tenant_events: TenantEvent[];
  tenant_items: TenantItem[];
  stamps: Stamp[];
  transactions: Transaction[];
  event_chat_messages: EventChatMessage[];
  booth_supporter_perks: BoothSupporterPerk[];
  digital_albums: DigitalAlbum[];
  digital_album_photos: DigitalAlbumPhoto[];
  digital_entitlements: DigitalEntitlement[];
  brand_storage_quotas: BrandStorageQuota[];
}

/** Photo pack tables of the Demo Mode store. As with the API, the UI only sees them through digitalApi. */
export type DigitalTableName =
  | 'digital_albums'
  | 'digital_album_photos'
  | 'digital_entitlements'
  | 'brand_storage_quotas';

/**
 * What the UI works with (AppContext.dataset): the same collections, but users
 * carry their roles exactly as the API returns them. Role tables stay private
 * to the Demo Mode store (services/apiClient.ts).
 */
export type ClientDataset = Omit<
  DemoSeedDataset,
  'users' | 'user_types' | 'user_role_assignments' | 'booth_supporter_perks' | DigitalTableName
> & {
  users: User[];
};

// ============================================================================
// PUBLIC LEADERBOARD PROJECTION (PRIVACY-SAFE: NO actual_spent_idr)
// ============================================================================

export interface LeaderboardEntry {
  participant_id: string;
  event_id: string;
  user_id: string;
  username: string;
  /** What the board ranks by (features/sales/scoring.ts). */
  points: number;
  leaderboard_idr: number;
  streak_expires_at: string | null;
  stamps_count: number;
  /** Tie-break, when the sales are at hand (Demo Mode): the visitor's first purchase. */
  first_purchase_ms?: number | null;
  /** 0 = not ranked yet. */
  rank_position: number;
  /** Phase 6: profile photo; always null for anonymous users. */
  avatar_url?: string | null;
}

// ============================================================================
// DUAL-IDR ENGINE, STREAK & ANTI-FRAUD DTOs
// ============================================================================

export type MultiplierStackMode = 'additive' | 'multiplicative' | 'max';

export interface LedgerEngineOptions {
  multiplierStackMode?: MultiplierStackMode;
  streakMultiplier?: number;
  streakWindowMinutes?: number;
  streakDurationMinutes?: number;
  streakDistinctBoothsRequired?: number;
  applyStreakOnActivatingPurchase?: boolean;
  cooldownSeconds?: number;
  crossBoothTeleportSeconds?: number;
  rapidFireWindowSeconds?: number;
  rapidFirePriorTxThreshold?: number;
  merchantBurstWindowSeconds?: number;
  merchantBurstTxThreshold?: number;
  highValueAnomalyIdr?: number;
  defaultColdBoothMultiplier?: number;
  defaultHiddenBountyBonusIdr?: number;
}

export type FraudFlagCode =
  | 'RAPID_CROSS_BOOTH_SCAN'
  | 'RAPID_FIRE_SCAN_BURST'
  | 'MERCHANT_TERMINAL_BURST'
  | 'HIGH_VALUE_TRANSACTION';

export interface AntiFraudValidationInput {
  participantId: string;
  tenantEventId: string;
  actualAmountIdr: number;
  recentParticipantTransactions: ReadonlyArray<
    Pick<Transaction, 'id' | 'tenant_event_id' | 'status' | 'created_at' | 'actual_amount_idr'>
  >;
  recentTenantTransactions?: ReadonlyArray<
    Pick<Transaction, 'id' | 'participant_id' | 'status' | 'created_at'>
  >;
  now?: Date | string | number;
  options?: Pick<
    LedgerEngineOptions,
    | 'cooldownSeconds'
    | 'crossBoothTeleportSeconds'
    | 'rapidFireWindowSeconds'
    | 'rapidFirePriorTxThreshold'
    | 'merchantBurstWindowSeconds'
    | 'merchantBurstTxThreshold'
    | 'highValueAnomalyIdr'
  >;
}

export interface AntiFraudValidationResult {
  allowed: boolean;
  cooldownBlocked: boolean;
  remainingCooldownSeconds: number;
  cooldownEndsAt: string | null;
  lastSameBoothTxAt: string | null;
  isFlagged: boolean;
  flagReasons: FraudFlagCode[];
  flagDescription: string | null;
  crossBoothDeltaSeconds: number | null;
  scansInBurstWindow: number;
}

export type StreakStatus = 'inactive' | 'already_active' | 'activated' | 'extended';

export interface StreakEvaluationInput {
  currentTenantEventId: string;
  currentStreakExpiresAt: string | null;
  recentParticipantTransactions: ReadonlyArray<
    Pick<Transaction, 'tenant_event_id' | 'status' | 'created_at'>
  >;
  now?: Date | string | number;
  options?: Pick<
    LedgerEngineOptions,
    | 'streakMultiplier'
    | 'streakWindowMinutes'
    | 'streakDurationMinutes'
    | 'streakDistinctBoothsRequired'
    | 'applyStreakOnActivatingPurchase'
  >;
}

export interface StreakEvaluationResult {
  isStreakActive: boolean;
  status: StreakStatus;
  distinctBoothsCount: number;
  distinctBoothIds: string[];
  multiplierFromStreak: number;
  streakExpiresAt: string | null;
  windowStartIso: string;
}

export interface DualIdrCheckoutInput {
  actualAmountIdr: number;
  event: Pick<
    Event,
    'id' | 'min_stamp_spend_idr' | 'cold_bounty_multiplier' | 'hidden_bounty_bonus_idr'
  >;
  participant: Pick<
    EventParticipant,
    'id' | 'event_id' | 'actual_spent_idr' | 'leaderboard_idr' | 'streak_expires_at'
  >;
  /** The booth (tenant_events row) the sale is booked against. */
  booth: Pick<
    TenantEvent,
    | 'id'
    | 'event_id'
    | 'is_cold_bounty'
    | 'cold_bounty_expires_at'
    | 'cold_bounty_multiplier'
    | 'is_hidden_bounty'
    | 'hidden_bounty_bonus_idr'
  >;
  recentParticipantTransactions: ReadonlyArray<Transaction>;
  recentTenantTransactions?: ReadonlyArray<Transaction>;
  existingBoothStamp: boolean;
  now?: Date | string | number;
  options?: LedgerEngineOptions;
}

export interface DualIdrCheckoutResult {
  allowed: boolean;
  blockReason: string | null;
  cooldown: AntiFraudValidationResult;
  streak: StreakEvaluationResult;
  coldBooth: {
    isActive: boolean;
    multiplierFromColdBooth: number;
    expiresAt: string | null;
  };
  hiddenBounty: {
    triggered: boolean;
    bonusIdr: number;
  };
  actualAmountIdr: number;
  multiplierApplied: number;
  leaderboardAmountIdr: number;
  shouldUnlockBoothStamp: boolean;
  newParticipantActualSpentIdr: number;
  newParticipantLeaderboardIdr: number;
  newStreakExpiresAt: string | null;
}

export interface VoidReversalInput {
  transactionToVoid: Transaction;
  eventMinStampSpendIdr: number;
  participantRemainingTransactions: ReadonlyArray<Transaction>;
  participantHasBoothStamp: boolean;
}

export interface VoidReversalResult {
  valid: boolean;
  errorReason: string | null;
  deductActualIdr: number;
  deductLeaderboardIdr: number;
  shouldReverseBoothStamp: boolean;
}

// ============================================================================
// OFFLINE INDEXEDDB QUEUE TYPES
// ============================================================================

export type OfflineTxSyncStatus = 'pending' | 'syncing' | 'failed';

export interface OfflineQueuedTransaction {
  clientTxId: string;
  eventId: string;
  /** Booth (tenant_events.id). Older queued entries stored this as `tenantId`. */
  tenantEventId: string;
  participantId: string | null;
  buyerQrCode: string;
  buyerUsernameHint?: string;
  actualAmountIdr: number;
  leaderboardAmountIdr: number;
  multiplierApplied: number;
  hitHiddenBounty: boolean;
  hiddenBountyBonusIdr: number;
  isFlagged: boolean;
  flagReason: string | null;
  items: CheckoutItemInput[];
  status: OfflineTxSyncStatus;
  retryCount: number;
  lastError: string | null;
  createdAt: string;
  updatedAt: string;
}

export type OfflineBadgeState = 'synced' | 'offline_queued' | 'syncing' | 'error';

export interface OfflineQueueStatusSnapshot {
  isOnline: boolean;
  pendingCount: number;
  syncingCount: number;
  failedCount: number;
  totalQueuedCount: number;
  isSyncing: boolean;
  lastSyncedAt: string | null;
  badgeState: OfflineBadgeState;
}