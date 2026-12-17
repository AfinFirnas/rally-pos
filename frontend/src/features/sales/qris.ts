// ============================================================================
// QRIS (Indonesian EMVCo Merchant-Presented Mode) payloads
//
// A QRIS string is a flat list of TLV fields: 2-digit tag, 2-digit length,
// value. Tag 63 (always last, length 04) is a CRC-16/CCITT-FALSE checksum over
// everything before it, including the literal "6304".
//
// buildDynamicQris() turns a merchant's STATIC code (Tag 01 = "11", buyer types
// the amount) into a DYNAMIC one (Tag 01 = "12") with the cart total in Tag 54,
// so the buyer only scans and enters their PIN. Mirrors backend/app/qris.py.
// ============================================================================

export const QRIS_MAX_LENGTH = 512;
/** Tag 54 is at most 13 characters; QRIS amounts are whole Rupiah. */
export const QRIS_MAX_AMOUNT_IDR = 9_999_999_999_999;

export interface QrisField {
  tag: string;
  value: string;
}

export type QrisParseResult =
  | {
      ok: true;
      fields: QrisField[];
      merchantName: string;
      merchantCity: string | null;
      /** Tag 01 = "12" (amount set by the merchant). */
      isDynamic: boolean;
      /** Tag 54 as whole Rupiah, when present and numeric. */
      amountIdr: number | null;
    }
  | { ok: false; error: string };

const encoder = new TextEncoder();

/** CRC-16/CCITT-FALSE (poly 0x1021, init 0xFFFF, no reflection, xorout 0), as 4 uppercase hex. */
export function crc16CcittFalse(input: string): string {
  let crc = 0xffff;
  for (const byte of encoder.encode(input)) {
    crc ^= byte << 8;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = crc & 0x8000 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
    }
  }
  return crc.toString(16).toUpperCase().padStart(4, '0');
}

/** Split a payload into top-level TLV fields; null when the TLV framing is broken. */
export function parseTlv(payload: string): QrisField[] | null {
  const fields: QrisField[] = [];
  let i = 0;
  while (i < payload.length) {
    const tag = payload.slice(i, i + 2);
    const lenText = payload.slice(i + 2, i + 4);
    if (!/^\d{2}$/.test(tag) || !/^\d{2}$/.test(lenText)) return null;
    const len = Number(lenText);
    const value = payload.slice(i + 4, i + 4 + len);
    if (value.length !== len) return null;
    fields.push({ tag, value });
    i += 4 + len;
  }
  return fields;
}

export function encodeTlv(fields: readonly QrisField[]): string {
  return fields
    .map(({ tag, value }) => {
      if (value.length > 99) throw new Error(`QRIS tag ${tag} is longer than 99 characters.`);
      return `${tag}${String(value.length).padStart(2, '0')}${value}`;
    })
    .join('');
}

/** Payload + "6304" + CRC over both. */
export function appendCrc(payloadWithoutCrc: string): string {
  const head = `${payloadWithoutCrc}6304`;
  return `${head}${crc16CcittFalse(head)}`;
}

/** Trim and drop line breaks a paste or scanner may add around the code. */
export function normalizeQrisInput(raw: string): string {
  return raw.replace(/[\r\n\t]/g, '').trim();
}

/** Validate framing, required tags and the Tag 63 checksum. */
export function parseQris(raw: string): QrisParseResult {
  const payload = normalizeQrisInput(raw);
  if (!payload) return { ok: false, error: 'QRIS payload is empty.' };
  if (payload.length > QRIS_MAX_LENGTH) {
    return { ok: false, error: `QRIS payload is longer than ${QRIS_MAX_LENGTH} characters.` };
  }
  if (!/^[\x20-\x7e]+$/.test(payload)) {
    return { ok: false, error: 'QRIS payload contains unsupported characters.' };
  }
  const fields = parseTlv(payload);
  if (!fields || fields.length === 0) {
    return { ok: false, error: 'Not a QRIS code: the EMVCo TLV structure is malformed.' };
  }
  if (fields[0].tag !== '00' || fields[0].value !== '01') {
    return { ok: false, error: 'Not a QRIS code: it must start with payload format 000201.' };
  }
  const last = fields[fields.length - 1];
  if (last.tag !== '63' || last.value.length !== 4 || !/^[0-9A-Fa-f]{4}$/.test(last.value)) {
    return { ok: false, error: 'QRIS checksum (Tag 63) is missing or malformed.' };
  }
  if (fields.filter((f) => f.tag === '63').length !== 1) {
    return { ok: false, error: 'QRIS checksum (Tag 63) must appear exactly once.' };
  }
  const expected = crc16CcittFalse(payload.slice(0, -4));
  if (expected !== last.value.toUpperCase()) {
    return { ok: false, error: 'QRIS checksum (CRC-16) does not match: the code is damaged or edited.' };
  }
  const merchantName = fields.find((f) => f.tag === '59')?.value.trim() ?? '';
  if (!merchantName) {
    return { ok: false, error: 'QRIS code has no merchant name (Tag 59).' };
  }
  const poi = fields.find((f) => f.tag === '01')?.value;
  const amountText = fields.find((f) => f.tag === '54')?.value;
  const amountIdr = amountText && /^\d+$/.test(amountText) ? Number(amountText) : null;
  return {
    ok: true,
    fields,
    merchantName,
    merchantCity: fields.find((f) => f.tag === '60')?.value.trim() || null,
    isDynamic: poi === '12',
    amountIdr,
  };
}

export function isValidQrisPayload(raw: string): boolean {
  return parseQris(raw).ok;
}

/**
 * Static -> dynamic QRIS with the exact cart total pre-filled.
 *
 * Tag 01 becomes "12", any Tag 54 / Tag 63 is dropped, Tag 54 is inserted at
 * its ascending-tag position with the integer amount (no decimals), and a
 * fresh "6304" + CRC is appended. Throws on a malformed / bad-CRC payload or a
 * non-positive / non-integer amount.
 */
export function buildDynamicQris(staticPayload: string, amountIdr: number): string {
  const parsed = parseQris(staticPayload);
  if (!parsed.ok) throw new Error(parsed.error);
  if (!Number.isSafeInteger(amountIdr) || amountIdr <= 0 || amountIdr > QRIS_MAX_AMOUNT_IDR) {
    throw new Error('QRIS amount must be a whole Rupiah amount greater than zero.');
  }

  const fields = parsed.fields.filter((f) => f.tag !== '54' && f.tag !== '63');
  const poiIndex = fields.findIndex((f) => f.tag === '01');
  if (poiIndex >= 0) {
    fields[poiIndex] = { tag: '01', value: '12' };
  } else {
    fields.splice(1, 0, { tag: '01', value: '12' });
  }

  const amountField: QrisField = { tag: '54', value: String(amountIdr) };
  const insertAt = fields.findIndex((f) => Number(f.tag) > 54);
  if (insertAt === -1) fields.push(amountField);
  else fields.splice(insertAt, 0, amountField);

  return appendCrc(encodeTlv(fields));
}

export interface QrisSummary {
  merchantName: string;
  merchantCity: string | null;
  isDynamic: boolean;
}

/** UI helper: merchant label for a stored payload, or null when it is not valid. */
export function summarizeQris(payload: string | null | undefined): QrisSummary | null {
  if (!payload) return null;
  const parsed = parseQris(payload);
  if (!parsed.ok) return null;
  return {
    merchantName: parsed.merchantName,
    merchantCity: parsed.merchantCity,
    isDynamic: parsed.isDynamic,
  };
}
