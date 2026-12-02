import test from 'node:test';
import assert from 'node:assert/strict';
import {
  EMPTY_REFRESH_PLAN,
  SseParser,
  mergeRefreshPlans,
  reconnectDelayMs,
  refreshPlanFor,
  toLiveEvent,
} from './liveEvents';

const ORDER_FRAME =
  'id: abc\nevent: order.created\ndata: {"id":"abc","type":"order.created","event_id":"e1","at":"2026-12-02T00:00:00Z","transaction_id":"tx1","tenant_event_id":"te1"}\n\n';

test('SseParser handles split chunks, comments, retry and CRLF', () => {
  const parser = new SseParser();
  assert.deepEqual(parser.feed('retry: 3000\n: connected\n\n'), []);
  assert.deepEqual(parser.feed(': keep-alive\n\n'), []);

  // A frame split across three network chunks.
  assert.deepEqual(parser.feed(ORDER_FRAME.slice(0, 20)), []);
  assert.deepEqual(parser.feed(ORDER_FRAME.slice(20, 60)), []);
  const frames = parser.feed(ORDER_FRAME.slice(60));
  assert.equal(frames.length, 1);
  assert.equal(frames[0].event, 'order.created');
  assert.equal(frames[0].id, 'abc');

  const crlf = parser.feed('event: meetup.closed\r\ndata: {"type":"meetup.closed","message_id":"m1"}\r\n\r\n');
  assert.equal(crlf.length, 1);
  assert.equal(crlf[0].event, 'meetup.closed');
});

test('toLiveEvent accepts known typed payloads only', () => {
  const [frame] = new SseParser().feed(ORDER_FRAME);
  const live = toLiveEvent(frame);
  assert.ok(live);
  assert.equal(live.type, 'order.created');
  assert.equal(live.transaction_id, 'tx1');

  assert.equal(toLiveEvent({ event: 'order.exploded', data: '{"type":"order.exploded"}' }), null);
  assert.equal(toLiveEvent({ event: 'order.created', data: 'not json' }), null);
  // Name and payload type must agree.
  assert.equal(toLiveEvent({ event: 'order.created', data: '{"type":"order.voided"}' }), null);
});

test('refresh plans target only what each notice changes', () => {
  assert.deepEqual(refreshPlanFor('order.created'), { eventData: true, meetups: false, leaderboard: true });
  assert.deepEqual(refreshPlanFor('order.voided'), { eventData: true, meetups: false, leaderboard: true });
  assert.deepEqual(refreshPlanFor('bounty.triggered'), { eventData: true, meetups: false, leaderboard: true });
  assert.deepEqual(refreshPlanFor('meetup.created'), { eventData: false, meetups: true, leaderboard: false });
  assert.deepEqual(refreshPlanFor('bounty.updated'), { eventData: true, meetups: true, leaderboard: false });
  assert.deepEqual(
    mergeRefreshPlans(refreshPlanFor('meetup.closed'), refreshPlanFor('order.created')),
    { eventData: true, meetups: true, leaderboard: true }
  );
  assert.deepEqual(mergeRefreshPlans(EMPTY_REFRESH_PLAN, EMPTY_REFRESH_PLAN), EMPTY_REFRESH_PLAN);
});

test('reconnect backoff grows exponentially and caps at 30s', () => {
  const mid = () => 0.5; // no jitter
  assert.equal(reconnectDelayMs(0, mid), 1_000);
  assert.equal(reconnectDelayMs(1, mid), 2_000);
  assert.equal(reconnectDelayMs(3, mid), 8_000);
  assert.equal(reconnectDelayMs(10, mid), 30_000);
  assert.ok(reconnectDelayMs(10, () => 1) <= 36_000);
  assert.ok(reconnectDelayMs(0, () => 0) >= 800);
});
