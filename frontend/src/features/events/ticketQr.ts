const MAX_TICKET_PAYLOAD_LENGTH = 128;
const URL_CODE_PARAMS = ['ticket_code', 'ticket'];

/**
 * Turns decoded QR text into a ticket code for the check-in input, or null when
 * it is clearly not one. The code itself is only trimmed, never rewritten, so
 * RallyPOS (`TKT-DEMO-BYR`) and external provider codes pass through intact.
 * A link carrying `?ticket_code=` / `?ticket=` yields that value.
 */
export function extractTicketCodeFromQr(raw: string | null | undefined): string | null {
  // trim() also strips a BOM and non-breaking spaces.
  let code = (raw ?? '').trim();

  if (/^https?:\/\//i.test(code)) {
    try {
      const params = new URL(code).searchParams;
      code = URL_CODE_PARAMS.map((name) => params.get(name)?.trim()).find(Boolean) ?? '';
    } catch {
      return null;
    }
  }

  if (!code || code.length > MAX_TICKET_PAYLOAD_LENGTH || /\s/.test(code)) return null;
  return code;
}
