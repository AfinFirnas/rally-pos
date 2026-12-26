/**
 * Request / response contracts of the Tenant & Sales API (backend/app/sales),
 * plus the validation messages Demo Mode shares with the backend.
 */
import { ApiHttpError } from '../../services/api/http';
import type { UnlockedAlbum } from '../digital/digitalContracts';
import type { TicketVerification } from '../events/ticketVerification';
import type {
  CheckoutItemInput,
  EventParticipant,
  Stamp,
  Tenant,
  TenantEvent,
  TenantItem,
  Transaction,
  User,
} from '../../types/types';

export const CHECKOUT_FOREIGN_ITEMS_MESSAGE = "Checkout items must come from this booth's own menu.";
export const CHECKOUT_ZERO_TOTAL_MESSAGE = 'Checkout total must be greater than zero.';
export const STOCK_INVALID_MESSAGE = 'Stock must be a whole number of 0 or more.';
export const ORDER_NOT_FOUND_MESSAGE = 'Order not found.';
export const NO_ORDER_PERMISSION_MESSAGE = "You do not have permission to manage this booth's orders.";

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

/** PATCH /api/tenants/:tenantId: what every booth of the brand shares. Needs no event. */
export interface UpdateBrandProfileRequest {
  brand_name?: string;
  description?: string;
  default_stamp_image_url?: string | null;
  /** Brand-level static EMVCo QRIS string; "" / null removes it. */
  qris_payload?: string | null;
  /** Brand-level social / portfolio handle; "" / null removes it. */
  social_handle?: string | null;
}

/** PATCH /api/booths/:tenantEventId: the same, plus what belongs to one event. */
export interface UpdateBoothProfileRequest extends UpdateBrandProfileRequest {
  booth_number?: string;
  stamp_image_url?: string | null;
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
  /** Phase 17b: photo packs this sale put into the buyer's My Collection. */
  unlocked_albums?: UnlockedAlbum[];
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
  /** This claim also created the visitor's pass (open events). */
  joined_event?: boolean;
  /** Phase 12: the fresh ticket lookup done before the claim. */
  ticket_verification?: TicketVerification | null;
  /** Phase 17b: photo packs on this receipt, now in the visitor's My Collection. */
  unlocked_albums?: UnlockedAlbum[];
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
