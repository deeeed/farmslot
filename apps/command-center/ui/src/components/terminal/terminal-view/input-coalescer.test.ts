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

test('dispatches first idle keystroke synchronously with 0ms delay and coalesces while in flight', async () => {
  const sent: string[] = [];
  const gates = [deferred(), deferred()];
  let callIndex = 0;

  const coalescer = createTerminalInputCoalescer({
    canSend: () => true,
    send: (batch) => {
      sent.push(batch);
      return gates[callIndex++]?.promise ?? Promise.resolve();
    },
    onError: (err) => {
      throw err;
    },
  });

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
  await Promise.resolve();
  await Promise.resolve();
  assert.deepEqual(sent, ['a', 'bcdef']);
  assert.equal(coalescer.pendingCount, 0);

  gates[1]!.resolve();
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(coalescer.isInFlight, false);

  // Idle again: next keystroke sends immediately.
  coalescer.enqueue('\r');
  assert.deepEqual(sent, ['a', 'bcdef', '\r']);
});

test('respects maxCoalescedBytes without splitting oversized pastes mid-payload', async () => {
  const sent: string[] = [];
  const gate = deferred();
  const coalescer = createTerminalInputCoalescer({
    maxCoalescedBytes: 4,
    canSend: () => true,
    send: (batch) => {
      sent.push(batch);
      return sent.length === 1 ? gate.promise : Promise.resolve();
    },
    onError: (err) => {
      throw err;
    },
  });

  coalescer.enqueue('1');
  coalescer.enqueue('ab');
  coalescer.enqueue('cd'); // fits in 4 bytes -> 'abcd'
  coalescer.enqueue('e'); // exceeds 4 bytes -> starts next chunk
  coalescer.enqueue('\x1b[200~oversized-paste\x1b[201~'); // stays intact as standalone chunk

  assert.equal(coalescer.pendingCount, 3);
  gate.resolve();
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(sent, ['1', 'abcd', 'e', '\x1b[200~oversized-paste\x1b[201~']);
});

test('dispose and target-change guard drop unsent pending input without spilling across targets', async () => {
  const sent: string[] = [];
  const gate1 = deferred();
  const coalescer1 = createTerminalInputCoalescer({
    canSend: () => true,
    send: (batch) => {
      sent.push(batch);
      return gate1.promise;
    },
    onError: () => undefined,
  });

  coalescer1.enqueue('a');
  coalescer1.enqueue('b');
  coalescer1.enqueue('c');
  coalescer1.dispose();
  gate1.resolve();
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(sent, ['a']);

  // Target changes while in flight: canSend() turns false before next flush.
  let active = true;
  const gate2 = deferred();
  const sent2: string[] = [];
  const coalescer2 = createTerminalInputCoalescer({
    canSend: () => active,
    send: (batch) => {
      sent2.push(batch);
      return gate2.promise;
    },
    onError: () => undefined,
  });
  coalescer2.enqueue('x');
  coalescer2.enqueue('y');
  active = false;
  gate2.resolve();
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(sent2, ['x']);
});

test('failed batch reports onError and still drains subsequent buffered input', async () => {
  const sent: string[] = [];
  const errors: unknown[] = [];
  const gate = deferred();

  const coalescer = createTerminalInputCoalescer({
    canSend: () => true,
    send: (batch) => {
      sent.push(batch);
      return sent.length === 1 ? gate.promise : Promise.resolve();
    },
    onError: (err) => errors.push(err),
  });

  coalescer.enqueue('a');
  coalescer.enqueue('bc');
  gate.reject(new Error('transient error'));
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(errors.length, 1);
  assert.deepEqual(sent, ['a', 'bc']);
});
