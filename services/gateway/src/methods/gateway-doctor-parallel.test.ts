import assert from 'node:assert/strict';
import test from 'node:test';

import { mapWithConcurrency } from '../core/concurrency.js';

import { DOCTOR_HOST_CONCURRENCY } from './gateway-doctor.js';

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

test('mapWithConcurrency runs up to concurrency limit simultaneously, preserves input order, and isolates rejections', async () => {
  const items = [0, 1, 2, 3, 4, 5];
  const gates = items.map(() => deferred<number>());
  const started: number[] = [];
  let inFlight = 0;
  let maxInFlight = 0;

  const run = mapWithConcurrency(items, 3, async (item) => {
    started.push(item);
    inFlight++;
    maxInFlight = Math.max(maxInFlight, inFlight);
    try {
      return await gates[item]!.promise;
    } finally {
      inFlight--;
    }
  });

  // Wait a microtask turn: exactly 3 workers must be in flight before any gate settles.
  await Promise.resolve();
  assert.deepEqual(started, [0, 1, 2]);
  assert.equal(inFlight, 3);
  assert.equal(maxInFlight, 3);

  // Settle in reverse order and inject a rejection to verify ordering + error isolation.
  gates[2]!.reject(new Error('host-2 timeout'));
  gates[1]!.resolve(10);
  gates[0]!.resolve(0);

  // Let next wave start.
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(started, [0, 1, 2, 3, 4, 5]);
  assert.equal(maxInFlight, 3);

  gates[5]!.resolve(50);
  gates[4]!.reject(new Error('host-4 unreachable'));
  gates[3]!.resolve(30);

  const settled = await run;
  assert.equal(settled.length, items.length);
  assert.deepEqual(
    settled.map((r) => (r.status === 'fulfilled' ? r.value : (r.reason as Error).message)),
    [0, 10, 'host-2 timeout', 30, 'host-4 unreachable', 50],
  );
});

test('mapWithConcurrency handles empty input and clamps concurrency safely', async () => {
  assert.equal(DOCTOR_HOST_CONCURRENCY, 4);
  assert.deepEqual(await mapWithConcurrency([], 4, async () => 1), []);
  const results = await mapWithConcurrency(['a', 'b'], 0, async (value) => value.toUpperCase());
  assert.deepEqual(results, [
    { status: 'fulfilled', value: 'A' },
    { status: 'fulfilled', value: 'B' },
  ]);
});
