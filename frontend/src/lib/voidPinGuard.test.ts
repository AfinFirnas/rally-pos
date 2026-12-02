import test from 'node:test';
import assert from 'node:assert/strict';
import {
  SlidingWindowLimiter,
  voidErrorForDisplay,
  voidPinLockedMessage,
  voidPinMatches,
} from './voidPinGuard';

test('voidPinMatches compares whole strings', () => {
  assert.equal(voidPinMatches('123456', '123456'), true);
  assert.equal(voidPinMatches('123457', '123456'), false);
  assert.equal(voidPinMatches('12345', '123456'), false);
  assert.equal(voidPinMatches('', '123456'), false);
});

test('limiter blocks after 5 failures in 60s and slides', () => {
  let now = 0;
  const limiter = new SlidingWindowLimiter(5, 60_000, () => now);
  for (let i = 0; i < 5; i++) {
    assert.equal(limiter.retryAfterSeconds('u'), null);
    now = i * 10_000;
    limiter.recordFailure('u');
  }
  now = 45_000;
  assert.equal(limiter.retryAfterSeconds('u'), 15);
  assert.equal(limiter.retryAfterSeconds('other'), null);
  now = 60_000;
  assert.equal(limiter.retryAfterSeconds('u'), null);
  limiter.reset('u');
  assert.equal(limiter.retryAfterSeconds('u'), null);
});

test('void error copy matches the backend and displays cleanly', () => {
  assert.equal(
    voidPinLockedMessage(42),
    'VOID_PIN_LOCKED: Too many incorrect Void PIN attempts. Try again in 42 seconds.'
  );
  assert.equal(voidPinLockedMessage(1).endsWith('Try again in 1 second.'), true);
  assert.equal(voidErrorForDisplay('INVALID_VOID_PIN: Invalid Organizer Admin PIN.'), 'Invalid Organizer Admin PIN.');
  assert.equal(
    voidErrorForDisplay(voidPinLockedMessage(9)),
    'Too many incorrect Void PIN attempts. Try again in 9 seconds.'
  );
  assert.equal(voidErrorForDisplay('Transaction not found.'), 'Transaction not found.');
});
