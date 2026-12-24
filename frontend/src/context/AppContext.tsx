import React, { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import { eventsApi } from '../features/events/eventsApi';
import { organizerApi } from '../features/events/organizerApi';
import type { EventScoringInput } from '../features/events/scoringDraft';
import { NEW_PASSWORD_MIN_LENGTH, normalizeDisplayName } from '../features/identity/accountSettings';
import {
  identityApi,
  type DemoPresetRole,
  type UpdateProfileRequest,
} from '../features/identity/identityApi';
import type { DemoKyuuconAccount } from '../features/identity/kyuuconSso';
import { isMerchant } from '../features/identity/roles';
import { mergeStockItems } from '../features/sales/itemStock';
import { offlineQueue, type SyncOutcome } from '../features/sales/offlineQueue';
import { posApi } from '../features/sales/posApi';
import { tenantApi } from '../features/sales/tenantApi';
import { buildEventBooths, findUserBooth, upsertById } from '../lib/booths';
import { mergeEventMeetups, mergeEventScope } from '../lib/eventScope';
import {
  API_BASE_URL,
  DEMO_STORE_KEY,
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
  OfflineQueueStatusSnapshot,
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
import {
  INITIAL_OFFLINE_STATUS,
  type AppContextValue,
  type CreateEventPayload,
  type CreateTenantProfilePayload,
  type JoinEventAsBoothPayload,
  type JoinEventParams,
  type JoinEventResult,
  type LoginPayload,
  type RegisterPayload,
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

const AppContext = createContext<AppContextValue | undefined>(undefined);

export const AppProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [dataset, setDataset] = useState<ClientDataset>(() => loadClientDataset());
  const [currentUserId, setCurrentUserId] = useState<string | null>(() =>
    typeof window !== 'undefined' ? window.localStorage.getItem(DEMO_SESSION_USER_KEY) : null
  );
  const [activeEventId, setActiveEventIdState] = useState<string | null>(() =>
    typeof window !== 'undefined' ? window.localStorage.getItem(ACTIVE_EVENT_ID_KEY) : null
  );
  const [isLoading, setIsLoading] = useState<boolean>(isRemoteApiConfigured);
  const [isFallbackMode, setIsFallbackMode] = useState<boolean>(!isRemoteApiConfigured);
  const [offlineStatus, setOfflineStatus] =
    useState<OfflineQueueStatusSnapshot>(INITIAL_OFFLINE_STATUS);

  const isDemoMode = !isRemoteApiConfigured || isFallbackMode;

  const updateDataset = useCallback(
    (updater: (prev: ClientDataset) => ClientDataset) => {
      setDataset((prev) => {
        const next = updater(prev);
        if (isDemoMode) saveClientDataset(next);
        return next;
      });
    },
    [isDemoMode]
  );

  // Sync Demo Mode across tabs when another tab mutates localStorage.
  useEffect(() => {
    if (!isDemoMode || typeof window === 'undefined') return undefined;
    const onStorage = (e: StorageEvent) => {
      if (e.key === DEMO_STORE_KEY) setDataset(loadClientDataset());
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, [isDemoMode]);

  const refreshDataset = useCallback(async () => {
    const res = await eventsApi.getEvents();
    setIsFallbackMode(apiClient.isFallbackActive());
    setDataset((prev) => mergeBootstrapDataset(prev, res));
  }, []);

  const refreshEventScope = useCallback(async (eventId: string) => {
    const res = await eventsApi.getEventScope(eventId);
    if (apiClient.isFallbackActive()) {
      // Demo Mode's server is the local store. A dropped connection keeps the live data.
      if (isDemoMode) setDataset(loadClientDataset());
      return;
    }
    setDataset((prev) => mergeEventScope(prev, eventId, res));
  }, [isDemoMode]);

  const refreshEventMeetups = useCallback(async (eventId: string) => {
    const res = await apiClient.getEventMeetups(eventId);
    if (apiClient.isFallbackActive()) return;
    setDataset((prev) => mergeEventMeetups(prev, eventId, res.messages));
  }, []);

  useEffect(() => {
    let mounted = true;
    const initApp = async () => {
      try {
        const sessionRes = await identityApi.getSession();
        if (mounted && sessionRes.user) {
          const user = sessionRes.user;
          setCurrentUserId(user.id);
          setDataset((prev) => upsertUserInDataset(prev, user));
        }
        await refreshDataset();
        if (mounted) setIsFallbackMode(apiClient.isFallbackActive());
      } catch {
        if (mounted) setIsFallbackMode(apiClient.isFallbackActive());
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

  const userBooths = useMemo(
    () =>
      currentUser ? buildEventBooths(dataset).filter((b) => b.owner_user_id === currentUser.id) : [],
    [dataset, currentUser]
  );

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

  const registerWithEmail = useCallback(
    async ({ email, username, password }: RegisterPayload): Promise<User> => {
      const normalizedEmail = email.trim().toLowerCase();
      if (!normalizedEmail || !normalizedEmail.includes('@')) {
        throw new Error('Please enter a valid email address.');
      }
      const cleanUsername = normalizeDisplayName(username);
      if (password.length < NEW_PASSWORD_MIN_LENGTH) {
        throw new Error(`Password must be at least ${NEW_PASSWORD_MIN_LENGTH} characters.`);
      }
      const { user } = await identityApi.register({
        email: normalizedEmail,
        username: cleanUsername,
        password,
      });
      return adoptSignedInUser(user);
    },
    [adoptSignedInUser]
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
      const { user } = await identityApi.login({ email: normalizedEmail, password });
      return adoptSignedInUser(user);
    },
    [adoptSignedInUser]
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
      return adoptSignedInUser(user);
    },
    [adoptSignedInUser]
  );

  const beginKyuuconSignIn = useCallback(async (redirectPath: string): Promise<void> => {
    window.location.assign(await identityApi.startKyuuconSignIn(redirectPath));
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
    if (!isRemoteApiConfigured || apiClient.isFallbackActive()) return;
    // Nothing the signed-out account could see stays in memory.
    setDataset(emptyDataset());
    await refreshDataset().catch(() => undefined);
  }, [persistSessionUser, refreshDataset, setActiveEventId]);

  const switchViewMode = useCallback(
    async (mode: ViewMode): Promise<void> => {
      if (!currentUser) return;
      if (mode === 'merchant' && !isMerchant(currentUser)) {
        throw new Error('Complete "Register as Tenant" onboarding first.');
      }
      const { user: updatedUser } = await identityApi.switchViewMode(mode, currentUser.id);
      setIsFallbackMode(apiClient.isFallbackActive());
      updateDataset((prev) => upsertUserInDataset(prev, updatedUser));
    },
    [currentUser, updateDataset]
  );

  const updateProfile = useCallback(
    async (payload: UpdateProfileRequest): Promise<User> => {
      if (!currentUser) throw new Error('Please sign in first.');
      const { user: updatedUser } = await identityApi.updateProfile(payload, currentUser.id);
      setIsFallbackMode(apiClient.isFallbackActive());
      updateDataset((prev) => upsertUserInDataset(prev, updatedUser));
      return updatedUser;
    },
    [currentUser, updateDataset]
  );

  const changePassword = useCallback(
    async (currentPassword: string, newPassword: string): Promise<void> => {
      if (!currentUser) throw new Error('Please sign in first.');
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
      const { scoring, ...fields } = payload;
      const { event } = await organizerApi.createEvent({ ...fields, ...scoring }, currentUser?.id);
      setIsFallbackMode(apiClient.isFallbackActive());
      updateDataset((prev) => ({ ...prev, events: [event, ...prev.events] }));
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

  const updateEventScoring = useCallback(
    async (eventId: string, scoring: EventScoringInput): Promise<Event> => {
      const { event } = await organizerApi.updateEventScoring(eventId, scoring);
      // Every visitor's points change with the rules: reload them from the server.
      if (apiClient.isFallbackActive()) {
        setIsFallbackMode(true);
        updateDataset((prev) => ({
          ...prev,
          events: prev.events.map((item) => (item.id === eventId ? event : item)),
        }));
      } else {
        setIsFallbackMode(false);
        await refreshDataset();
      }
      return event;
    },
    [updateDataset, refreshDataset]
  );

  const syncAfterMutation = useCallback(async () => {
    setIsFallbackMode(apiClient.isFallbackActive());
    if (apiClient.isFallbackActive()) setDataset(loadClientDataset());
    else await refreshDataset();
  }, [refreshDataset]);

  const joinEventWithTicketUid = useCallback(
    async ({
      eventId,
      uidCode,
      boothNumber,
      brandName,
      brandDescription,
      tenantId,
    }: JoinEventParams): Promise<JoinEventResult> => {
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
    [currentUser, syncAfterMutation, setActiveEventId]
  );

  const createTenantProfile = useCallback(
    async ({
      brandName,
      bio,
      qrisPayload,
      socialHandle,
    }: CreateTenantProfilePayload): Promise<{ user: User; tenant: Tenant }> => {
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
        setDataset(loadClientDataset());
      } else {
        updateDataset((prev) => ({
          ...upsertUserInDataset(prev, res.user),
          tenants: upsertById(prev.tenants, res.tenant),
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
      if (!currentUser) throw new Error('Authentication required.');
      const normalizedCode = ticketUid.trim().toUpperCase();
      const cleanBoothNumber = boothNumber.trim().toUpperCase();

      if (!dataset.tenants.some((t) => t.owner_user_id === currentUser.id)) {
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
    [currentUser, dataset.tenants, syncAfterMutation, setActiveEventId]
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
    (eventId: string): EventBooth | null =>
      currentUser ? findUserBooth(dataset, eventId, currentUser.id) : null,
    [currentUser, dataset]
  );

  const triggerManualSync = useCallback(async (): Promise<void> => {
    await offlineQueue.syncQueue(syncTransactionHandler);
  }, [syncTransactionHandler]);

  const resetDemoState = useCallback(() => {
    apiClient.resetLocalState();
    setDataset(loadClientDataset());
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
      updateEventCheckInMode,
      updateEventScoring,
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
      updateEventCheckInMode,
      updateEventScoring,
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