import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createTerminalInputCoalescer } from './input-coalescer.js';

function deferred() {
  let resolve!: () => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createHarness(options?: { maxCoalescedBytes?: number; canSend?: () => boolean }) {
  const sent: string[] = [];
  const errors: unknown[] = [];
  const gates: Array<ReturnType<typeof deferred>> = [];
  const waiters: Array<{ count: number; resolve: () => void }> = [];

  const notify = () => {
    for (let i = waiters.length - 1; i >= 0; i -= 1) {
      if (sent.length >= waiters[i]!.count) {
        waiters.splice(i, 1)[0]!.resolve();
      }
    }
  };

  const coalescer = createTerminalInputCoalescer({
    ...(options?.maxCoalescedBytes !== undefined
      ? { maxCoalescedBytes: options.maxCoalescedBytes }
      : {}),
    canSend: options?.canSend ?? (() => true),
    send: (batch) => {
      sent.push(batch);
      const gate = deferred();
      gates.push(gate);
      notify();
      return gate.promise;
    },
    onError: (err) => errors.push(err),
  });

  const waitForSentCount = (count: number): Promise<void> =>
    sent.length >= count
      ? Promise.resolve()
      : new Promise<void>((resolve) => {
          waiters.push({ count, resolve });
        });

  const settleAllMicrotasks = async () => {
    for (let i = 0; i < 6; i += 1) await Promise.resolve();
  };

  return { coalescer, sent, errors, gates, waitForSentCount, settleAllMicrotasks };
}

test('dispatches first idle keystroke synchronously with 0ms delay and coalesces while in flight', async () => {
  const { coalescer, sent, errors, gates, waitForSentCount, settleAllMicrotasks } = createHarness();

  // First keystroke sends synchronously before enqueue() returns (0ms delay).
  coalescer.enqueue('a');
  assert.deepEqual(sent, ['a']);
  assert.equal(coalescer.isInFlight, true);

  // Rapid burst while first RPC is in flight coalesces into a single pending batch.
  for (const ch of 'bcdef') coalescer.enqueue(ch);
  assert.deepEqual(sent, ['a']);
  assert.equal(coalescer.pendingCount, 1);

  // Settling the first RPC flushes the coalesced batch immediately.
  gates[0]!.resolve();
  await waitForSentCount(2);
  assert.deepEqual(sent, ['a', 'bcdef']);
  assert.equal(coalescer.pendingCount, 0);

  gates[1]!.resolve();
  await settleAllMicrotasks();
  assert.equal(coalescer.isInFlight, false);

  // Idle again: next keystroke sends immediately.
  coalescer.enqueue('\r');
  assert.deepEqual(sent, ['a', 'bcdef', '\r']);
  assert.equal(errors.length, 0);
});

test('respects maxCoalescedBytes without splitting oversized pastes mid-payload', async () => {
  const { coalescer, sent, errors, gates, waitForSentCount, settleAllMicrotasks } = createHarness({
    maxCoalescedBytes: 4,
  });

  coalescer.enqueue('1');
  coalescer.enqueue('ab');
  coalescer.enqueue('cd'); // fits in 4 bytes -> 'abcd'
  coalescer.enqueue('e'); // exceeds 4 bytes -> starts next chunk
  coalescer.enqueue('\x1b[200~oversized-paste\x1b[201~'); // stays intact as standalone chunk

  assert.equal(coalescer.pendingCount, 3);
  gates[0]!.resolve();
  await waitForSentCount(2);
  gates[1]!.resolve();
  await waitForSentCount(3);
  gates[2]!.resolve();
  await waitForSentCount(4);
  gates[3]!.resolve();
  await settleAllMicrotasks();

  assert.deepEqual(sent, ['1', 'abcd', 'e', '\x1b[200~oversized-paste\x1b[201~']);
  assert.equal(coalescer.isInFlight, false);
  assert.equal(errors.length, 0);
});

test('keeps bracketed paste chunks as standalone boundaries so intervening control keys stay separate', async () => {
  const { coalescer, sent, errors, gates, waitForSentCount, settleAllMicrotasks } = createHarness({
    maxCoalescedBytes: 1024,
  });

  const paste1 = '\x1b[200~first\x1b[201~';
  const paste2 = '\x1b[200~second\x1b[201~';

  coalescer.enqueue('x'); // occupies in-flight slot
  coalescer.enqueue('a');
  coalescer.enqueue('b'); // merges with 'a' -> 'ab'
  coalescer.enqueue(paste1); // standalone boundary (must not merge with 'ab')
  coalescer.enqueue('\x03'); // standalone boundary (must not merge with paste1 or paste2)
  coalescer.enqueue(paste2); // standalone boundary
  coalescer.enqueue('y');
  coalescer.enqueue('z'); // merges with 'y' -> 'yz'

  assert.equal(coalescer.pendingCount, 5);
  for (let i = 0; i < 5; i += 1) {
    gates[i]!.resolve();
    await waitForSentCount(i + 2);
  }
  gates[5]!.resolve();
  await settleAllMicrotasks();

  assert.deepEqual(sent, ['x', 'ab', paste1, '\x03', paste2, 'yz']);
  assert.equal(coalescer.isInFlight, false);
  assert.equal(errors.length, 0);
});

test('dispose and target-change guard drop unsent pending input without spilling across targets', async () => {
  const h1 = createHarness();
  h1.coalescer.enqueue('a');
  h1.coalescer.enqueue('b');
  h1.coalescer.enqueue('c');
  h1.coalescer.dispose();
  h1.gates[0]!.resolve();
  await h1.settleAllMicrotasks();
  assert.deepEqual(h1.sent, ['a']);
  assert.equal(h1.coalescer.pendingCount, 0);

  // Target changes while in flight: canSend() turns false before next flush.
  let active = true;
  const h2 = createHarness({ canSend: () => active });
  h2.coalescer.enqueue('x');
  h2.coalescer.enqueue('y');
  active = false;
  h2.gates[0]!.resolve();
  await h2.settleAllMicrotasks();
  assert.deepEqual(h2.sent, ['x']);
  assert.equal(h2.coalescer.pendingCount, 0);
});

test('failed batch reports onError and still drains subsequent buffered input', async () => {
  const { coalescer, sent, errors, gates, waitForSentCount, settleAllMicrotasks } = createHarness();

  coalescer.enqueue('a');
  coalescer.enqueue('bc');
  gates[0]!.reject(new Error('transient error'));
  await waitForSentCount(2);
  gates[1]!.resolve();
  await settleAllMicrotasks();

  assert.equal(errors.length, 1);
  assert.deepEqual(sent, ['a', 'bc']);
  assert.equal(coalescer.isInFlight, false);
});
