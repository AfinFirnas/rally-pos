// Phase 19: ticketless events in Demo Mode. First purchase or claimed receipt
// joins an open event; ticket_required events keep the ticket gate. The backend
// twin is backend/tests/test_phase19_fanmeet_db.py.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { OpenEventNotice } from '../components/buyer/OpenEventNotice';
import { VisitorQrCard } from '../components/buyer/VisitorQrCard';
import { DEMO_SEED_DATA, EVENT_IDS, TENANT_EVENT_IDS } from '../db/seed';
import {
  demoUserQrCode,
  extractVisitorCode,
  isOpenEvent,
  isUserQr,
  isVerifiedAttendee,
} from '../features/events/attendance';
import { CheckInModeField } from '../features/events/components/CheckInModeField';
import { buildLeaderboardEntries, computeLeaderboardStanding } from '../features/sales/eventStandings';
import { parseClaimTokenFromScan } from '../features/sales/walkUp';
import {
  buildCreateEventTicketingInput,
  chooseCreateEventProvider,
  EMPTY_CREATE_EVENT_TICKETING,
} from '../lib/createEventTicketing';
import { eventTicketCta } from '../lib/externalTicketingUi';
import { registerVerified } from '../testing/registerVerified';
import type { CheckInMode, User } from '../types/types';
import { ApiHttpError, apiClient, loadLocalDataset, saveLocalDataset } from './apiClient';
import { cloneSeedDataset } from './api/localStore';

// React's server renderer warns about the router's layout effects.
const consoleError = console.error;
console.error = (...args: unknown[]) => {
  if (!String(args[0]).includes('useLayoutEffect does nothing on the server')) consoleError(...args);
};

const EVENT = EVENT_IDS.ACTIVE_COMIFURO;
const BOOTH = TENANT_EVENT_IDS.T01;
const OWNER = DEMO_SEED_DATA.tenants.find(
  (t) => t.id === DEMO_SEED_DATA.tenant_events.find((te) => te.id === BOOTH)!.tenant_id
)!.owner_user_id;

const httpError = (status: number, message?: RegExp) => (err: unknown) =>
  err instanceof ApiHttpError && err.status === status && (!message || message.test(err.message));

let seq = 0;
async function newcomer(): Promise<User & { qr: string }> {
  seq += 1;
  const { user } = await registerVerified({
    email: `ots-${seq}-${Date.now()}@demo.local`,
    username: `Wristband${seq}`,
    password: 'demo-pass-123',
  });
  assert.ok(user.user_qr_code);
  return { ...user, qr: user.user_qr_code };
}

function sell(buyer: string | null, amount: number, booth: string = BOOTH) {
  seq += 1;
  return apiClient.processPosCheckout({
    client_tx_id: `tx-p19-${seq}-${Date.now()}`,
    event_id: EVENT,
    tenant_event_id: booth,
    buyer_qr_code: buyer,
    actual_amount_idr: amount,
    items: null,
  });
}

function setMode(mode: CheckInMode): void {
  const ds = loadLocalDataset();
  saveLocalDataset({ ...ds, events: ds.events.map((e) => (e.id === EVENT ? { ...e, check_in_mode: mode } : e)) });
}

const passOf = (userId: string) =>
  loadLocalDataset().event_participants.find((p) => p.event_id === EVENT && p.user_id === userId);

async function assertOnBothBoards(user: User, spent: number): Promise<void> {
  const mine = await apiClient.getFanmeetStanding(EVENT, BOOTH, 'event', user.id);
  assert.equal(mine.total_spend_idr, spent);
  assert.ok(mine.rank);
  const entries = buildLeaderboardEntries(loadLocalDataset(), EVENT, () => 'x');
  const { targetEntry } = computeLeaderboardStanding(entries, passOf(user.id)!.id);
  assert.equal(targetEntry?.total_spend_idr, loadLocalDataset().transactions
    .filter((tx) => tx.participant_id === passOf(user.id)!.id && tx.status === 'completed')
    .reduce((sum, tx) => sum + tx.actual_amount_idr, 0));
  assert.equal(targetEntry?.stamps_count, 2); // check-in + booth
}

