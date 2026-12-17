import test from 'node:test';
import assert from 'node:assert/strict';
import {
  appendCrc,
  buildDynamicQris,
  crc16CcittFalse,
  encodeTlv,
  isValidQrisPayload,
  normalizeQrisInput,
  parseQris,
  parseTlv,
  summarizeQris,
} from './qris';
import { DEMO_STATIC_QRIS_PAYLOAD } from '../../db/seed';

const DEMO = DEMO_STATIC_QRIS_PAYLOAD;

function tags(payload: string): string[] {
  return (parseTlv(payload) ?? []).map((f) => f.tag);
}

test('CRC-16/CCITT-FALSE matches the standard check value and is uppercase 4-hex', () => {
  assert.equal(crc16CcittFalse('123456789'), '29B1');
  assert.equal(crc16CcittFalse(''), 'FFFF');
  assert.match(crc16CcittFalse('000201'), /^[0-9A-F]{4}$/);
});

test('demo static payload is a valid static QRIS with Tag 59 merchant name', () => {
  const parsed = parseQris(DEMO);
  assert.equal(parsed.ok, true);
  if (!parsed.ok) return;
  assert.equal(parsed.merchantName, 'KITSUNE INK STUDIO');
  assert.equal(parsed.merchantCity, 'JAKARTA');
  assert.equal(parsed.isDynamic, false);
  assert.equal(parsed.amountIdr, null);
  assert.ok(DEMO.endsWith('6304' + crc16CcittFalse(DEMO.slice(0, -4))));
  assert.deepEqual(summarizeQris(DEMO), {
    merchantName: 'KITSUNE INK STUDIO',
    merchantCity: 'JAKARTA',
    isDynamic: false,
  });
});

test('buildDynamicQris: Tag 01 11 -> 12, integer Tag 54 inserted in order, fresh CRC', () => {
  const dynamic = buildDynamicQris(DEMO, 275_000);
  const parsed = parseQris(dynamic);
  assert.equal(parsed.ok, true);
  if (!parsed.ok) return;
  assert.equal(parsed.isDynamic, true);
  assert.equal(parsed.amountIdr, 275_000);
  assert.equal(parsed.fields.find((f) => f.tag === '01')?.value, '12');
  assert.ok(dynamic.includes('5406275000'));
  assert.match(parsed.fields.find((f) => f.tag === '54')?.value ?? '', /^\d+$/, 'integer amount');

  const order = tags(dynamic);
  assert.equal(order.indexOf('54'), order.indexOf('53') + 1, 'Tag 54 follows Tag 53');
  assert.ok(order.indexOf('54') < order.indexOf('58'));
  assert.equal(order[order.length - 1], '63');
  assert.equal(order.filter((t) => t === '63').length, 1);
  assert.equal(dynamic.slice(-8, -4), '6304');
  assert.equal(dynamic.slice(-4), crc16CcittFalse(dynamic.slice(0, -4)));
  // Everything except 01 / 54 / 63 is untouched.
  const keep = (p: string) =>
    (parseTlv(p) ?? []).filter((f) => !['01', '54', '63'].includes(f.tag));
  assert.deepEqual(keep(dynamic), keep(DEMO));
});

test('buildDynamicQris replaces an existing Tag 54 instead of duplicating it', () => {
  const first = buildDynamicQris(DEMO, 10_000);
  const second = buildDynamicQris(first, 275_000);
  const amounts = (parseTlv(second) ?? []).filter((f) => f.tag === '54');
  assert.deepEqual(amounts, [{ tag: '54', value: '275000' }]);
  assert.equal(isValidQrisPayload(second), true);
});

test('buildDynamicQris rejects bad amounts', () => {
  assert.throws(() => buildDynamicQris(DEMO, 0));
  assert.throws(() => buildDynamicQris(DEMO, -5));
  assert.throws(() => buildDynamicQris(DEMO, 1500.5));
  assert.throws(() => buildDynamicQris(DEMO, Number.NaN));
});

test('parseQris rejects a damaged checksum', () => {
  const lastHex = DEMO.slice(-1);
  const tampered = DEMO.slice(0, -1) + (lastHex === '0' ? '1' : '0');
  const parsed = parseQris(tampered);
  assert.equal(parsed.ok, false);
  if (!parsed.ok) assert.match(parsed.error, /CRC-16/);
  assert.throws(() => buildDynamicQris(tampered, 275_000), /CRC-16/);

  // An edited body with the old CRC is also rejected.
  const edited = DEMO.replace('KITSUNE', 'KITSUNF');
  assert.equal(parseQris(edited).ok, false);
});

test('parseQris rejects malformed, empty and non-QRIS input', () => {
  assert.equal(parseQris('').ok, false);
  assert.equal(parseQris('   ').ok, false);
  assert.equal(parseQris('https://example.com/pay').ok, false);
  assert.equal(parseQris('0002').ok, false); // truncated TLV
  // Valid TLV + CRC but wrong payload-format indicator.
  const wrongStart = appendCrc(encodeTlv([{ tag: '00', value: '02' }, { tag: '59', value: 'X SHOP' }]));
  const res = parseQris(wrongStart);
  assert.equal(res.ok, false);
  if (!res.ok) assert.match(res.error, /000201/);
  // No Tag 63 at all.
  assert.equal(parseQris(encodeTlv([{ tag: '00', value: '01' }, { tag: '59', value: 'X' }])).ok, false);
});

test('parseQris requires a Tag 59 merchant name', () => {
  const noName = appendCrc(
    encodeTlv([
      { tag: '00', value: '01' },
      { tag: '01', value: '11' },
      { tag: '58', value: 'ID' },
    ])
  );
  const res = parseQris(noName);
  assert.equal(res.ok, false);
  if (!res.ok) assert.match(res.error, /Tag 59/);
});

test('normalizeQrisInput strips pasted line breaks and whitespace around the string', () => {
  const wrapped = `  ${DEMO.slice(0, 40)}\r\n${DEMO.slice(40)}\n `;
  assert.equal(normalizeQrisInput(wrapped), DEMO);
  assert.equal(isValidQrisPayload(wrapped), true);
});
