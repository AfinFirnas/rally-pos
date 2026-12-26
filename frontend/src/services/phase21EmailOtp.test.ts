// Phase 21: emailed codes before the first session, Google sign-in off, and
// buyers on both boards without a check-in. Demo Mode twin of
// backend/tests/test_phase21_email_otp_db.py.
import test, { beforeEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import { createElement, type ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { BuyerDashboardPanel } from '../components/buyer/BuyerDashboardPanel';
import { AppProvider } from '../context/AppContext';
import { EVENT_IDS, TENANT_EVENT_IDS } from '../db/seed';
import { demoUserQrCode } from '../features/events/attendance';
import { PublicLeaderboardPage } from '../features/events/pages/PublicLeaderboardPage';
import { AlternativeSignIns } from '../features/identity/components/AlternativeSignIns';
import { EmailOtpStep } from '../features/identity/components/EmailOtpStep';
import {
  backspaceOtp,
  completeOtp,
  digitsFromText,
  EMPTY_OTP,
  pasteOtp,
  typeOtp,
  verificationFromError,
  type PendingVerification,
} from '../features/identity/emailVerification';
import { isGoogleSsoEnabled } from '../features/identity/googleSso';
import { AuthPage } from '../features/identity/pages/AuthPage';
import { publicLeaderboardPath } from '../features/landing/landingRoutes';
import { buildLeaderboardEntries, computeLeaderboardStanding } from '../features/sales/eventStandings';
import { authPathFor, claimUrl } from '../features/sales/walkUp';
import { registerVerified } from '../testing/registerVerified';
import { ApiHttpError, apiClient, loadLocalDataset } from './apiClient';
import { toApiHttpError } from './api/http';

// React's server renderer warns about the router's layout effects.
const consoleError = console.error;
console.error = (...args: unknown[]) => {
  if (!String(args[0]).includes('useLayoutEffect does nothing on the server')) consoleError(...args);
};

const EVENT = EVENT_IDS.ACTIVE_COMIFURO;
const BOOTH = TENANT_EVENT_IDS.T01;
const START = Date.parse('2026-12-03T10:00:00Z');
const FAN = { email: 'fan21@demo.local', username: 'FanTwentyOne', password: 'demo-pass-123' };

const failsWith = (code: string, message?: RegExp) => (err: unknown) => {
  assert.ok(err instanceof ApiHttpError, String(err));
  assert.equal(err.code, code, err.message);
  if (message) assert.match(err.message, message);
  return true;
};

const render = (path: string, element: ReactElement) =>
  renderToStaticMarkup(
    createElement(MemoryRouter, { initialEntries: [path] }, createElement(AppProvider, null, element))
  ).replace(/\u00a0/g, ' ');

async function signUp(fields: Partial<typeof FAN> = {}): Promise<PendingVerification & { demoCode: string }> {
  const outcome = await apiClient.register({ ...FAN, ...fields });
  assert.equal(outcome.kind, 'verify');
  if (outcome.kind !== 'verify' || !outcome.pending.demoCode) throw new Error('no code');
  return { ...outcome.pending, demoCode: outcome.pending.demoCode };
}

const claimPath = (token: string) => claimUrl(token, '');
const wrongFor = (code: string) => (code === '000000' ? '111111' : '000000');
const accountOf = (email: string) => loadLocalDataset().users.find((u) => u.email === email);

beforeEach(() => {
  mock.timers.reset();
  mock.timers.enable({ apis: ['Date'], now: START });
  apiClient.resetLocalState();
});

// ---------------------------------------------------------------------------
// Google sign-in
// ---------------------------------------------------------------------------
test('Google is off unless the flag says true, and leaves no divider behind', () => {
  for (const off of [undefined, '', 'false', '0', '1', 'yes', true]) assert.equal(isGoogleSsoEnabled(off), false);
  assert.equal(isGoogleSsoEnabled(' TRUE '), true);

  const show = (google: boolean, kyuucon: boolean) =>
    renderToStaticMarkup(
      createElement(AlternativeSignIns, { google, kyuucon, kyuuconBusy: false, onGoogle: () => {}, onKyuucon: () => {} })
    );
  assert.equal(show(false, false), '');
  assert.match(show(true, false), /Continue with Google/);
  const kyuuconOnly = show(false, true);
  assert.match(kyuuconOnly, /KYUUCON/);
  assert.match(kyuuconOnly, />Or</);
  assert.doesNotMatch(kyuuconOnly, /Google/);
});

test('no Google button on sign-in, register or a Claim QR sign-in', () => {
  for (const path of ['/auth', '/auth?mode=register', authPathFor(claimPath('abc'))]) {
    const html = render(path, createElement(AuthPage));
    assert.match(html, /auth-email/, path);
    assert.doesNotMatch(html, /Google/, path);
  }
});

// ---------------------------------------------------------------------------
// The six boxes
// ---------------------------------------------------------------------------
test('pasting a code fills every box, from any box and any text around it', () => {
  for (const text of ['012345', ' 012 345 ', '012-345', 'Your RallyPOS code: 012345. Valid 10 minutes.']) {
    const { digits, focus } = pasteOtp(EMPTY_OTP, 3, text);
    assert.equal(completeOtp(digits), '012345', text);
    assert.equal(focus, 5);
  }
  assert.equal(digitsFromText('no digits'), '');
  assert.deepEqual(pasteOtp(EMPTY_OTP, 2, 'abc'), { digits: EMPTY_OTP, focus: 2 });
  assert.equal(pasteOtp(EMPTY_OTP, 2, '78').digits.join('|'), '||7|8||');
});

test('typing moves on, replaces, and refuses letters; Backspace steps back', () => {
  let edit = typeOtp(EMPTY_OTP, 0, '4');
  assert.deepEqual([edit.digits[0], edit.focus], ['4', 1]);
  edit = typeOtp(edit.digits, 0, '49');
  assert.equal(edit.digits[0], '9');
  assert.deepEqual(typeOtp(edit.digits, 1, 'x'), { digits: edit.digits, focus: 1 });
  assert.equal(completeOtp(edit.digits), null);
  assert.equal(completeOtp(typeOtp(EMPTY_OTP, 0, '123456').digits), '123456', 'autofill lands in one box');
  const back = backspaceOtp(edit.digits, 1);
  assert.deepEqual([back.digits[0], back.focus], ['', 0]);
});

// ---------------------------------------------------------------------------
// The flow
// ---------------------------------------------------------------------------
test('sign-up opens no session until the code is entered, once', async () => {
  const pending = await signUp();
  assert.match(pending.demoCode, /^\d{6}$/);
  assert.equal(accountOf(FAN.email)?.email_verified_at, null);

  const login = await apiClient.login(FAN);
  assert.equal(login.kind, 'verify');
  assert.equal(login.kind === 'verify' && login.pending.demoCode, pending.demoCode, 'the live code still works');

  const { user } = await apiClient.verifyEmailOtp(pending, pending.demoCode);
  assert.equal(user.email, FAN.email);
  assert.ok(accountOf(FAN.email)?.email_verified_at);
  assert.equal((await apiClient.login(FAN)).kind, 'session');
  await assert.rejects(apiClient.verifyEmailOtp(pending, pending.demoCode), failsWith('EMAIL_ALREADY_VERIFIED'));
});

test('wrong codes count down and lock on the fifth; the right one is then refused', async () => {
  const pending = await signUp();
  const wrong = wrongFor(pending.demoCode);
  for (const left of ['4 tries', '3 tries', '2 tries', '1 try']) {
    await assert.rejects(apiClient.verifyEmailOtp(pending, wrong), failsWith('OTP_INVALID', new RegExp(`${left} left`)));
  }
  await assert.rejects(apiClient.verifyEmailOtp(pending, wrong), failsWith('OTP_LOCKED'));
  await assert.rejects(apiClient.verifyEmailOtp(pending, pending.demoCode), failsWith('OTP_LOCKED'));
});

test('a code expires after 10 minutes', async () => {
  const pending = await signUp();
  mock.timers.setTime(START + 10 * 60_000);
  await assert.rejects(apiClient.verifyEmailOtp(pending, pending.demoCode), failsWith('OTP_EXPIRED'));
});

test('resend waits 60 seconds, replaces the code and stops after 5 in 15 minutes', async () => {
  let pending: PendingVerification = await signUp();
  const first = pending.demoCode!;
  assert.equal(pending.resendAtMs, START + 60_000);
  await assert.rejects(apiClient.resendEmailOtp(pending), (err: unknown) => {
    failsWith('OTP_COOLDOWN', /60 seconds/)(err);
    assert.equal((err as ApiHttpError).details?.retry_after_seconds, 60);
    return true;
  });
  for (let i = 1; i <= 4; i += 1) {
    mock.timers.setTime(START + i * 60_000);
    pending = await apiClient.resendEmailOtp(pending);
  }
  mock.timers.setTime(START + 5 * 60_000);
  await assert.rejects(apiClient.resendEmailOtp(pending), failsWith('OTP_RATE_LIMITED'));
  if (first !== pending.demoCode) {
    await assert.rejects(apiClient.verifyEmailOtp(pending, first), failsWith('OTP_INVALID'));
  }
  assert.equal((await apiClient.verifyEmailOtp(pending, pending.demoCode!)).user.email, FAN.email);
});

test('a mistyped address can be corrected, but not to a taken one', async () => {
  const pending = await signUp({ email: 'fan21@demo.lcoal' });
  await assert.rejects(apiClient.resendEmailOtp(pending, 'rizky.pratama@demo.id'), failsWith('EMAIL_TAKEN'));
  const next = await apiClient.resendEmailOtp(pending, ` ${FAN.email.toUpperCase()} `);
  assert.equal(next.email, FAN.email);
  await assert.rejects(apiClient.verifyEmailOtp(pending, pending.demoCode), failsWith('SIGN_UP_ENDED'));
  assert.equal((await apiClient.verifyEmailOtp(next, next.demoCode!)).user.email, FAN.email);
});

test('signing up again replaces an unfinished sign-up, never a verified account', async () => {
  const old = await signUp();
  mock.timers.setTime(START + 60_000);
  const next = await signUp({ username: 'FanAgain' });
  await assert.rejects(apiClient.verifyEmailOtp(old, old.demoCode), failsWith('SIGN_UP_ENDED'));
  await apiClient.verifyEmailOtp(next, next.demoCode);
  assert.equal(loadLocalDataset().users.filter((u) => u.email === FAN.email).length, 1);
  await assert.rejects(apiClient.register(FAN), failsWith('EMAIL_TAKEN'));
});

test("the server's EMAIL_NOT_VERIFIED answer opens the code screen", async () => {
  const body = {
    message: 'Please verify your email first.',
    code: 'EMAIL_NOT_VERIFIED',
    verification_required: true,
    email: FAN.email,
    verification_token: 'signed',
    code_sent: true,
    expires_in_seconds: 600,
    resend_available_in_seconds: 60,
  };
  const err = await toApiHttpError('/api/auth/login', new Response(JSON.stringify(body), { status: 403 }));
  assert.equal(verificationFromError(err)?.verification_token, 'signed');
  assert.equal(verificationFromError(new ApiHttpError('Wrong password', 401)), null);
});

test('the code screen: six labelled boxes, a waiting resend button and the demo code', () => {
  const step = (over: Partial<PendingVerification>) =>
    render(
      '/auth',
      createElement(EmailOtpStep, {
        pending: { email: FAN.email, verificationToken: 't', codeSent: true, resendAtMs: START + 60_000, ...over },
        onPending: () => {},
        onVerified: () => {},
        onBack: () => {},
      })
    );
  const waiting = step({ demoCode: '012345' });
  assert.equal(waiting.match(/inputMode="numeric"/gi)?.length, 6);
  assert.match(waiting, /autoComplete="one-time-code"/i);
  assert.match(waiting, /fan21@demo\.local/);
  assert.match(waiting, /disabled=""[^>]*>.*Resend code in 1:00/);
  assert.match(waiting, /Your code is.*012345/);
  const ready = step({ resendAtMs: START - 1, codeSent: false });
  assert.doesNotMatch(ready, /Resend code in|Your code is/);
  assert.match(ready, /We have not sent a code yet/);
});

// ---------------------------------------------------------------------------
// Buying without a check-in
// ---------------------------------------------------------------------------
let sale = 0;
const sell = (buyer: string | null, amount: number) =>
  apiClient.processPosCheckout({
    client_tx_id: `tx-p21-${(sale += 1)}`,
    event_id: EVENT,
    tenant_event_id: BOOTH,
    buyer_qr_code: buyer,
    actual_amount_idr: amount,
    items: null,
  });

const passOf = (userId: string) =>
  loadLocalDataset().event_participants.find((p) => p.event_id === EVENT && p.user_id === userId);

async function assertOnBothBoards(userId: string, spent: number): Promise<void> {
  const booth = await apiClient.getFanmeetStanding(EVENT, BOOTH, 'event', userId);
  assert.equal(booth.total_spend_idr, spent);
  assert.ok(booth.rank);
  const { targetEntry } = computeLeaderboardStanding(
    buildLeaderboardEntries(loadLocalDataset(), EVENT, () => 'x'),
    passOf(userId)!.id
  );
  assert.equal(targetEntry?.total_spend_idr, spent);
}

test('walk-up: pay, scan the Claim QR, sign up with a code, be on both boards', async () => {
  const { claim_token: token } = await sell(null, 73_500);
  const claim = claimPath(token!);
  assert.equal(new URL(authPathFor(claim), 'http://x').searchParams.get('redirect'), claim, 'sign-in returns here');

  const pending = await signUp();
  const { user } = await apiClient.verifyEmailOtp(pending, pending.demoCode);
  assert.equal(passOf(user.id), undefined, 'no check-in happened');
  const res = await apiClient.claimOrder(token!, user.id);
  assert.deepEqual([res.newly_claimed, res.joined_event], [true, true]);
  await assertOnBothBoards(user.id, 73_500);
});

test('a User QR sells only once the email is verified, then lands on both boards', async () => {
  const pending = await signUp();
  const qr = demoUserQrCode(accountOf(FAN.email)!.id);
  await assert.rejects(sell(qr, 50_000), (err: unknown) => err instanceof ApiHttpError && err.status === 404);
  const { user } = await apiClient.verifyEmailOtp(pending, pending.demoCode);
  assert.equal(user.user_qr_code, qr);
  await sell(qr, 125_000);
  await assertOnBothBoards(user.id, 125_000);
});

test('an open event shows the User QR at once, without a check-in gate', async () => {
  const { user } = await registerVerified(FAN);
  const dataset = loadLocalDataset();
  const event = dataset.events.find((e) => e.id === EVENT)!;
  const html = render(
    `/event/${EVENT}`,
    createElement(BuyerDashboardPanel, { event, dataset, participant: null, userQrCode: user.user_qr_code } as never)
  );
  assert.ok(html.includes(user.user_qr_code!));
  assert.doesNotMatch(html, /Event Pass Inactive|Check In on Events|Checked In/);
});

test('the event leaderboard is public: signed out, no check-in, exact Rupiah', () => {
  const page = createElement(
    Routes,
    null,
    createElement(Route, { path: '/events/:eventId/leaderboard', element: createElement(PublicLeaderboardPage) })
  );
  const html = render(publicLeaderboardPath(EVENT), page);
  assert.match(html, /Rp \d/);
  assert.match(html, /to see your own rank/);
  assert.match(html, /No ticket code needed/);
  assert.match(render(publicLeaderboardPath('nope'), page), /Leaderboard not found/);
});