test('open event: a User QR sale joins a visitor who has no ticket and no pass', async () => {
  saveLocalDataset(cloneSeedDataset());
  const fan = await newcomer();
  assert.equal(passOf(fan.id), undefined);

  const scan = await apiClient.lookupParticipantForPos(EVENT, fan.qr);
  assert.deepEqual([scan.participant, scan.username, scan.joins_on_sale], [null, fan.username, true]);
  assert.equal(passOf(fan.id), undefined, 'looking somebody up does not join them');

  const res = await sell(fan.qr.toLowerCase(), 900_000);
  assert.equal(res.participant?.user_id, fan.id);
  assert.equal(res.unlocked_stamp?.stamp_type, 'booth');
  await assertOnBothBoards(fan, 900_000);
  const board = await apiClient.getFanmeetBoard(EVENT, BOOTH, 'event');
  assert.deepEqual([board.supporters[0].display_name, board.supporters[0].tier], [fan.username, 'Top Oshi']);

  // The second sale uses the same pass, by User QR or by the new pass code.
  const again = await sell(passOf(fan.id)!.qr_code, 50_000, TENANT_EVENT_IDS.T02);
  assert.equal(again.participant?.id, res.participant?.id);
  assert.equal(loadLocalDataset().event_participants.filter((p) => p.user_id === fan.id).length, 1);
  assert.equal(loadLocalDataset().users.find((u) => u.id === fan.id)?.events_count, 1);
});

test('open event: claiming a walk-up receipt joins too, and stays single-use', async () => {
  saveLocalDataset(cloneSeedDataset());
  const [fan, sniper] = [await newcomer(), await newcomer()];
  const { claim_token: token } = await sell(null, 60_000);
  const res = await apiClient.claimOrder(token!, fan.id);
  assert.deepEqual([res.newly_claimed, res.joined_event], [true, true]);
  await assertOnBothBoards(fan, 60_000);

  const reopened = await apiClient.claimOrder(token!, fan.id);
  assert.deepEqual([reopened.newly_claimed, Boolean(reopened.joined_event)], [false, false]);
  await assert.rejects(apiClient.claimOrder(token!, sniper.id), httpError(409));
  assert.equal(passOf(sniper.id), undefined, 'a refused claim leaves no pass behind');
});

test('a voided first sale takes the visitor off both boards', async () => {
  saveLocalDataset(cloneSeedDataset());
  const fan = await newcomer();
  const { transaction } = await sell(fan.qr, 60_000);
  const pin = loadLocalDataset().events.find((e) => e.id === EVENT)!.admin_void_pin!;
  await apiClient.reversePosTransaction({ transaction_id: transaction.id, admin_void_pin: pin }, OWNER);
  const mine = await apiClient.getFanmeetStanding(EVENT, BOOTH, 'event', fan.id);
  assert.deepEqual([mine.rank, mine.total_spend_idr], [null, 0]);
});

test('ticket_required: User QR sales and claims need a check-in first', async () => {
  saveLocalDataset(cloneSeedDataset());
  setMode('ticket_required');
  const fan = await newcomer();
  await assert.rejects(apiClient.lookupParticipantForPos(EVENT, fan.qr), httpError(403, /needs a ticket/));
  await assert.rejects(sell(fan.qr, 60_000), httpError(403, /ask them to check in first, or sell as Walk-Up/));
  const { claim_token: token } = await sell(null, 60_000);
  await assert.rejects(apiClient.claimOrder(token!, fan.id), httpError(428));
  assert.equal(passOf(fan.id), undefined);

  // With a ticket the same QR and the same receipt work.
  await apiClient.checkInEvent(EVENT, { uid_code: 'TKT-DEMO-BYR' }, fan.id);
  assert.equal((await apiClient.claimOrder(token!, fan.id)).joined_event, false);
  assert.equal((await apiClient.lookupParticipantForPos(EVENT, fan.qr)).participant?.user_id, fan.id);
});

test('a ticket is optional at an open event and earns the Verified Attendee badge', async () => {
  saveLocalDataset(cloneSeedDataset());
  const fan = await newcomer();
  await sell(fan.qr, 60_000);
  const verified = () => isVerifiedAttendee(passOf(fan.id)!, loadLocalDataset().ticket_uids);
  const passId = passOf(fan.id)!.id;
  assert.equal(verified(), false);
  await apiClient.checkInEvent(EVENT, { uid_code: 'TKT-DEMO-BYR' }, fan.id);
  assert.equal(verified(), true);
  assert.equal(passOf(fan.id)!.id, passId);
  await assertOnBothBoards(fan, 60_000);
  // The server's answer wins over what this device can see.
  assert.equal(isVerifiedAttendee({ ...passOf(fan.id)!, is_verified_attendee: false }, loadLocalDataset().ticket_uids), false);
});

