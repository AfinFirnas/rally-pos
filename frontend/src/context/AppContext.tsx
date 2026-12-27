import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { cashierApi, type CashierSecret } from '../features/cashier/cashierApi';
import { storedCashierLock, watchCashierLock, type CashierLock } from '../features/cashier/cashierLock';
import type { EventChanges } from '../features/events/eventEdit';
import { eventsApi } from '../features/events/eventsApi';
import { organizerApi } from '../features/events/organizerApi';
import { NEW_PASSWORD_MIN_LENGTH, normalizeDisplayName } from '../features/identity/accountSettings';
import type { PendingVerification } from '../features/identity/emailVerification';
import {
  identityApi,
  type DemoPresetRole,
  type SignInOutcome,
  type UpdateProfileRequest,
} from '../features/identity/identityApi';
import type { DemoKyuuconAccount } from '../features/identity/kyuuconSso';
import { isMerchant, ORGANIZER } from '../features/identity/roles';
import { mergeStockItems } from '../features/sales/itemStock';
import { offlineQueue, type SyncOutcome } from '../features/sales/offlineQueue';
import { posApi } from '../features/sales/posApi';
import { tenantApi } from '../features/sales/tenantApi';
import { buildEventBooths, findUserBooth, upsertById } from '../lib/booths';
import { mergeEventMeetups, mergeEventScope } from '../lib/eventScope';
import { reuseUnchanged } from '../lib/structuralShare';
import { subscribeLocalDataset } from '../services/api/localStore';
import { clearSession } from '../services/api/authStorage';
import {
  API_BASE_URL,
  ApiHttpError,
  apiClient,
  isRemoteApiConfigured,
  loadClientDataset,
  saveClientDataset,
  setLocalSessionUserId,
} from '../services/apiClient';
import type {
  CheckInMode,
  ClientDataset,
  Event,
  EventBooth,
  EventParticipant,
  OfflineQueuedTransaction,
  Tenant,
  TenantEvent,
  User,
  ViewMode,
} from '../types/types';
import {
  classifyOfflineSyncError,
  emptyDataset,
  mergeBootstrapDataset,
  upsertUserInDataset,
} from './appContextHelpers';
import type {
  AppActions,
  AppContextValue,
  AppData,
  AppSession,
  CreateEventPayload,
  CreateTenantProfilePayload,
  JoinEventAsBoothPayload,
  JoinEventParams,
  JoinEventResult,
  LoginPayload,
  RegisterPayload,
  SignInResult,
} from './appContextTypes';

export type { DemoPresetRole } from '../features/identity/identityApi';
export type {
  AppContextValue,
  CreateEventPayload,
  CreateTenantProfilePayload,
  JoinEventAsBoothPayload,
  JoinEventParams,
  JoinEventResult,
  LoginPayload,
  RegisterPayload,
} from './appContextTypes';

const ACTIVE_EVENT_ID_KEY = 'rallypos_active_event_id_v1';
const DEMO_SESSION_USER_KEY = 'rallypos_demo_session_user_id_v1';

// Three contexts, so a sale re-renders what shows sales and nothing else:
// components that only need the user or an action skip dataset changes.
const SessionContext = createContext<AppSession | undefined>(undefined);
const ActionsContext = createContext<AppActions | undefined>(undefined);
const AppContext = createContext<AppContextValue | undefined>(undefined);

