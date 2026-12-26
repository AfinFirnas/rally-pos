import type { AuthResponse } from '../features/identity/identityApi';
import { apiClient } from '../services/apiClient';

/** For tests: a Demo Mode sign-up including the emailed code. */
export async function registerVerified(payload: {
  email: string;
  username: string;
  password: string;
}): Promise<AuthResponse> {
  const outcome = await apiClient.register(payload);
  if (outcome.kind !== 'verify' || !outcome.pending.demoCode) {
    throw new Error('A new account must first enter its emailed code.');
  }
  return apiClient.verifyEmailOtp(outcome.pending, outcome.pending.demoCode);
}
