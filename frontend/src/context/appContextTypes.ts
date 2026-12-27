import type { CashierSecret } from '../features/cashier/cashierApi';
import type { CashierLock } from '../features/cashier/cashierLock';
import type { EventChanges } from '../features/events/eventEdit';
import type { TicketingConfigInput } from '../features/events/ticketVerification';
import type { PendingVerification } from '../features/identity/emailVerification';
import type { DemoPresetRole, UpdateProfileRequest } from '../features/identity/identityApi';
import type { DemoKyuuconAccount } from '../features/identity/kyuuconSso';
import type {
  CheckInMode,
  ClientDataset,
  Event,
  EventBooth,
  EventParticipant,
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
  /** Omitted: open. */
  check_in_mode?: CheckInMode;
  start_date?: string;
  end_date?: string;
  event_time?: string;
  venue_location?: string;
  ticketing_verification?: TicketingConfigInput | null;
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

/** Who is here and where: changes on sign-in, a profile edit or a view switch. */
export interface AppSession {
  isLoading: boolean;
  isDemoMode: boolean;
  currentUser: User | null;
  activeViewMode: ViewMode;
  activeEventId: string | null;
  userTenants: Tenant[];
  /** Phase 25: the one booth this device is locked to, or null. */
  cashierLock: CashierLock | null;
}

/** The loaded tables and what follows from them: changes with every sale. */
export interface AppData {
  activeEvent: Event | null;
  dataset: ClientDataset;
  userParticipants: EventParticipant[];
  userBooths: EventBooth[];
  getParticipantForEvent: (eventId: string) => EventParticipant | null;
  getBoothForEvent: (eventId: string) => EventBooth | null;
}

/** Signed in, or the account first needs the code sent to its email. */
export type SignInResult = { kind: 'session'; user: User } | { kind: 'verify'; pending: PendingVerification };

/** Everything the app can do. The object and its functions never change. */
export interface AppActions {
  registerWithEmail: (payload: RegisterPayload) => Promise<SignInResult>;
  loginWithEmail: (payload: LoginPayload) => Promise<SignInResult>;
  verifyEmailOtp: (pending: PendingVerification, code: string) => Promise<User>;
  resendEmailOtp: (pending: PendingVerification, newEmail?: string) => Promise<PendingVerification>;
  loginWithGoogle: () => Promise<void>;
  loginWithDemoAccount: (preset?: DemoPresetRole) => Promise<User>;
  beginKyuuconSignIn: (redirectPath: string) => Promise<void>;
  completeKyuuconLoginTicket: (loginTicket: string) => Promise<SignInResult>;
  finishKyuuconOnboarding: (onboardingToken: string, displayName: string, email?: string) => Promise<SignInResult>;
  demoKyuuconSignIn: (
    account: DemoKyuuconAccount
  ) => Promise<
    | { kind: 'session'; user: User; linked: boolean }
    | { kind: 'verify'; pending: PendingVerification }
    | { kind: 'onboarding'; onboardingToken: string }
  >;
  logout: () => Promise<void>;
  /** Hands this device to a booth helper: only that event's booth stays open. */
  lockCashierMode: (eventId: string, pin: string) => Promise<void>;
  unlockCashierMode: (secret: CashierSecret) => Promise<void>;
  switchViewMode: (mode: ViewMode) => Promise<void>;
  updateProfile: (payload: UpdateProfileRequest) => Promise<User>;
  changePassword: (currentPassword: string, newPassword: string) => Promise<void>;
  createEvent: (payload: CreateEventPayload) => Promise<Event>;
  updateEventDetails: (eventId: string, changes: EventChanges) => Promise<Event>;
  updateEventMeetupLocations: (eventId: string, locations: string[]) => Promise<Event>;
  updateEventCheckInMode: (eventId: string, mode: CheckInMode) => Promise<Event>;
  uploadEventBanner: (eventId: string, file: File) => Promise<void>;
  removeEventBanner: (eventId: string) => Promise<void>;
  createTenantProfile: (payload: CreateTenantProfilePayload) => Promise<{ user: User; tenant: Tenant }>;
  joinEventAsBooth: (
    payload: JoinEventAsBoothPayload
  ) => Promise<{ user: User; tenant: Tenant; tenantEvent: TenantEvent }>;

  setActiveEventId: (eventId: string | null) => void;
  joinEventWithTicketUid: (params: JoinEventParams) => Promise<JoinEventResult>;

  updateDataset: (updater: (prev: ClientDataset) => ClientDataset) => void;
  refreshDataset: () => Promise<void>;
  refreshEventScope: (eventId: string) => Promise<void>;
  refreshEventMeetups: (eventId: string) => Promise<void>;
  triggerManualSync: () => Promise<void>;
  resetDemoState: () => void;
}

export interface AppContextValue extends AppSession, AppData, AppActions {}
