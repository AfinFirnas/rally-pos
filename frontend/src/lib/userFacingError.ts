// ============================================================================
// USER-FACING ERROR MESSAGES
// ----------------------------------------------------------------------------
// Some API errors are meant for whoever operates the server, e.g. the 503 a
// route returns before a database migration has been applied ("apply
// sql/migrations/004_....sql"). Attendees should never see file names like
// that: they get a short generic notice and the raw text stays in the console.
// ============================================================================

/** A migration file name (`004_phase6_media_and_meetups.sql`), the migrations folder, or missing storage keys. */
const SERVER_SETUP_HINT =
  /\b\d{3}_[\w-]+\.sql\b|\bsql\/migrations\/|\bstorage is not configured on this server\b/i;

export const FEATURE_UNAVAILABLE_MESSAGE =
  "This feature isn't available right now. Please try again later.";

/** True when an error message carries server-setup details (migration file names). */
export function isServerSetupMessage(message: string): boolean {
  return SERVER_SETUP_HINT.test(message);
}

/** The message to show in the UI: server-setup details become a generic notice. */
export function toUserFacingMessage(message: string): string {
  return isServerSetupMessage(message) ? FEATURE_UNAVAILABLE_MESSAGE : message;
}