test('unknown codes are refused, and a User QR is not a claim token', async () => {
  saveLocalDataset(cloneSeedDataset());
  await assert.rejects(sell('RP-000000000000', 10_000), httpError(404));
  await assert.rejects(sell('EV-ZZZZZZ', 10_000), httpError(404));
  assert.equal(parseClaimTokenFromScan('RP-0123456789AB'), null);
});

test('visitor codes: pass codes and User QRs, also inside a longer scan', () => {
  assert.equal(extractVisitorCode(' ev-9x4k2m '), 'EV-9X4K2M');
  assert.equal(extractVisitorCode('https://pos.example/pass/RP-0123456789ab'), 'RP-0123456789AB');
  for (const junk of ['', 'RP-123', 'RP-GHIJKLMNOPQR', 'TKT-DEMO-BYR']) assert.equal(extractVisitorCode(junk), null, junk);
  assert.equal(isUserQr('RP-0123456789AB0'), false);
  const codes = DEMO_SEED_DATA.users.map((u) => demoUserQrCode(u.id));
  assert.equal(new Set(codes).size, codes.length);
  assert.ok(codes.every(isUserQr));
});

test('new events are open, also with a ticketing API, until the organizer says otherwise', async () => {
  saveLocalDataset(cloneSeedDataset());
  const { user: admin } = await apiClient.loginDemo('admin');
  const create = async (extra: object = {}) =>
    (
      await apiClient.createEvent(
        { name: 'Mode Fest', description: 'x', min_stamp_spend_idr: 20_000, admin_void_pin: '4321', ...extra },
        admin.id
      )
    ).event;
  assert.equal((await create()).check_in_mode, 'open');
  const ticketing = buildCreateEventTicketingInput(chooseCreateEventProvider(EMPTY_CREATE_EVENT_TICKETING, 'mock'));
  assert.ok(ticketing?.enabled);
  assert.equal((await create({ ticketing })).check_in_mode, 'open');
  assert.equal((await create({ check_in_mode: 'ticket_required' })).check_in_mode, 'ticket_required');

  const { event } = await apiClient.updateEventCheckInMode(EVENT, 'ticket_required');
  assert.equal(isOpenEvent(event), false);
  assert.equal(isOpenEvent((await apiClient.updateEventCheckInMode(EVENT, 'open')).event), true);
  // An API without the setting is ticket-only.
  assert.equal(isOpenEvent({}), false);
});

// ---------------------------------------------------------------------------
// What visitors and organizers see
// ---------------------------------------------------------------------------
const render = (element: Parameters<typeof renderToStaticMarkup>[0]) =>
  renderToStaticMarkup(createElement(MemoryRouter, null, element));

test('My Pass: the User QR at open events, the pass code elsewhere', () => {
  const card = (kind: 'pass' | 'user', qrCode: string, verified: boolean) =>
    render(
      createElement(VisitorQrCard, {
        kind, qrCode, verified, copiedQr: false,
        onCopyQr: () => undefined, onOpenEnlargedQr: () => undefined, onOpenScanReceipt: () => undefined,
      })
    );
  const user = card('user', 'RP-0123456789AB', true);
  for (const part of ['Your User QR', 'RP-0123456789AB', 'Verified Attendee']) assert.ok(user.includes(part), part);
  const pass = card('pass', 'EV-9X4K2M', false);
  assert.match(pass, /Your Event Pass ID/);
  assert.doesNotMatch(pass, /Verified Attendee|User QR/);

  const notice = (joined: boolean, verified: boolean) =>
    render(createElement(OpenEventNotice, { joined, verified, onAddTicket: () => undefined }));
  assert.match(notice(false, false), /No ticket code needed/);
  assert.match(notice(true, false), /Have a ticket\? Get verified/);
  assert.equal(notice(true, true), '');
});

test('Organizer: the entry toggle and the ticket code hint follow the mode', () => {
  const field = render(
    createElement(CheckInModeField, { name: 'm', value: 'ticket_required', onChange: () => undefined })
  );
  assert.equal(field.match(/type="radio"/g)?.length, 2);
  assert.match(field, /checked=""[^>]*\/><span[^>]*><span[^>]*>Ticket required/);
  const cta = (openEntry: boolean) => {
    const res = eventTicketCta({
      archived: false, providerName: null, ticketCount: 0, boothCodeCount: 0, justCreated: true, openEntry,
    });
    return res.kind === 'none' ? '' : res.message;
  };
  assert.match(cta(true), /visitors do not/);
  assert.match(cta(false), /Visitors and booths need one/);
});
