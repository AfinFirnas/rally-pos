/**
 * Google sign-in is off unless VITE_ENABLE_GOOGLE_SSO=true, like
 * ENABLE_GOOGLE_SSO on the server: accounts confirm their email with a code.
 */
export function isGoogleSsoEnabled(flag: unknown = import.meta.env?.VITE_ENABLE_GOOGLE_SSO): boolean {
  return typeof flag === 'string' && flag.trim().toLowerCase() === 'true';
}
