import type { EventScoringInput } from '../features/events/scoringDraft';
import type { TicketingConfigInput } from '../features/events/ticketVerification';
import type { DemoPresetRole, UpdateProfileRequest } from '../features/identity/identityApi';
import type { DemoKyuuconAccount } from '../features/identity/kyuuconSso';
import type {
  CheckInMode,
  ClientDataset,
  Event,
  EventBooth,
  EventParticipant,
  OfflineQueueStatusSnapshot,
  Stamp,
  Tenant,
  TenantEvent,
  User,
  UserTypeCode,
  ViewMode,
} from '../types/types';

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
  /** Omitted: ticket_required when ticket verification is on, else open. */
  check_in_mode?: CheckInMode;
  start_date?: string;
  end_date?: string;
  event_time?: string;
  venue_location?: string;
  ticketing_verification?: TicketingConfigInput | null;
  /** Leaderboard scoring; omitted = the defaults. */
  scoring?: EventScoringInput;
}

export interface CreateTenantProfilePayload {
  brandName: string;
  bio?: string;
  qrisPayload?: string;
  socialHandle?: string;
}

export interface JoinEventAsBoothPayload {
  eventId: string;
  ticketUid: string;
  boothNumber: string;
  tenantId?: string;
}

export interface JoinEventResult {
  event: Event;
  roleType: UserTypeCode;
  participant: EventParticipant;
  tenant: Tenant | null;
  tenantEvent: TenantEvent | null;
  isNewBrand: boolean;
  checkInStamp: Stamp;
  isNewJoin: boolean;
}

export interface JoinEventParams {
  eventId: string;
  uidCode: string;
  boothNumber?: string;
  brandName?: string;
  brandDescription?: string;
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

  userParticipants: EventParticipant[];
  userTenants: Tenant[];
  userBooths: EventBooth[];

  registerWithEmail: (payload: RegisterPayload) => Promise<User>;
  loginWithEmail: (payload: LoginPayload) => Promise<User>;
  loginWithGoogle: () => Promise<void>;
  loginWithDemoAccount: (preset?: DemoPresetRole) => Promise<User>;
  beginKyuuconSignIn: (redirectPath: string) => Promise<void>;
  completeKyuuconLoginTicket: (loginTicket: string) => Promise<User>;
  finishKyuuconOnboarding: (onboardingToken: string, displayName: string) => Promise<User>;
  demoKyuuconSignIn: (
    account: DemoKyuuconAccount
  ) => Promise<
    { kind: 'session'; user: User; linked: boolean } | { kind: 'onboarding'; onboardingToken: string }
  >;
  logout: () => Promise<void>;
  switchViewMode: (mode: ViewMode) => Promise<void>;
  updateProfile: (payload: UpdateProfileRequest) => Promise<User>;
  changePassword: (currentPassword: string, newPassword: string) => Promise<void>;
  createEvent: (payload: CreateEventPayload) => Promise<Event>;
  updateEventMeetupLocations: (eventId: string, locations: string[]) => Promise<Event>;
  updateEventCheckInMode: (eventId: string, mode: CheckInMode) => Promise<Event>;
  updateEventScoring: (eventId: string, scoring: EventScoringInput) => Promise<Event>;
  createTenantProfile: (payload: CreateTenantProfilePayload) => Promise<{ user: User; tenant: Tenant }>;
  joinEventAsBooth: (
    payload: JoinEventAsBoothPayload
  ) => Promise<{ user: User; tenant: Tenant; tenantEvent: TenantEvent }>;

  setActiveEventId: (eventId: string | null) => void;
  joinEventWithTicketUid: (params: JoinEventParams) => Promise<JoinEventResult>;
  getParticipantForEvent: (eventId: string) => EventParticipant | null;
  getBoothForEvent: (eventId: string) => EventBooth | null;

  updateDataset: (updater: (prev: ClientDataset) => ClientDataset) => void;
  refreshDataset: () => Promise<void>;
  refreshEventScope: (eventId: string) => Promise<void>;
  refreshEventMeetups: (eventId: string) => Promise<void>;
  triggerManualSync: () => Promise<void>;
  resetDemoState: () => void;
}

export const INITIAL_OFFLINE_STATUS: OfflineQueueStatusSnapshot = {
  isOnline: typeof navigator !== 'undefined' ? navigator.onLine : true,
  pendingCount: 0,
  syncingCount: 0,
  failedCount: 0,
  totalQueuedCount: 0,
  isSyncing: false,
  lastSyncedAt: null,
  badgeState: 'synced',
};