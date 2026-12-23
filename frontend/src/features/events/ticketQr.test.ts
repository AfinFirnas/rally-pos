import test from 'node:test';
import assert from 'node:assert/strict';
import { extractTicketCodeFromQr } from './ticketQr';

test('passes local and external codes through unchanged apart from trimming', () => {
  assert.equal(extractTicketCodeFromQr('TKT-DEMO-BYR'), 'TKT-DEMO-BYR');
  assert.equal(extractTicketCodeFromQr('\uFEFF  KYC26-VALID-0001\r\n'), 'KYC26-VALID-0001');
  assert.equal(extractTicketCodeFromQr('kyc:Ab_9.z/Q'), 'kyc:Ab_9.z/Q');
});

test('reads the ticket parameter from a ticket link', () => {
  assert.equal(extractTicketCodeFromQr('https://t.example/c?ticket_code=KYC26-VALID-0001'), 'KYC26-VALID-0001');
  assert.equal(extractTicketCodeFromQr('https://t.example/c?ticket=TKT-DEMO-BYR&x=1'), 'TKT-DEMO-BYR');
});

test('rejects payloads that are not ticket codes', () => {
  for (const raw of ['', '   ', null, undefined, 'https://example.com/claim/abc', 'two words', 'A'.repeat(129)]) {
    assert.equal(extractTicketCodeFromQr(raw), null, String(raw));
  }
});
