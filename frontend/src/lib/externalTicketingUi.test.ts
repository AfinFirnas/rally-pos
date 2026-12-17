import test from 'node:test';
import assert from 'node:assert/strict';
import {
  defaultTicketRole,
  eventTicketCta,
  eventTicketSummary,
  externalTicketingProviderName,
  ticketCodesExternalBanner,
} from './externalTicketingUi';

test('externalTicketingProviderName names enabled providers only', () => {
  assert.equal(
    externalTicketingProviderName({ ticketing_provider_type: 'kyuucon_2026', ticketing_enabled: true }),
    'KYUUCON 2026 API'
  );
  assert.equal(externalTicketingProviderName({ ticketing_provider_type: 'custom_rest' }), 'Custom REST API');
  assert.equal(
    externalTicketingProviderName({ ticketing_provider_type: 'mock', ticketing_enabled: true }),
    'Mock Ticketing'
  );
  assert.equal(
    externalTicketingProviderName({ ticketing_provider_type: 'kyuucon_2026', ticketing_enabled: false }),
    null
  );
  assert.equal(externalTicketingProviderName({ ticketing_provider_type: null }), null);
  assert.equal(externalTicketingProviderName(null), null);
});

test('eventTicketSummary: local count vs external provider + booth codes', () => {
  assert.equal(eventTicketSummary(null, 0, 0), '0 tickets');
  assert.equal(eventTicketSummary(null, 1, 0), '1 ticket');
  assert.equal(eventTicketSummary('KYUUCON 2026 API', 0, 0), 'External tickets (KYUUCON 2026 API)');
  assert.equal(
    eventTicketSummary('KYUUCON 2026 API', 4, 3),
    'External tickets (KYUUCON 2026 API) · 3 booth codes'
  );
  assert.equal(eventTicketSummary('Mock Ticketing', 1, 1), 'External tickets (Mock Ticketing) · 1 booth code');
});

const base = { archived: false, providerName: null, ticketCount: 0, boothCodeCount: 0, justCreated: false };

test('eventTicketCta keeps the original prompt for local-only events', () => {
  const cta = eventTicketCta(base);
  assert.equal(cta.kind, 'local');
  assert.ok(cta.kind === 'local' && cta.message.includes('No Event Ticket Codes yet'));
  assert.equal(eventTicketCta({ ...base, ticketCount: 3 }).kind, 'none');
  assert.equal(eventTicketCta({ ...base, ticketCount: 3, justCreated: true }).kind, 'local');
});

test('eventTicketCta prompts external events for booth codes only', () => {
  assert.deepEqual(eventTicketCta({ ...base, providerName: 'KYUUCON 2026 API' }), {
    kind: 'external',
    message:
      'Visitor tickets are verified live via KYUUCON 2026 API. Generate local codes only for Booths (or comp passes).',
    buttonLabel: 'Generate Booth Codes',
  });
  // Hidden once a booth code exists, even right after creation.
  assert.equal(
    eventTicketCta({ ...base, providerName: 'KYUUCON 2026 API', ticketCount: 1, boothCodeCount: 1, justCreated: true })
      .kind,
    'none'
  );
  // Visitor comp codes alone do not count as booth codes.
  assert.equal(eventTicketCta({ ...base, providerName: 'Mock Ticketing', ticketCount: 2 }).kind, 'external');
});

test('eventTicketCta shows nothing for archived events', () => {
  assert.equal(eventTicketCta({ ...base, archived: true, providerName: 'Mock Ticketing' }).kind, 'none');
  assert.equal(eventTicketCta({ ...base, archived: true }).kind, 'none');
});

test('Ticket Codes tab defaults to Booth and explains external verification', () => {
  assert.equal(defaultTicketRole('KYUUCON 2026 API'), 'merchant');
  assert.equal(defaultTicketRole(null), 'buyer');
  assert.ok(ticketCodesExternalBanner('KYUUCON 2026 API').includes('verified externally via KYUUCON 2026 API'));
});
