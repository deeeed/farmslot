import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate as turn } from 'node:timers/promises';

import {
  acquireBrowserPreparePermit,
  MAX_CONCURRENT_BROWSER_PREPARE,
  maxConcurrentBrowserPrepare,
} from './browser-prepare-gate.js';

delete process.env[MAX_CONCURRENT_BROWSER_PREPARE];

/** One queued or granted prepare; `granted` turns true once it may run. */
function prepare(
  slotId: string,
  options: {
    machine: string;
    platform?: string;
    limit?: string;
    bindOnly?: boolean;
    progressMs?: number;
    failOn?: RegExp;
  },
) {
  const controller = new AbortController();
  const steps: string[] = [];
  const state = { granted: false, steps, abort: () => controller.abort() };
  const permit = acquireBrowserPreparePermit({
    vars: {
      slotId,
      machine: options.machine,
      platform: options.platform ?? 'chrome-extension',
      ...(options.limit ? { machineEnv: { [MAX_CONCURRENT_BROWSER_PREPARE]: options.limit } } : {}),
    },
    params: options.bindOnly ? { bindRunId: 'run', bindOnly: true } : {},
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

test('browser prepares on one host run one at a time, in arrival order, and say they wait', async () => {
  const machine = 'fifo';
  const first = prepare('ext-1', { machine });
  const second = prepare('ext-2', { machine, platform: 'web', progressMs: 5 });
  const third = prepare('ext-3', { machine });
  const releaseFirst = await first.permit;
  await turn();
  assert.deepEqual([second.granted, third.granted], [false, false]);
  assert.deepEqual(first.steps, []);
  assert.match(second.steps[0]!, /Waiting .* on fifo .*ext-1 preparing, limit 1, .* 1 of 1$/);
  assert.match(third.steps[0]!, /queue position 2 of 2$/);
  while (second.steps.length < 2) await turn();

  releaseFirst();
  releaseFirst();
  const releaseSecond = await second.permit;
  await turn();
  assert.equal(third.granted, false, 'a repeated release frees one permit only');
  assert.match(second.steps.at(-1)!, /permit acquired on fifo/);
  const reported = second.steps.length;
  releaseSecond();
  (await third.permit)();
  await new Promise((resolve) => setTimeout(resolve, 15));
  assert.equal(second.steps.length, reported, 'progress stops once granted');
});

test('mobile, CLI, other-host and bind-only prepares are never held back', async () => {
  const machine = 'mixed';
  const holder = prepare('ext-1', { machine });
  const release = await holder.permit;
  const others = [
    prepare('mm-1', { machine, platform: 'ios' }),
    prepare('mm-2', { machine, platform: 'android' }),
    prepare('core-1', { machine, platform: 'cli' }),
    prepare('ext-2', { machine, bindOnly: true }),
    prepare('ext-3', { machine: 'elsewhere' }),
  ];
  await turn();
  assert.deepEqual(
    others.map((other) => other.granted),
    others.map(() => true),
  );
  for (const other of others) (await other.permit)();
  const queued = prepare('ext-4', { machine });
  await turn();
  assert.equal(queued.granted, false, 'their releases do not free the browser permit');
  release();
  (await queued.permit)();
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
  const later = prepare('ext-3', { machine, failOn: /\([1-9]\d*s\)|acquired/, progressMs: 5 });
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
  t.after(() => delete process.env[MAX_CONCURRENT_BROWSER_PREPARE]);
  assert.equal(maxConcurrentBrowserPrepare({}), 1);
  process.env[MAX_CONCURRENT_BROWSER_PREPARE] = '3';
  assert.equal(maxConcurrentBrowserPrepare({}), 3);
  assert.equal(
    maxConcurrentBrowserPrepare({ machineEnv: { [MAX_CONCURRENT_BROWSER_PREPARE]: '2' } }),
    2,
  );
  for (const bad of ['0', '-1', '1.5', '', 'many']) {
    process.env[MAX_CONCURRENT_BROWSER_PREPARE] = bad;
    assert.throws(() => maxConcurrentBrowserPrepare({}), /must be a positive integer/);
  }
  delete process.env[MAX_CONCURRENT_BROWSER_PREPARE];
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
