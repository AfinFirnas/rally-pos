import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
} from 'react';
import { normalizeDisplayName } from '../features/identity/accountSettings';
import { buildEventBooths, findUserBooth, upsertById } from '../lib/booths';
import { isMerchant } from '../features/identity/roles';
import { offlineQueue, type SyncOutcome } from '../features/sales/offlineQueue';
import { mergeEventMeetups, mergeEventScope } from '../lib/eventScope';
import { mergeStockItems } from '../features/sales/itemStock';
import type { DemoKyuuconAccount } from '../features/identity/kyuuconSso';
import type { TicketingConfigInput } from '../features/events/ticketVerification';
import {
  API_BASE_URL,
  ApiHttpError,
  isOutOfStockError,
  apiClient,
  isRemoteApiConfigured,
  DEMO_STORE_KEY,
  loadClientDataset,
  saveClientDataset,
  setLocalSessionUserId,
} from '../services/apiClient';
import { posApi } from '../features/sales/posApi';
import { tenantApi } from '../features/sales/tenantApi';
import { eventsApi } from '../features/events/eventsApi';
import { organizerApi } from '../features/events/organizerApi';
import {
  identityApi,
  type DemoPresetRole,
  type UpdateProfileRequest,
} from '../features/identity/identityApi';
import type {
  ClientDataset,
  Event,
  EventBooth,
  EventParticipant,
  OfflineQueueStatusSnapshot,
  OfflineQueuedTransaction,
  Stamp,
  Tenant,
  TenantEvent,
  UserTypeCode,
  User,
  ViewMode,
} from '../types/types';

export type { DemoPresetRole } from '../features/identity/identityApi';

// ============================================================================
// LOCAL SESSION STORAGE KEYS
// ============================================================================

const ACTIVE_EVENT_ID_KEY = 'rallypos_active_event_id_v1';

// ============================================================================
// CONTEXT CONTRACTS
// ============================================================================

export interface RegisterPayload {
  email: string;
  username: string;
  password: string;
}

export interface LoginPayload {
  email: string;
  password: string;
}

export interface CreateEventPayload {
  name: string;
  description: string;
  min_stamp_spend_idr: number;
  admin_void_pin: string;
  cold_bounty_multiplier?: number;
  hidden_bounty_bonus_idr?: number;
  venue_zones?: string[];
  meetup_locations: string[];
  /** Migration 008: ISO dates; end_date only for multi-day events. */
  start_date?: string;
  end_date?: string;
  event_time?: string;
  venue_location?: string;
  /** Phase 15: optional 3rd-party ticketing API, saved with the event (null = none). */
  ticketing_verification?: TicketingConfigInput | null;
}

/** Phase 11: one-time, account-level Tenant brand (no event / booth / ticket). */
export interface CreateTenantProfilePayload {
  brandName: string;
  bio?: string;
  /** Static EMVCo QRIS string; can also be added later in Booth Setup. */
  qrisPayload?: string;
  socialHandle?: string;
}

/** Phase 11: check an existing Tenant brand into one event as a booth. */
export interface JoinEventAsBoothPayload {
  eventId: string;
  ticketUid: string;
  boothNumber: string;
  /** Which of the user's brands to use; defaults to the most recently updated one. */
  tenantId?: string;
}

export interface JoinEventResult {
  event: Event;
  roleType: UserTypeCode;
  participant: EventParticipant;
  /** The user's global brand (merchant tickets only). */
  tenant: Tenant | null;
  /** This event's booth for that brand (merchant tickets only). */
  tenantEvent: TenantEvent | null;
  isNewBrand: boolean;
  checkInStamp: Stamp;
  isNewJoin: boolean;
}

export interface JoinEventParams {
  eventId: string;
  uidCode: string;
  boothNumber?: string;
  /** Only used to create a brand when the user has none yet. */
  brandName?: string;
  brandDescription?: string;
  /** Pick one of the user's brands when they own several. */
  tenantId?: string;
}

