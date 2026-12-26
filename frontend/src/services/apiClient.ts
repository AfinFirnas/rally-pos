import { clearDemoCashierLock } from '../features/cashier/demoCashier';
import { clearDemoFiles } from '../features/digital/demoPhotoFiles';
import { digitalApi } from '../features/digital/digitalApi';
import { eventsApi } from '../features/events/eventsApi';
import { organizerApi } from '../features/events/organizerApi';
import { resetDemoTicketingStore } from '../features/events/ticketVerification';
import { ticketingApi } from '../features/events/ticketingApi';
import { fanmeetApi } from '../features/fanmeet/fanmeetApi';
import { resetDemoEmailOtp } from '../features/identity/demoEmailOtp';
import { identityApi } from '../features/identity/identityApi';
import { claimsApi } from '../features/sales/claimsApi';
import { ledgerApi } from '../features/sales/ledgerApi';
import { posApi } from '../features/sales/posApi';
import { supportersApi } from '../features/sales/supportersApi';
import { tenantApi } from '../features/sales/tenantApi';
import { clearSession } from './api/authStorage';
import { isFallbackActive, isRemoteApiConfigured } from './api/http';
import { cloneSeedDataset, saveLocalDataset } from './api/localStore';
import { socialApi } from './api/socialApi';

// ============================================================================
// PUBLIC RE-EXPORTS (PRESERVES ALL EXISTING IMPORT PATHS)
// ============================================================================

export {
  API_BASE_URL,
  ApiHttpError,
  isOutOfStockError,
  isRemoteApiConfigured,
} from './api/http';
export {
  getAuthToken,
  getLocalSessionUserId,
  setAuthToken,
  setLocalSessionUserId,
} from './api/authStorage';
export {
  DEMO_STORE_KEY,
  loadClientDataset,
  loadLocalDataset,
  saveClientDataset,
  saveLocalDataset,
  toClientDataset,
} from './api/localStore';
export {
  purgeFinishedMeetups,
  type CreateMeetupRequest,
  type LeaderboardResponse,
  type MeetupDeletedResponse,
  type MeetupsListResponse,
} from './api/socialApi';
export {
  DEMO_PASSWORD_CHANGE_MESSAGE,
  type AuthResponse,
  type ChangePasswordRequest,
  type DemoKyuuconSignInResult,
  type DemoPresetRole,
  type SignInOutcome,
  type UpdateProfileRequest,
} from '../features/identity/identityApi';
export {
  alreadyHasBoothMessage,
  visitorQrNotRegisteredMessage,
  type CheckInRequest,
  type CheckInResponse,
  type EventsBootstrapResponse,
  type LinkBoothRequest,
  type LinkBoothResponse,
  type ParticipantLookupResponse,
} from '../features/events/eventContracts';

// ============================================================================
// UNIFIED API CLIENT FACADE (WITH AUTOMATIC LOCAL DEMO FALLBACK)
// ============================================================================

export const apiClient = {
  ...identityApi,
  ...eventsApi,
  ...organizerApi,
  ...ticketingApi,
  ...tenantApi,
  ...posApi,
  ...claimsApi,
  ...ledgerApi,
  ...supportersApi,
  ...fanmeetApi,
  ...digitalApi,
  ...socialApi,

  isRemoteConfigured(): boolean {
    return isRemoteApiConfigured;
  },

  isFallbackActive(): boolean {
    return isFallbackActive();
  },

  resetLocalState(): void {
    saveLocalDataset(cloneSeedDataset());
    resetDemoTicketingStore();
    resetDemoEmailOtp();
    clearDemoCashierLock();
    void clearDemoFiles();
    clearSession();
  },
};