import test from 'node:test';
import assert from 'node:assert/strict';
import {
  authPathFor,
  checkInRequiredMessage,
  CHECK_IN_REQUIRED_PREFIX,
  CLAIM_TTL_SECONDS,
  claimUrl,
  formatCountdown,
  isWalkUpUnclaimed,
  NOT_A_CLAIM_QR_MESSAGE,
  parseClaimTokenFromScan,
  safeRedirectPath,
  secondsUntil,
  stripCheckInPrefix,
} from './walkUp';

test('claim URL is origin + /claim/<token>, token URL-encoded', () => {
  assert.equal(claimUrl('abc_DEF-123', 'https://pos.example'), 'https://pos.example/claim/abc_DEF-123');
  assert.equal(claimUrl('a/b', 'http://localhost:5173'), 'http://localhost:5173/claim/a%2Fb');
});

test('countdown starts at 15:00 and never goes negative', () => {
  assert.equal(CLAIM_TTL_SECONDS, 900);
  assert.equal(formatCountdown(CLAIM_TTL_SECONDS), '15:00');
  assert.equal(formatCountdown(9), '0:09');
  assert.equal(formatCountdown(-4), '0:00');
  const now = Date.parse('2026-12-03T10:00:00Z');
  assert.equal(secondsUntil('2026-12-03T10:03:00Z', now), 180);
  assert.equal(secondsUntil('2026-12-03T09:59:00Z', now), 0);
  assert.equal(secondsUntil(null, now), 0);
  assert.equal(secondsUntil('not a date', now), 0);
});

test('walk-up detection is participant_id === null', () => {
  assert.equal(isWalkUpUnclaimed({ participant_id: null }), true);
  assert.equal(isWalkUpUnclaimed({ participant_id: 'p1' }), false);
});

test('safeRedirectPath only allows same-app absolute paths', () => {
  assert.equal(safeRedirectPath('/claim/abc'), '/claim/abc');
  assert.equal(safeRedirectPath(encodeURIComponent('/claim/abc')), '/claim/abc');
  assert.equal(safeRedirectPath('//evil.example/x'), null);
  assert.equal(safeRedirectPath('/\\evil.example'), null);
  assert.equal(safeRedirectPath('https://evil.example'), null);
  assert.equal(safeRedirectPath('javascript:alert(1)'), null);
  assert.equal(safeRedirectPath('/claim/a\nb'), null);
  assert.equal(safeRedirectPath('%E0%A4%A'), null);
  assert.equal(safeRedirectPath(null), null);
  assert.equal(safeRedirectPath(''), null);
});

test('authPathFor round-trips through safeRedirectPath', () => {
  const path = authPathFor('/claim/tok_123');
  assert.equal(path, '/auth?redirect=%2Fclaim%2Ftok_123');
  const redirect = new URLSearchParams(path.split('?')[1]).get('redirect');
  assert.equal(safeRedirectPath(redirect), '/claim/tok_123');
});

test('check-in-required message carries a machine prefix the UI strips', () => {
  const msg = checkInRequiredMessage('Comic Frontier 20');
  assert.ok(msg.startsWith(CHECK_IN_REQUIRED_PREFIX));
  assert.ok(stripCheckInPrefix(msg).startsWith('Check in to Comic Frontier 20 with your Event Ticket Code'));
  assert.equal(stripCheckInPrefix('plain'), 'plain');
});

// ---------------------------------------------------------------------------
// parseClaimTokenFromScan (in-app Scan Receipt QR)
// ---------------------------------------------------------------------------
const TOKEN = 'Ab3_xY-9kLmN0pQrStUvWxYz12345678'; // 32 URL-safe chars like token_urlsafe(24)
const QRIS =
  '00020101021126620016ID.RALLYPOS.DEMO01189360000000000000010209RPDEMOA010303UMI' +
  '51440014ID.CO.QRIS.WWW0215ID10250000000010303UMI5204594553033605802ID' +
  '5918KITSUNE INK STUDIO6007JAKARTA61051011062070703A0163047A2D';

test('scan parser accepts a full https claim URL from any origin', () => {
  assert.equal(parseClaimTokenFromScan(`https://rally.example.com/claim/${TOKEN}`), TOKEN);
  assert.equal(parseClaimTokenFromScan(`https://other.host/claim/${TOKEN}/`), TOKEN);
  assert.equal(parseClaimTokenFromScan(`https://rally.example.com/claim/${TOKEN}?utm=x#top`), TOKEN);
  assert.equal(parseClaimTokenFromScan(claimUrl(TOKEN, 'https://pos.example')), TOKEN);
});

test('scan parser accepts localhost URLs, relative paths and raw tokens', () => {
  assert.equal(parseClaimTokenFromScan(`http://localhost:3000/claim/${TOKEN}`), TOKEN);
  assert.equal(parseClaimTokenFromScan(`http://127.0.0.1:5173/claim/${TOKEN}`), TOKEN);
  assert.equal(parseClaimTokenFromScan(`/claim/${TOKEN}`), TOKEN);
  assert.equal(parseClaimTokenFromScan(`  claim/${TOKEN}
`), TOKEN);
  assert.equal(parseClaimTokenFromScan(TOKEN), TOKEN);
  assert.equal(parseClaimTokenFromScan(`  ${TOKEN}  `), TOKEN);
});

test('scan parser rejects visitor passes, QRIS payment codes and other junk', () => {
  for (const raw of [
    'EV-7KQ2MX',
    'ev-abc123',
    QRIS,
    'TKT-DEMO-BYR',
    'TKT-CF20-SLR-01-EXTRA-LONG-CODE',
    '',
    '   ',
    null,
    undefined,
    'https://rally.example.com/events',
    `https://rally.example.com/claim/${TOKEN}/extra`,
    `https://rally.example.com/claim/short`,
    `javascript:alert(1)//claim/${TOKEN}`,
    `ftp://rally.example.com/claim/${TOKEN}`,
    `/event/abc/claim/${TOKEN}`,
    'has spaces in it but is long enough',
    'a'.repeat(129),
  ]) {
    assert.equal(parseClaimTokenFromScan(raw), null, String(raw));
  }
  assert.match(NOT_A_CLAIM_QR_MESSAGE, /Claim Receipt QR/);
});