export interface AppContextValue {
  isLoading: boolean;
  isDemoMode: boolean;
  currentUser: User | null;
  activeViewMode: ViewMode;
  activeEventId: string | null;
  activeEvent: Event | null;
  dataset: ClientDataset;
  offlineStatus: OfflineQueueStatusSnapshot;

  // Derived helpers for current user
  userParticipants: EventParticipant[];
  /** The user's global brands (persist across events). */
  userTenants: Tenant[];
  /** The user's booths across all events, joined with their brand. */
  userBooths: EventBooth[];

  // Auth & Workspace Actions
  registerWithEmail: (payload: RegisterPayload) => Promise<User>;
  loginWithEmail: (payload: LoginPayload) => Promise<User>;
  loginWithGoogle: () => Promise<void>;
  loginWithDemoAccount: (preset?: DemoPresetRole) => Promise<User>;
  /** Phase 15: full-page redirect into the KYUUCON OAuth + PKCE flow. */
  beginKyuuconSignIn: (redirectPath: string) => void;
  /** Phase 15: redeem the callback's single-use login ticket. */
  completeKyuuconLoginTicket: (loginTicket: string) => Promise<User>;
  /** Phase 15: 1-step onboarding (unique display name) for a new KYUUCON user. */
  finishKyuuconOnboarding: (onboardingToken: string, displayName: string) => Promise<User>;
  /** Phase 15 Demo Mode: the simulated KYUUCON modal's account choice. */
  demoKyuuconSignIn: (
    account: DemoKyuuconAccount
  ) => Promise<{ kind: 'session'; user: User; linked: boolean } | { kind: 'onboarding'; onboardingToken: string }>;
  logout: () => Promise<void>;
  switchViewMode: (mode: ViewMode) => Promise<void>;
  /** Display name and/or leaderboard privacy; the session user updates in place. */
  updateProfile: (payload: UpdateProfileRequest) => Promise<User>;
  changePassword: (currentPassword: string, newPassword: string) => Promise<void>;
  createEvent: (payload: CreateEventPayload) => Promise<Event>;
  updateEventMeetupLocations: (eventId: string, locations: string[]) => Promise<Event>;
  /** Create the user's reusable Tenant brand; unlocks the Visitor / Tenant switcher. */
  createTenantProfile: (payload: CreateTenantProfilePayload) => Promise<{ user: User; tenant: Tenant }>;
  /** Link the user's Tenant brand (menu + QRIS) to one event as a booth. */
  joinEventAsBooth: (
    payload: JoinEventAsBoothPayload
  ) => Promise<{ user: User; tenant: Tenant; tenantEvent: TenantEvent }>;

  // Event & Ticket Gate Actions
  setActiveEventId: (eventId: string | null) => void;
  joinEventWithTicketUid: (params: JoinEventParams) => Promise<JoinEventResult>;
  getParticipantForEvent: (eventId: string) => EventParticipant | null;
  /** The current user's booth (tenant_events + brand) at an event, if any. */
  getBoothForEvent: (eventId: string) => EventBooth | null;

  // Dataset State & Sync Utilities
  updateDataset: (updater: (prev: ClientDataset) => ClientDataset) => void;
  refreshDataset: () => Promise<void>;
  /** Live refresh of one event's rows only (orders, booths, stamps, meetups). */
  refreshEventScope: (eventId: string) => Promise<void>;
  /** Live refresh of one event's meetup feed only. */
  refreshEventMeetups: (eventId: string) => Promise<void>;
  triggerManualSync: () => Promise<void>;
  resetDemoState: () => void;
}

const AppContext = createContext<AppContextValue | undefined>(undefined);

const INITIAL_OFFLINE_STATUS: OfflineQueueStatusSnapshot = {
  isOnline: typeof navigator !== 'undefined' ? navigator.onLine : true,
  pendingCount: 0,
  syncingCount: 0,
  failedCount: 0,
  totalQueuedCount: 0,
  isSyncing: false,
  lastSyncedAt: null,
  badgeState: 'synced',
};

