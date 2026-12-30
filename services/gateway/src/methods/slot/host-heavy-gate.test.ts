import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate as turn } from 'node:timers/promises';

import {
  acquireHostHeavyPermit,
  heavyPhases,
  MAX_CONCURRENT_HEAVY_PREPARE,
  maxConcurrentHeavyPrepare,
} from './host-heavy-gate.js';

delete process.env[MAX_CONCURRENT_HEAVY_PREPARE];

/** One queued or granted prepare; `granted` turns true once it may run. */
function prepare(
  slotId: string,
  options: {
    machine: string;
    platform?: string;
    limit?: string;
    progressMs?: number;
    failOn?: RegExp;
  },
) {
  const controller = new AbortController();
  const steps: string[] = [];
  const state = { granted: false, steps, abort: () => controller.abort() };
  const permit = acquireHostHeavyPermit({
    vars: {
      slotId,
      machine: options.machine,
      platform: options.platform ?? 'chrome-extension',
      ...(options.limit ? { machineEnv: { [MAX_CONCURRENT_HEAVY_PREPARE]: options.limit } } : {}),
    },
    phase: 'preflight',
    signal: controller.signal,
    onStep: (detail) => {
      if (options.failOn?.test(detail)) throw new Error('run is gone');
      steps.push(detail);
    },
    progressMs: options.progressMs,
  }).then((release) => {
    state.granted = true;
    return release;
  });
  return Object.assign(state, { permit });
}

test('heavy phases on one host run one at a time, whatever the platform, in arrival order, and say they wait', async () => {
  const machine = 'fifo';
  const first = prepare('ext-1', { machine });
  const second = prepare('mm-2', { machine, platform: 'android', progressMs: 5 });
  const third = prepare('mm-3', { machine, platform: 'ios' });
  const releaseFirst = await first.permit;
  await turn();
  assert.deepEqual([second.granted, third.granted], [false, false]);
  assert.deepEqual(first.steps, []);
  assert.match(
    second.steps[0]!,
    /^Waiting to run preflight on fifo .*ext-1 running preflight, limit 1, .* 1 of 1$/,
  );
  assert.match(third.steps[0]!, /queue position 2 of 2$/);
  while (second.steps.length < 2) await turn();

  releaseFirst();
  releaseFirst();
  const releaseSecond = await second.permit;
  await turn();
  assert.equal(third.granted, false, 'a repeated release frees one permit only');
  assert.match(
    second.steps.at(-1)!,
    /^Acquired fifo for preflight after \d+s; queued behind ext-1 running preflight$/,
  );
  const reported = second.steps.length;
  releaseSecond();
  (await third.permit)();
  await new Promise((resolve) => setTimeout(resolve, 15));
  assert.equal(second.steps.length, reported, 'progress stops once granted');
});

test('CLI and other-host slots are never held back', async () => {
  const machine = 'mixed';
  const release = await prepare('ext-1', { machine }).permit;
  const others = [
    prepare('core-1', { machine, platform: 'cli' }),
    prepare('mm-1', { machine: 'elsewhere', platform: 'ios' }),
  ];
  await turn();
  assert.deepEqual(
    others.map((other) => other.granted),
    [true, true],
  );
  for (const other of others) (await other.permit)();
  const queued = prepare('ext-4', { machine });
  await turn();
  assert.equal(queued.granted, false, 'their releases do not free this host');
  release();
  (await queued.permit)();
});

test('two phases of one slot each count, and one release frees only its own', async () => {
  const machine = 'same-slot';
  const releaseFirst = await prepare('ext-1', { machine, limit: '2' }).permit;
  const releaseSecond = await prepare('ext-1', { machine, limit: '2' }).permit;
  const next = prepare('ext-2', { machine, limit: '2' });
  await turn();
  assert.equal(next.granted, false);
  releaseFirst();
  const releaseNext = await next.permit;
  const last = prepare('ext-3', { machine, limit: '2' });
  await turn();
  assert.equal(last.granted, false);
  releaseSecond();
  (await last.permit)();
  releaseNext();
});

test('a prepare gives its permit back between phases, and an exempt one takes none', async () => {
  const machine = 'phases';
  const phases = (exempt: boolean) =>
    heavyPhases(
      { slotId: 'ext-1', machine, platform: 'web' },
      new AbortController().signal,
      { step: () => {} },
      exempt,
    );
  const own = phases(false);
  await own.enter('deps');
  await own.enter('deps');
  await phases(true).enter('deps');
  const other = prepare('mm-1', { machine, platform: 'ios' });
  await turn();
  assert.equal(other.granted, false);
  own.leave();
  own.leave();
  const release = await other.permit;
  const again = own.enter('preflight');
  release();
  await again;
  own.leave();
  (await prepare('mm-2', { machine, platform: 'ios' }).permit)();
});

test('a cancelled wait leaves the queue and leaks no permit', async () => {
  const machine = 'cancel';
  const holder = prepare('ext-1', { machine });
  const release = await holder.permit;
  const cancelled = prepare('ext-2', { machine });
  const next = prepare('ext-3', { machine });
  cancelled.abort();
  await assert.rejects(cancelled.permit, /Prepare cancelled/);
  await turn();
  assert.equal(next.granted, false, 'a cancelled wait frees no permit it never held');
  release();
  const releaseNext = await next.permit;
  next.abort();
  releaseNext();
  (await prepare('ext-4', { machine }).permit)();
});

test('a wait or grant whose progress step throws gives its place back', async () => {
  const machine = 'throwing';
  const release = await prepare('ext-1', { machine }).permit;
  const unqueued = prepare('ext-2', { machine, failOn: /^Waiting/ });
  await assert.rejects(unqueued.permit, /run is gone/);
  const later = prepare('ext-3', { machine, failOn: /\([1-9]\d*s\)|Acquired/, progressMs: 5 });
  const last = prepare('ext-4', { machine });
  release();
  await assert.rejects(later.permit, /run is gone/);
  (await last.permit)();
  (await prepare('ext-5', { machine }).permit)();
});

test('a cancel in the same turn as the grant still gives the permit back', async () => {
  const machine = 'same-turn';
  const release = await prepare('ext-1', { machine }).permit;
  const next = prepare('ext-2', { machine });
  release();
  next.abort();
  (await next.permit)();
  (await prepare('ext-3', { machine }).permit)();
});

test('the limit comes from the pool env, then the gateway env, and must be a positive integer', async (t) => {
  t.after(() => delete process.env[MAX_CONCURRENT_HEAVY_PREPARE]);
  assert.equal(maxConcurrentHeavyPrepare({}), 1);
  process.env[MAX_CONCURRENT_HEAVY_PREPARE] = '3';
  assert.equal(maxConcurrentHeavyPrepare({}), 3);
  assert.equal(
    maxConcurrentHeavyPrepare({ machineEnv: { [MAX_CONCURRENT_HEAVY_PREPARE]: '2' } }),
    2,
  );
  for (const bad of ['0', '-1', '1.5', '', 'many']) {
    process.env[MAX_CONCURRENT_HEAVY_PREPARE] = bad;
    assert.throws(() => maxConcurrentHeavyPrepare({}), /must be a positive integer/);
  }
  delete process.env[MAX_CONCURRENT_HEAVY_PREPARE];
  const held = ['ext-1', 'ext-2', 'ext-3'].map((id) =>
    prepare(id, { machine: 'pair', limit: '2' }),
  );
  await turn();
  assert.deepEqual(
    held.map((entry) => entry.granted),
    [true, true, false],
  );
  for (const entry of held) (await entry.permit)();
});