export const AppProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [dataset, setDataset] = useState<ClientDataset>(() =>
    isRemoteApiConfigured ? emptyDataset() : loadClientDataset()
  );
  const [currentUserId, setCurrentUserId] = useState<string | null>(() =>
    typeof window !== 'undefined' ? window.localStorage.getItem(DEMO_SESSION_USER_KEY) : null
  );
  const [activeEventId, setActiveEventIdState] = useState<string | null>(() =>
    typeof window !== 'undefined' ? window.localStorage.getItem(ACTIVE_EVENT_ID_KEY) : null
  );
  const [isLoading, setIsLoading] = useState<boolean>(isRemoteApiConfigured);
  const [isFallbackMode, setIsFallbackMode] = useState<boolean>(!isRemoteApiConfigured);
  // Read before the first paint, so a reload never shows the full app first.
  const [cashierLock, setCashierLock] = useState<CashierLock | null>(storedCashierLock);

  const isDemoMode = !isRemoteApiConfigured || isFallbackMode;
  /**
   * True while `dataset` is a live server's answer. That answer is masked for
   * this viewer (other people's totals read 0, their sales are left out), so it
   * must never be saved as the Demo Mode store: that is how a pass with 8 stamps
   * and rank #5 ended up with "Total Spent: Rp 0".
   */
  const holdsLiveData = useRef(isRemoteApiConfigured);
  /** Goes up when the device is locked or unlocked: answers asked for before are for somebody else. */
  const holder = useRef(0);

  /** Replace the tables, keeping every unchanged row (see structuralShare.ts). */
  const applyDataset = useCallback((merge: (prev: ClientDataset) => ClientDataset) => {
    setDataset((prev) => reuseUnchanged(prev, merge(prev)));
  }, []);

  const showDemoStore = useCallback(() => {
    holdsLiveData.current = false;
    applyDataset(loadClientDataset);
  }, [applyDataset]);

  const updateDataset = useCallback(
    (updater: (prev: ClientDataset) => ClientDataset) => {
      const isDemoData = apiClient.isFallbackActive() && !holdsLiveData.current;
      setDataset((prev) => {
        const next = reuseUnchanged(prev, updater(prev));
        if (isDemoData && next !== prev) saveClientDataset(next);
        return next;
      });
    },
    []
  );

  // Another tab changed the Demo Mode store.
  useEffect(() => {
    if (!isDemoMode) return undefined;
    return subscribeLocalDataset(() => {
      if (!holdsLiveData.current) showDemoStore();
    });
  }, [isDemoMode, showDemoStore]);

  const refreshDataset = useCallback(async () => {
    const askedBy = holder.current;
    const res = await eventsApi.getEvents();
    if (askedBy !== holder.current) return;
    const isFallback = apiClient.isFallbackActive();
    setIsFallbackMode(isFallback);
    if (isFallback) {
      showDemoStore();
      return;
    }
    holdsLiveData.current = true;
    applyDataset((prev) => mergeBootstrapDataset(prev, res));
  }, [applyDataset, showDemoStore]);

  const refreshEventScope = useCallback(async (eventId: string) => {
    const askedBy = holder.current;
    const res = await eventsApi.getEventScope(eventId);
    if (askedBy !== holder.current) return;
    if (apiClient.isFallbackActive()) {
      // Demo Mode's server is the local store. A dropped connection keeps the live data.
      if (!holdsLiveData.current) showDemoStore();
      return;
    }
    // The server is back: never mix its rows into the demo tables.
    if (!holdsLiveData.current) return refreshDataset();
    applyDataset((prev) => mergeEventScope(prev, eventId, res));
  }, [applyDataset, refreshDataset, showDemoStore]);

  const refreshEventMeetups = useCallback(async (eventId: string) => {
    const res = await apiClient.getEventMeetups(eventId);
    if (apiClient.isFallbackActive() || !holdsLiveData.current) return;
    applyDataset((prev) => mergeEventMeetups(prev, eventId, res.messages));
  }, [applyDataset]);

  useEffect(() => {
    let mounted = true;
    const initApp = async () => {
      try {
        const sessionRes = await identityApi.getSession();
        if (mounted) setCashierLock(sessionRes.cashier ?? storedCashierLock());
        if (mounted && sessionRes.user) {
          const user = sessionRes.user;
          setCurrentUserId(user.id);
          setDataset((prev) => upsertUserInDataset(prev, user));
        }
        await refreshDataset();
        if (mounted) setIsFallbackMode(apiClient.isFallbackActive());
      } catch (err) {
        if (mounted) setIsFallbackMode(apiClient.isFallbackActive());
        // Unlocked elsewhere or expired: only signing in again helps.
        if (mounted && err instanceof ApiHttpError && err.status === 401 && storedCashierLock()) {
          clearSession();
          setCashierLock(null);
          setCurrentUserId(null);
        }
      } finally {
        if (mounted) setIsLoading(false);
      }
    };

    void initApp();
    return () => {
      mounted = false;
    };
  }, [refreshDataset]);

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
          { idempotencyKey: queued.clientTxId }
        );
        setIsFallbackMode(apiClient.isFallbackActive());
        if (res.stock_items?.length) {
          setDataset((prev) => ({
            ...prev,
            tenant_items: mergeStockItems(prev.tenant_items, res.stock_items),
          }));
        }
        return { outcome: 'synced' };
      } catch (err) {
        return classifyOfflineSyncError(err);
      }
    },
    []
  );

  useEffect(() => {
    return offlineQueue.startAutoSync(syncTransactionHandler);
  }, [syncTransactionHandler]);

  const currentUser = useMemo(() => {
    const user = dataset.users.find((u) => u.id === currentUserId) ?? null;
    if (!user || !cashierLock) return user;
    // Whoever holds a locked device is the seller's helper, never an organizer.
    return { ...user, roles: user.roles.filter((r) => r !== ORGANIZER), event_roles: [], active_view_mode: 'merchant' as const };
  }, [dataset.users, currentUserId, cashierLock]);

  // Locked or unlocked in another tab: start over, so nothing loaded for the
  // other holder stays on this page.
  const shownLock = useRef(cashierLock);
  shownLock.current = cashierLock;
  useEffect(() => watchCashierLock(() => shownLock.current, () => window.location.reload()), []);

  const activeViewMode: ViewMode = useMemo(() => {
    if (!currentUser || !isMerchant(currentUser)) return 'buyer';
    return currentUser.active_view_mode;
  }, [currentUser]);

  const activeEvent = useMemo(
    () => dataset.events.find((e) => e.id === activeEventId) ?? null,
    [dataset.events, activeEventId]
  );

  const userParticipants = useMemo(
    () => (currentUser ? dataset.event_participants.filter((p) => p.user_id === currentUser.id) : []),
    [dataset.event_participants, currentUser]
  );

  const userTenants = useMemo(
    () => (currentUser ? dataset.tenants.filter((t) => t.owner_user_id === currentUser.id) : []),
    [dataset.tenants, currentUser]
  );

  const { tenants, tenant_events: tenantEvents, event_participants: participants } = dataset;
  const userBooths = useMemo(
    () =>
      currentUser
        ? buildEventBooths({ tenants, tenant_events: tenantEvents }).filter(
            (b) => b.owner_user_id === currentUser.id
          )
        : [],
    [tenants, tenantEvents, currentUser]
  );

  /** What the actions read, so that they (and every child holding one) never change. */
  const latest = useRef({ currentUser, isFallbackMode, tenants });
  latest.current = { currentUser, isFallbackMode, tenants };

  const setActiveEventId = useCallback((eventId: string | null) => {
    setActiveEventIdState(eventId);
    if (typeof window === 'undefined') return;
    if (eventId) window.localStorage.setItem(ACTIVE_EVENT_ID_KEY, eventId);
    else window.localStorage.removeItem(ACTIVE_EVENT_ID_KEY);
  }, []);

  const persistSessionUser = useCallback((userId: string | null) => {
    setCurrentUserId(userId);
    setLocalSessionUserId(userId);
  }, []);

  const adoptSignedInUser = useCallback(
    async (user: User): Promise<User> => {
      setIsFallbackMode(apiClient.isFallbackActive());
      setDataset((prev) => upsertUserInDataset(prev, user));
      persistSessionUser(user.id);
      await refreshDataset();
      return user;
    },
    [persistSessionUser, refreshDataset]
  );

  /** Opens the session, or hands on that the account needs its emailed code. */
  const adoptSignIn = useCallback(
    async (outcome: SignInOutcome): Promise<SignInResult> => {
      if (outcome.kind === 'session') {
        return { kind: 'session', user: await adoptSignedInUser(outcome.auth.user) };
      }
      setIsFallbackMode(apiClient.isFallbackActive());
      return outcome;
    },
    [adoptSignedInUser]
  );

  const registerWithEmail = useCallback(
    async ({ email, username, password }: RegisterPayload): Promise<SignInResult> => {
      const normalizedEmail = email.trim().toLowerCase();
      if (!normalizedEmail || !normalizedEmail.includes('@')) {
        throw new Error('Please enter a valid email address.');
      }
      const cleanUsername = normalizeDisplayName(username);
      if (password.length < NEW_PASSWORD_MIN_LENGTH) {
        throw new Error(`Password must be at least ${NEW_PASSWORD_MIN_LENGTH} characters.`);
      }
      return adoptSignIn(
        await identityApi.register({ email: normalizedEmail, username: cleanUsername, password })
      );
    },
    [adoptSignIn]
  );

  const loginWithEmail = useCallback(
    async ({ email, password }: LoginPayload): Promise<SignInResult> => {
      const normalizedEmail = email.trim().toLowerCase();
      if (!normalizedEmail || !normalizedEmail.includes('@')) {
        throw new Error('Please enter a valid email address.');
      }
      if (password.length < 1) {
        throw new Error('Please enter your password.');
      }
      return adoptSignIn(await identityApi.login({ email: normalizedEmail, password }));
    },
    [adoptSignIn]
  );

  const verifyEmailOtp = useCallback(
    async (pending: PendingVerification, code: string): Promise<User> => {
      const { user } = await identityApi.verifyEmailOtp(pending, code);
      return adoptSignedInUser(user);
    },
    [adoptSignedInUser]
  );

  const loginWithGoogle = useCallback(async (): Promise<void> => {
    if (!isRemoteApiConfigured || latest.current.isFallbackMode) {
      throw new Error(
        'Google OAuth requires a running backend configured via VITE_API_BASE_URL. Use "Launch Demo Preview" for instant standalone testing.'
      );
    }
    window.location.assign(
      `${API_BASE_URL}/api/auth/google?redirect=${encodeURIComponent(
        `${window.location.origin}/events`
      )}`
    );
  }, []);

  const loginWithDemoAccount = useCallback(
    async (preset: DemoPresetRole = 'fresh_buyer'): Promise<User> => {
      const { user } = await identityApi.loginDemo(preset);
      return adoptSignedInUser(user);
    },
    [adoptSignedInUser]
  );

  const beginKyuuconSignIn = useCallback(async (redirectPath: string): Promise<void> => {
    window.location.assign(await identityApi.startKyuuconSignIn(redirectPath));
  }, []);

  const completeKyuuconLoginTicket = useCallback(
    async (loginTicket: string): Promise<SignInResult> =>
      adoptSignIn(await identityApi.redeemKyuuconLoginTicket(loginTicket)),
    [adoptSignIn]
  );

  const finishKyuuconOnboarding = useCallback(
    async (onboardingToken: string, displayName: string, email?: string): Promise<SignInResult> =>
      adoptSignIn(await identityApi.completeKyuuconSignIn(onboardingToken, displayName, email)),
    [adoptSignIn]
  );

  const demoKyuuconSignIn = useCallback(
    async (account: DemoKyuuconAccount) => {
      const outcome = identityApi.demoKyuuconSignIn(account);
      if (outcome.kind !== 'session') return outcome;
      const user = await adoptSignedInUser(outcome.auth.user);
      return { kind: 'session' as const, user, linked: outcome.linked };
    },
    [adoptSignedInUser]
  );

  const logout = useCallback(async (): Promise<void> => {
    await identityApi.logout();
    persistSessionUser(null);
    setActiveEventId(null);
    if (!isRemoteApiConfigured || apiClient.isFallbackActive()) return;
    // Nothing the signed-out account could see stays in memory.
    holdsLiveData.current = true;
    setDataset(emptyDataset());
    await refreshDataset().catch(() => undefined);
  }, [persistSessionUser, refreshDataset, setActiveEventId]);

  /** What was loaded for the last holder of the device leaves its memory. */
  const forgetLiveData = useCallback((user: User) => {
    if (holdsLiveData.current) setDataset(upsertUserInDataset(emptyDataset(), user));
  }, []);

  const lockCashierMode = useCallback(
    async (eventId: string, pin: string): Promise<void> => {
      const { user, cashier } = await cashierApi.lockCashierMode(eventId, pin);
      holder.current += 1;
      setCashierLock(cashier);
      setActiveEventId(eventId);
      setCurrentUserId(user.id);
      forgetLiveData(user);
      // Locked either way; the locked workspace offers to load again.
      await refreshDataset().catch(() => undefined);
    },
    [forgetLiveData, refreshDataset, setActiveEventId]
  );

  const unlockCashierMode = useCallback(
    async (secret: CashierSecret): Promise<void> => {
      let user: User;
      try {
        ({ user } = await cashierApi.unlockCashierMode(secret));
      } catch (err) {
        if (err instanceof ApiHttpError && err.status === 401) {
          setCashierLock(null);
          persistSessionUser(null);
        }
        throw err;
      }
      holder.current += 1;
      // The full console opens with the real figures, not the helper's zeros.
      await refreshDataset().catch(() => forgetLiveData(user));
      setDataset((prev) => upsertUserInDataset(prev, user));
      setCurrentUserId(user.id);
      setCashierLock(null);
    },
    [forgetLiveData, persistSessionUser, refreshDataset]
  );

  const switchViewMode = useCallback(
    async (mode: ViewMode): Promise<void> => {
      const { currentUser } = latest.current;
      if (!currentUser) return;
      if (mode === 'merchant' && !isMerchant(currentUser)) {
        throw new Error('Complete "Register as Tenant" onboarding first.');
      }
      const { user: updatedUser } = await identityApi.switchViewMode(mode, currentUser.id);
      setIsFallbackMode(apiClient.isFallbackActive());
      updateDataset((prev) => upsertUserInDataset(prev, updatedUser));
    },
    [updateDataset]
  );

  const updateProfile = useCallback(
    async (payload: UpdateProfileRequest): Promise<User> => {
      const { currentUser } = latest.current;
      if (!currentUser) throw new Error('Please sign in first.');
      const { user: updatedUser } = await identityApi.updateProfile(payload, currentUser.id);
      setIsFallbackMode(apiClient.isFallbackActive());
      updateDataset((prev) => upsertUserInDataset(prev, updatedUser));
      return updatedUser;
    },
    [updateDataset]
  );

  const changePassword = useCallback(
    async (currentPassword: string, newPassword: string): Promise<void> => {
      const { currentUser } = latest.current;
      if (!currentUser) throw new Error('Please sign in first.');
      await identityApi.changePassword({
        current_password: currentPassword,
        new_password: newPassword,
      });
      setIsFallbackMode(apiClient.isFallbackActive());
    },
    []
  );

  const createEvent = useCallback(
    async (payload: CreateEventPayload): Promise<Event> => {
      const { event } = await organizerApi.createEvent(payload, latest.current.currentUser?.id);
      setIsFallbackMode(apiClient.isFallbackActive());
      updateDataset((prev) => ({ ...prev, events: [event, ...prev.events] }));
      return event;
    },
    [updateDataset]
  );

  const updateEventDetails = useCallback(
    async (eventId: string, changes: EventChanges): Promise<Event> => {
      const { event } = await organizerApi.updateEventDetails(eventId, changes);
      setIsFallbackMode(apiClient.isFallbackActive());
      updateDataset((prev) => ({
        ...prev,
        events: prev.events.map((item) => (item.id === eventId ? event : item)),
      }));
      return event;
    },
    [updateDataset]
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

  const updateEventCheckInMode = useCallback(
    async (eventId: string, mode: CheckInMode): Promise<Event> => {
      const { event } = await organizerApi.updateEventCheckInMode(eventId, mode);
      setIsFallbackMode(apiClient.isFallbackActive());
      updateDataset((prev) => ({
        ...prev,
        events: prev.events.map((item) => (item.id === eventId ? event : item)),
      }));
      return event;
    },
    [updateDataset]
  );

  /** Only the banner: the rest of the event may have been edited meanwhile. */
  const showEventBanner = useCallback(
    (eventId: string, bannerUrl: string | null) => {
      setIsFallbackMode(apiClient.isFallbackActive());
      updateDataset((prev) => ({
        ...prev,
        events: prev.events.map((item) => (item.id === eventId ? { ...item, banner_url: bannerUrl } : item)),
      }));
    },
    [updateDataset]
  );

  const uploadEventBanner = useCallback(
    async (eventId: string, file: File): Promise<void> => {
      showEventBanner(eventId, await organizerApi.uploadEventBanner(eventId, file));
    },
    [showEventBanner]
  );

  const removeEventBanner = useCallback(
    async (eventId: string): Promise<void> => {
      await organizerApi.removeEventBanner(eventId);
      showEventBanner(eventId, null);
    },
    [showEventBanner]
  );

  const syncAfterMutation = useCallback(async () => {
    setIsFallbackMode(apiClient.isFallbackActive());
    if (apiClient.isFallbackActive()) showDemoStore();
    else await refreshDataset();
  }, [refreshDataset, showDemoStore]);

  const joinEventWithTicketUid = useCallback(
    async ({
      eventId,
      uidCode,
      boothNumber,
      brandName,
      brandDescription,
      tenantId,
    }: JoinEventParams): Promise<JoinEventResult> => {
      const { currentUser } = latest.current;
      if (!currentUser) throw new Error('Please sign in before joining an event.');
      const normalizedCode = uidCode.trim().toUpperCase();
      if (!normalizedCode) throw new Error('Please enter your Event Ticket Code.');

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
      await syncAfterMutation();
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
    [syncAfterMutation, setActiveEventId]
  );

  const createTenantProfile = useCallback(
    async ({
      brandName,
      bio,
      qrisPayload,
      socialHandle,
    }: CreateTenantProfilePayload): Promise<{ user: User; tenant: Tenant }> => {
      const { currentUser } = latest.current;
      if (!currentUser) throw new Error('Authentication required.');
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
        showDemoStore();
      } else {
        updateDataset((prev) => ({
          ...upsertUserInDataset(prev, res.user),
          tenants: upsertById(prev.tenants, res.tenant),
        }));
      }
      return res;
    },
    [updateDataset]
  );

  const joinEventAsBooth = useCallback(
    async ({
      eventId,
      ticketUid,
      boothNumber,
      tenantId,
    }: JoinEventAsBoothPayload): Promise<{ user: User; tenant: Tenant; tenantEvent: TenantEvent }> => {
      const { currentUser } = latest.current;
      if (!currentUser) throw new Error('Authentication required.');
      const normalizedCode = ticketUid.trim().toUpperCase();
      const cleanBoothNumber = boothNumber.trim().toUpperCase();

      if (!latest.current.tenants.some((t) => t.owner_user_id === currentUser.id)) {
        throw new Error('Create your Tenant profile first (Register as Tenant).');
      }
      if (!normalizedCode) throw new Error('Please enter your Booth Event Ticket Code.');
      if (!cleanBoothNumber) throw new Error('Please enter your Booth No.');

      const res = await eventsApi.linkBooth(
        eventId,
        { uid_code: normalizedCode, booth_number: cleanBoothNumber, tenant_id: tenantId },
        currentUser.id
      );
      await syncAfterMutation();
      setActiveEventId(eventId);
      return { user: res.user, tenant: res.tenant, tenantEvent: res.tenant_event };
    },
    [syncAfterMutation, setActiveEventId]
  );

  const getParticipantForEvent = useCallback(
    (eventId: string): EventParticipant | null => {
      if (!currentUser) return null;
      return (
        participants.find((p) => p.event_id === eventId && p.user_id === currentUser.id) ?? null
      );
    },
    [currentUser, participants]
  );

  const getBoothForEvent = useCallback(
    (eventId: string): EventBooth | null =>
      currentUser
        ? findUserBooth({ tenants, tenant_events: tenantEvents }, eventId, currentUser.id)
        : null,
    [currentUser, tenants, tenantEvents]
  );

  const triggerManualSync = useCallback(async (): Promise<void> => {
    await offlineQueue.syncQueue(syncTransactionHandler);
  }, [syncTransactionHandler]);

  const resetDemoState = useCallback(() => {
    apiClient.resetLocalState();
    showDemoStore();
    if (typeof window !== 'undefined') {
      window.localStorage.removeItem(ACTIVE_EVENT_ID_KEY);
    }
    persistSessionUser(null);
    setActiveEventId(null);
    void offlineQueue.clearQueue();
  }, [persistSessionUser, setActiveEventId, showDemoStore]);

  const session = useMemo<AppSession>(
    () => ({
      isLoading,
      isDemoMode,
      currentUser,
      activeViewMode,
      activeEventId,
      userTenants,
      cashierLock,
    }),
    [
      isLoading,
      isDemoMode,
      currentUser,
      activeViewMode,
      activeEventId,
      userTenants,
      cashierLock,
    ]
  );

  const data = useMemo<AppData>(
    () => ({
      activeEvent,
      dataset,
      userParticipants,
      userBooths,
      getParticipantForEvent,
      getBoothForEvent,
    }),
    [
      activeEvent,
      dataset,
      userParticipants,
      userBooths,
      getParticipantForEvent,
      getBoothForEvent,
    ]
  );

  const actions = useMemo<AppActions>(
    () => ({
      registerWithEmail,
      loginWithEmail,
      verifyEmailOtp,
      resendEmailOtp: identityApi.resendEmailOtp,
      loginWithGoogle,
      loginWithDemoAccount,
      beginKyuuconSignIn,
      completeKyuuconLoginTicket,
      finishKyuuconOnboarding,
      demoKyuuconSignIn,
      logout,
      lockCashierMode,
      unlockCashierMode,
      switchViewMode,
      updateProfile,
      changePassword,
      createEvent,
      updateEventDetails,
      updateEventMeetupLocations,
      updateEventCheckInMode,
      uploadEventBanner,
      removeEventBanner,
      createTenantProfile,
      joinEventAsBooth,
      setActiveEventId,
      joinEventWithTicketUid,
      updateDataset,
      refreshDataset,
      refreshEventScope,
      refreshEventMeetups,
      triggerManualSync,
      resetDemoState,
    }),
    [
      registerWithEmail,
      loginWithEmail,
      verifyEmailOtp,
      loginWithGoogle,
      loginWithDemoAccount,
      beginKyuuconSignIn,
      completeKyuuconLoginTicket,
      finishKyuuconOnboarding,
      demoKyuuconSignIn,
      logout,
      lockCashierMode,
      unlockCashierMode,
      switchViewMode,
      updateProfile,
      changePassword,
      createEvent,
      updateEventDetails,
      updateEventMeetupLocations,
      updateEventCheckInMode,
      uploadEventBanner,
      removeEventBanner,
      createTenantProfile,
      joinEventAsBooth,
      setActiveEventId,
      joinEventWithTicketUid,
      updateDataset,
      refreshDataset,
      refreshEventScope,
      refreshEventMeetups,
      triggerManualSync,
      resetDemoState,
    ]
  );

  const value = useMemo<AppContextValue>(
    () => ({ ...session, ...data, ...actions }),
    [session, data, actions]
  );

  return (
    <ActionsContext.Provider value={actions}>
      <SessionContext.Provider value={session}>
        <AppContext.Provider value={value}>{children}</AppContext.Provider>
      </SessionContext.Provider>
    </ActionsContext.Provider>
  );
};

function useRequired<T>(context: React.Context<T | undefined>, hook: string): T {
  const value = useContext(context);
  if (!value) throw new Error(`${hook} must be used within an AppProvider`);
  return value;
}

/** The signed-in user and view. Prefer it over useApp() where no table is read. */
export const useSession = (): AppSession => useRequired(SessionContext, 'useSession');

/** The app's actions. Never causes a render. */
export const useAppActions = (): AppActions => useRequired(ActionsContext, 'useAppActions');

/** Everything, the loaded tables included: re-renders on every change of them. */
export const useApp = (): AppContextValue => useRequired(AppContext, 'useApp');