// ============================================================================
// PROVIDER IMPLEMENTATION
// ============================================================================

export const AppProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [dataset, setDataset] = useState<ClientDataset>(() => loadClientDataset());
  const [currentUserId, setCurrentUserId] = useState<string | null>(() => {
    if (typeof window === 'undefined') return null;
    return window.localStorage.getItem('rallypos_demo_session_user_id_v1');
  });
  const [activeEventId, setActiveEventIdState] = useState<string | null>(() => {
    if (typeof window === 'undefined') return null;
    return window.localStorage.getItem(ACTIVE_EVENT_ID_KEY);
  });
  const [isLoading, setIsLoading] = useState<boolean>(isRemoteApiConfigured);
  const [isFallbackMode, setIsFallbackMode] = useState<boolean>(
    !isRemoteApiConfigured
  );
  const [offlineStatus, setOfflineStatus] =
    useState<OfflineQueueStatusSnapshot>(INITIAL_OFFLINE_STATUS);

  const isDemoMode = !isRemoteApiConfigured || isFallbackMode;

  const updateDataset = useCallback(
    (updater: (prev: ClientDataset) => ClientDataset) => {
      setDataset((prev) => {
        const next = updater(prev);
        if (isDemoMode) {
          saveClientDataset(next);
        }
        return next;
      });
    },
    [isDemoMode]
  );

  // Demo Mode: another tab changed the local store (e.g. a visitor claimed a
  // walk-up receipt there), so reload it instead of saving a stale copy over it.
  useEffect(() => {
    if (!isDemoMode || typeof window === 'undefined') return undefined;
    const onStorage = (e: StorageEvent) => {
      if (e.key === DEMO_STORE_KEY) setDataset(loadClientDataset());
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, [isDemoMode]);

  // Hydrate events & participant state via REST API client (with automatic local fallback)
  const refreshDataset = useCallback(async () => {
    const res = await eventsApi.getEvents();
    setIsFallbackMode(apiClient.isFallbackActive());
    setDataset((prev) => {
      const mergedUsers =
        Array.isArray(res.users) && res.users.length > 0 ? res.users : prev.users;
      return {
        users: mergedUsers,
        events: res.events ?? prev.events,
        ticket_uids: res.ticket_uids ?? prev.ticket_uids,
        event_participants: res.participants ?? prev.event_participants,
        tenants: res.tenants ?? prev.tenants,
        tenant_events: res.tenant_events ?? prev.tenant_events,
        tenant_items: res.tenant_items ?? prev.tenant_items,
        stamps: res.stamps ?? prev.stamps,
        transactions: res.transactions ?? prev.transactions,
        event_chat_messages: res.meetups ?? prev.event_chat_messages,
      };
    });
  }, []);

  const refreshEventScope = useCallback(async (eventId: string) => {
    const res = await eventsApi.getEventScope(eventId);
    if (apiClient.isFallbackActive()) return; // Demo Mode already holds the local truth
    setDataset((prev) => mergeEventScope(prev, eventId, res));
  }, []);

  const refreshEventMeetups = useCallback(async (eventId: string) => {
    const res = await apiClient.getEventMeetups(eventId);
    if (apiClient.isFallbackActive()) return;
    setDataset((prev) => mergeEventMeetups(prev, eventId, res.messages));
  }, []);

  // Bootstrap session & events on initial mount
  useEffect(() => {
    let mounted = true;

    const initApp = async () => {
      try {
        const sessionRes = await identityApi.getSession();
        if (mounted && sessionRes.user) {
          const user = sessionRes.user;
          setCurrentUserId(user.id);
          setDataset((prev) => {
            const exists = prev.users.some((u) => u.id === user.id);
            return {
              ...prev,
              users: exists
                ? prev.users.map((u) => (u.id === user.id ? user : u))
                : [...prev.users, user],
            };
          });
        }
        await refreshDataset();
        if (mounted) {
          setIsFallbackMode(apiClient.isFallbackActive());
        }
      } catch {
        if (mounted) {
          setIsFallbackMode(apiClient.isFallbackActive());
        }
      } finally {
        if (mounted) {
          setIsLoading(false);
        }
      }
    };

    void initApp();

    return () => {
      mounted = false;
    };
  }, [refreshDataset]);

  // Offline Queue Subscription & Auto-Sync
  const syncTransactionHandler = useCallback(
    async (queued: OfflineQueuedTransaction): Promise<SyncOutcome> => {
      try {
        const res = await posApi.processPosCheckout(
          {
            client_tx_id: queued.clientTxId,
            event_id: queued.eventId,
            tenant_event_id: queued.tenantEventId,
            buyer_qr_code: queued.buyerQrCode,
            actual_amount_idr: queued.actualAmountIdr,
            items: queued.items.length > 0 ? queued.items : null,
          },
          // Stable per queued sale, so every sync retry is the same attempt.
          { idempotencyKey: queued.clientTxId }
        );
        setIsFallbackMode(apiClient.isFallbackActive());
        // Phase 13: the synced sale took stock on the server; refresh the tiles.
        if (res.stock_items?.length) {
          setDataset((prev) => ({
            ...prev,
            tenant_items: mergeStockItems(prev.tenant_items, res.stock_items),
          }));
        }
        return { outcome: 'synced' };
      } catch (err) {
        const message = err instanceof Error ? err.message : 'Sync failed';
        // Phase 13: sold out while the sale sat in the queue. Retrying cannot
        // help until the seller restocks, so park it as failed (retry by hand).
        if (isOutOfStockError(err)) {
          return { outcome: 'permanent_error', message };
        }
        if (
          err instanceof ApiHttpError &&
          err.status >= 400 &&
          err.status < 500 &&
          (message.includes('COOLDOWN_ACTIVE') ||
            message.includes('not registered') ||
            message.includes('not active'))
        ) {
          return { outcome: 'permanent_error', message };
        }
        if (
          message.includes('COOLDOWN_ACTIVE') ||
          message.includes('not registered') ||
          message.includes('not active')
        ) {
          return { outcome: 'permanent_error', message };
        }
        return { outcome: 'retryable_error', message };
      }
    },
    []
  );

  useEffect(() => {
    const unsubStatus = offlineQueue.subscribe(setOfflineStatus);
    const stopAutoSync = offlineQueue.startAutoSync(syncTransactionHandler);
    return () => {
      unsubStatus();
      stopAutoSync();
    };
  }, [syncTransactionHandler]);

  const currentUser = useMemo(
    () => dataset.users.find((u) => u.id === currentUserId) ?? null,
    [dataset.users, currentUserId]
  );

  const activeViewMode: ViewMode = useMemo(() => {
    if (!currentUser) return 'buyer';
    if (!isMerchant(currentUser)) return 'buyer';
    return currentUser.active_view_mode;
  }, [currentUser]);

  const activeEvent = useMemo(
    () => dataset.events.find((e) => e.id === activeEventId) ?? null,
    [dataset.events, activeEventId]
  );

  const userParticipants = useMemo(() => {
    if (!currentUser) return [];
    return dataset.event_participants.filter((p) => p.user_id === currentUser.id);
  }, [dataset.event_participants, currentUser]);

  const userTenants = useMemo(() => {
    if (!currentUser) return [];
    return dataset.tenants.filter((t) => t.owner_user_id === currentUser.id);
  }, [dataset.tenants, currentUser]);

  const userBooths = useMemo(() => {
    if (!currentUser) return [];
    return buildEventBooths(dataset).filter((b) => b.owner_user_id === currentUser.id);
  }, [dataset, currentUser]);

  const setActiveEventId = useCallback((eventId: string | null) => {
    setActiveEventIdState(eventId);
    if (typeof window !== 'undefined') {
      if (eventId) {
        window.localStorage.setItem(ACTIVE_EVENT_ID_KEY, eventId);
      } else {
        window.localStorage.removeItem(ACTIVE_EVENT_ID_KEY);
      }
    }
  }, []);

  const persistSessionUser = useCallback((userId: string | null) => {
    setCurrentUserId(userId);
    setLocalSessionUserId(userId);
  }, []);

  // --------------------------------------------------------------------------
  // AUTHENTICATION ACTIONS
  // --------------------------------------------------------------------------

  const registerWithEmail = useCallback(
    async ({ email, username, password }: RegisterPayload): Promise<User> => {
      const normalizedEmail = email.trim().toLowerCase();
      if (!normalizedEmail || !normalizedEmail.includes('@')) {
        throw new Error('Please enter a valid email address.');
      }
      // Phase 14: the same 2-32 char, trimmed rule as the server.
      const cleanUsername = normalizeDisplayName(username);
      if (password.length < 6) {
        throw new Error('Password must be at least 6 characters.');
      }

      const { user } = await identityApi.register({
        email: normalizedEmail,
        username: cleanUsername,
        password,
      });
      setIsFallbackMode(apiClient.isFallbackActive());

      setDataset((prev) => {
        const exists = prev.users.some((u) => u.id === user.id);
        return {
          ...prev,
          users: exists
            ? prev.users.map((u) => (u.id === user.id ? user : u))
            : [...prev.users, user],
        };
      });
      persistSessionUser(user.id);
      await refreshDataset();
      return user;
    },
    [persistSessionUser, refreshDataset]
  );

  const loginWithEmail = useCallback(
    async ({ email, password }: LoginPayload): Promise<User> => {
      const normalizedEmail = email.trim().toLowerCase();
      if (!normalizedEmail || !normalizedEmail.includes('@')) {
        throw new Error('Please enter a valid email address.');
      }
      if (password.length < 1) {
        throw new Error('Please enter your password.');
      }

      const { user } = await identityApi.login({
        email: normalizedEmail,
        password,
      });
      setIsFallbackMode(apiClient.isFallbackActive());

      setDataset((prev) => {
        const exists = prev.users.some((u) => u.id === user.id);
        return {
          ...prev,
          users: exists
            ? prev.users.map((u) => (u.id === user.id ? user : u))
            : [...prev.users, user],
        };
      });
      persistSessionUser(user.id);
      await refreshDataset();
      return user;
    },
    [persistSessionUser, refreshDataset]
  );

  const loginWithGoogle = useCallback(async (): Promise<void> => {
    if (!isRemoteApiConfigured || isFallbackMode) {
      throw new Error(
        'Google OAuth requires a running backend configured via VITE_API_BASE_URL. Use "Launch Demo Preview" for instant standalone testing.'
      );
    }
    window.location.assign(
      `${API_BASE_URL}/api/auth/google?redirect=${encodeURIComponent(
        `${window.location.origin}/events`
      )}`
    );
  }, [isFallbackMode]);

  const loginWithDemoAccount = useCallback(
    async (preset: DemoPresetRole = 'fresh_buyer'): Promise<User> => {
      const { user } = await identityApi.loginDemo(preset);
      setIsFallbackMode(apiClient.isFallbackActive());

      setDataset((prev) => {
        const exists = prev.users.some((u) => u.id === user.id);
        return {
          ...prev,
          users: exists
            ? prev.users.map((u) => (u.id === user.id ? user : u))
            : [...prev.users, user],
        };
      });
      persistSessionUser(user.id);
      await refreshDataset();
      return user;
    },
    [persistSessionUser, refreshDataset]
  );

  // --------------------------------------------------------------------------
  // PHASE 15: "CONTINUE WITH KYUUCON"
  // --------------------------------------------------------------------------

  const adoptSignedInUser = useCallback(
    async (user: User): Promise<User> => {
      setIsFallbackMode(apiClient.isFallbackActive());
      setDataset((prev) => {
        const exists = prev.users.some((u) => u.id === user.id);
        return {
          ...prev,
          users: exists ? prev.users.map((u) => (u.id === user.id ? user : u)) : [...prev.users, user],
        };
      });
      persistSessionUser(user.id);
      await refreshDataset();
      return user;
    },
    [persistSessionUser, refreshDataset]
  );

  const beginKyuuconSignIn = useCallback((redirectPath: string): void => {
    window.location.assign(identityApi.kyuuconStartUrl(redirectPath));
  }, []);

  const completeKyuuconLoginTicket = useCallback(
    async (loginTicket: string): Promise<User> => {
      const { user } = await identityApi.redeemKyuuconLoginTicket(loginTicket);
      return adoptSignedInUser(user);
    },
    [adoptSignedInUser]
  );

  const finishKyuuconOnboarding = useCallback(
    async (onboardingToken: string, displayName: string): Promise<User> => {
      const { user } = await identityApi.completeKyuuconSignIn(onboardingToken, displayName);
      return adoptSignedInUser(user);
    },
    [adoptSignedInUser]
  );

  const demoKyuuconSignIn = useCallback(
    async (account: DemoKyuuconAccount) => {
      const outcome = identityApi.demoKyuuconSignIn(account);
      if (outcome.kind === 'onboarding') return outcome;
      const user = await adoptSignedInUser(outcome.auth.user);
      return { kind: 'session' as const, user, linked: outcome.linked };
    },
    [adoptSignedInUser]
  );

  const logout = useCallback(async (): Promise<void> => {
    await identityApi.logout();
    persistSessionUser(null);
    setActiveEventId(null);
  }, [persistSessionUser, setActiveEventId]);

  // --------------------------------------------------------------------------
  // BUYER <-> MERCHANT WORKSPACE MODE SWITCHER & ONBOARDING
  // --------------------------------------------------------------------------

  const switchViewMode = useCallback(
    async (mode: ViewMode): Promise<void> => {
      if (!currentUser) return;
      if (mode === 'merchant' && !isMerchant(currentUser)) {
        throw new Error('Complete "Register as Tenant" onboarding first.');
      }

      const { user: updatedUser } = await identityApi.switchViewMode(
        mode,
        currentUser.id
      );
      setIsFallbackMode(apiClient.isFallbackActive());

      updateDataset((prev) => ({
        ...prev,
        users: prev.users.map((u) =>
          u.id === currentUser.id ? updatedUser : u
        ),
      }));
    },
    [currentUser, updateDataset]
  );

  const updateProfile = useCallback(
    async (payload: UpdateProfileRequest): Promise<User> => {
      if (!currentUser) {
        throw new Error('Please sign in first.');
      }
      const { user: updatedUser } = await identityApi.updateProfile(payload, currentUser.id);
      setIsFallbackMode(apiClient.isFallbackActive());
      // currentUser is derived from dataset.users, so the navbar, profile and
      // every open screen pick up the change immediately.
      updateDataset((prev) => ({
        ...prev,
        users: prev.users.map((u) => (u.id === updatedUser.id ? updatedUser : u)),
      }));
      return updatedUser;
    },
    [currentUser, updateDataset]
  );

  const changePassword = useCallback(
    async (currentPassword: string, newPassword: string): Promise<void> => {
      if (!currentUser) {
        throw new Error('Please sign in first.');
      }
      await identityApi.changePassword({
        current_password: currentPassword,
        new_password: newPassword,
      });
      setIsFallbackMode(apiClient.isFallbackActive());
    },
    [currentUser]
  );

  const createEvent = useCallback(
    async (payload: CreateEventPayload): Promise<Event> => {
      const { event } = await organizerApi.createEvent(payload, currentUser?.id);
      setIsFallbackMode(apiClient.isFallbackActive());
      updateDataset((prev) => ({
        ...prev,
        events: [event, ...prev.events],
      }));
      return event;
    },
    [currentUser, updateDataset]
  );

  const updateEventMeetupLocations = useCallback(
    async (eventId: string, locations: string[]): Promise<Event> => {
      const { event } = await organizerApi.updateEventMeetupLocations(eventId, locations);
      setIsFallbackMode(apiClient.isFallbackActive());
      updateDataset((prev) => ({
        ...prev,
        events: prev.events.map((item) => (item.id === eventId ? event : item)),
      }));
      return event;
    },
    [updateDataset]
  );

  // --------------------------------------------------------------------------
  // TICKET CODE CHECK-IN GATE (ENROLLS USER, MINTS EV-XXXXXX QR & STAMP #1)
  // --------------------------------------------------------------------------

  const joinEventWithTicketUid = useCallback(
    async ({
      eventId,
      uidCode,
      boothNumber,
      brandName,
      brandDescription,
      tenantId,
    }: JoinEventParams): Promise<JoinEventResult> => {
      if (!currentUser) {
        throw new Error('Please sign in before joining an event.');
      }

      const normalizedCode = uidCode.trim().toUpperCase();
      if (!normalizedCode) {
        throw new Error('Please enter your Event Ticket Code.');
      }

      const res = await eventsApi.checkInEvent(
        eventId,
        {
          uid_code: normalizedCode,
          booth_number: boothNumber,
          brand_name: brandName,
          brand_description: brandDescription,
          tenant_id: tenantId,
        },
        currentUser.id
      );
      setIsFallbackMode(apiClient.isFallbackActive());

      // Synchronize full dataset state cleanly
      if (apiClient.isFallbackActive()) {
        setDataset(loadClientDataset());
      } else {
        await refreshDataset();
      }

      setActiveEventId(eventId);
      return {
        event: res.event,
        roleType: res.role_type,
        participant: res.participant,
        tenant: res.tenant,
        tenantEvent: res.tenant_event,
        isNewBrand: res.is_new_brand,
        checkInStamp: res.check_in_stamp,
        isNewJoin: res.is_new_join,
      };
    },
    [currentUser, refreshDataset, setActiveEventId]
  );

  const createTenantProfile = useCallback(
    async ({
      brandName,
      bio,
      qrisPayload,
      socialHandle,
    }: CreateTenantProfilePayload): Promise<{ user: User; tenant: Tenant }> => {
      if (!currentUser) {
        throw new Error('Authentication required.');
      }
      const cleanBrand = brandName.trim();
      if (cleanBrand.length < 2) {
        throw new Error('Brand / Booth name must be at least 2 characters.');
      }

      const res = await tenantApi.createTenantProfile(
        {
          brand_name: cleanBrand,
          description: bio?.trim() || undefined,
          qris_payload: qrisPayload?.trim() || undefined,
          social_handle: socialHandle?.trim() || undefined,
        },
        currentUser.id
      );
      setIsFallbackMode(apiClient.isFallbackActive());

      if (apiClient.isFallbackActive()) {
        setDataset(loadClientDataset());
      } else {
        // No event scope yet: merge the new brand + upgraded user in place.
        updateDataset((prev) => ({
          ...prev,
          tenants: upsertById(prev.tenants, res.tenant),
          users: prev.users.map((u) => (u.id === res.user.id ? res.user : u)),
        }));
      }
      return res;
    },
    [currentUser, updateDataset]
  );

  const joinEventAsBooth = useCallback(
    async ({
      eventId,
      ticketUid,
      boothNumber,
      tenantId,
    }: JoinEventAsBoothPayload): Promise<{ user: User; tenant: Tenant; tenantEvent: TenantEvent }> => {
      if (!currentUser) {
        throw new Error('Authentication required.');
      }

      const normalizedCode = ticketUid.trim().toUpperCase();
      const cleanBoothNumber = boothNumber.trim().toUpperCase();
      if (!dataset.tenants.some((t) => t.owner_user_id === currentUser.id)) {
        throw new Error('Create your Tenant profile first (Register as Tenant).');
      }
      if (!normalizedCode) {
        throw new Error('Please enter your Booth Event Ticket Code.');
      }
      if (!cleanBoothNumber) {
        throw new Error('Please enter your Booth No.');
      }

      const res = await eventsApi.linkBooth(
        eventId,
        {
          uid_code: normalizedCode,
          booth_number: cleanBoothNumber,
          tenant_id: tenantId,
        },
        currentUser.id
      );
      setIsFallbackMode(apiClient.isFallbackActive());

      if (apiClient.isFallbackActive()) {
        setDataset(loadClientDataset());
      } else {
        await refreshDataset();
      }

      setActiveEventId(eventId);
      return { user: res.user, tenant: res.tenant, tenantEvent: res.tenant_event };
    },
    [currentUser, dataset.tenants, refreshDataset, setActiveEventId]
  );

  const getParticipantForEvent = useCallback(
    (eventId: string): EventParticipant | null => {
      if (!currentUser) return null;
      return (
        dataset.event_participants.find(
          (p) => p.event_id === eventId && p.user_id === currentUser.id
        ) ?? null
      );
    },
    [currentUser, dataset.event_participants]
  );

  const getBoothForEvent = useCallback(
    (eventId: string): EventBooth | null => {
      if (!currentUser) return null;
      return findUserBooth(dataset, eventId, currentUser.id);
    },
    [currentUser, dataset]
  );

  const triggerManualSync = useCallback(async (): Promise<void> => {
    await offlineQueue.syncQueue(syncTransactionHandler);
  }, [syncTransactionHandler]);

  const resetDemoState = useCallback(() => {
    apiClient.resetLocalState();
    const fresh = loadClientDataset();
    setDataset(fresh);
    if (typeof window !== 'undefined') {
      window.localStorage.removeItem(ACTIVE_EVENT_ID_KEY);
    }
    persistSessionUser(null);
    setActiveEventId(null);
    void offlineQueue.clearQueue();
  }, [persistSessionUser, setActiveEventId]);

  const value = useMemo<AppContextValue>(
    () => ({
      isLoading,
      isDemoMode,
      currentUser,
      activeViewMode,
      activeEventId,
      activeEvent,
      dataset,
      offlineStatus,
      userParticipants,
      userTenants,
      userBooths,
      registerWithEmail,
      loginWithEmail,
      loginWithGoogle,
      loginWithDemoAccount,
      beginKyuuconSignIn,
      completeKyuuconLoginTicket,
      finishKyuuconOnboarding,
      demoKyuuconSignIn,
      logout,
      switchViewMode,
      updateProfile,
      changePassword,
      createEvent,
      updateEventMeetupLocations,
      createTenantProfile,
      joinEventAsBooth,
      setActiveEventId,
      joinEventWithTicketUid,
      getParticipantForEvent,
      getBoothForEvent,
      updateDataset,
      refreshDataset,
      refreshEventScope,
      refreshEventMeetups,
      triggerManualSync,
      resetDemoState,
    }),
    [
      isLoading,
      isDemoMode,
      currentUser,
      activeViewMode,
      activeEventId,
      activeEvent,
      dataset,
      offlineStatus,
      userParticipants,
      userTenants,
      userBooths,
      registerWithEmail,
      loginWithEmail,
      loginWithGoogle,
      loginWithDemoAccount,
      beginKyuuconSignIn,
      completeKyuuconLoginTicket,
      finishKyuuconOnboarding,
      demoKyuuconSignIn,
      logout,
      switchViewMode,
      updateProfile,
      changePassword,
      createEvent,
      updateEventMeetupLocations,
      createTenantProfile,
      joinEventAsBooth,
      setActiveEventId,
      joinEventWithTicketUid,
      getParticipantForEvent,
      getBoothForEvent,
      updateDataset,
      refreshDataset,
      refreshEventScope,
      refreshEventMeetups,
      triggerManualSync,
      resetDemoState,
    ]
  );

  return <AppContext.Provider value={value}>{children}</AppContext.Provider>;
};

export function useApp(): AppContextValue {
  const ctx = useContext(AppContext);
  if (!ctx) {
    throw new Error('useApp must be used within an AppProvider');
  }
  return ctx;
}