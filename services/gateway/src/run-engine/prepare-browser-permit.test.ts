import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { mock, test } from 'node:test';

import '../core/hermetic-git.test-support.js';
import '../core/private-pool.test-support.js';

import { poolDirectory } from '../core/config.js';

// Real slot.prepare over real checkouts and pool slots. Each admitted prepare stops where it would
// take the slot's sentinel until the test fails it, so the test decides when a prepare ends.
const running = new Map<string, (error: Error) => void>();
const realSentinel = await import('../methods/slot/prepare-sentinel.js');
mock.module('../methods/slot/prepare-sentinel.js', {
  namedExports: {
    ...realSentinel,
    acquirePrepareSentinel: (vars: { slotId: string }) =>
      new Promise<never>((_resolve, reject) => running.set(vars.slotId, reject)),
  },
});
const { slotPrepare } = await import('../methods/slot.js');

const until = async (what: string, ready: () => boolean) => {
  for (const end = Date.now() + 10_000; !ready(); ) {
    if (Date.now() > end) assert.fail(`timed out waiting until ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
};

test('slot.prepare holds the browser permit until it ends, however it ends', async (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'farmslot-prepare-permit-'));
  const pool = path.join(poolDirectory(), `permit-${process.pid}.json`);
  t.after(() => {
    rmSync(pool, { force: true });
    rmSync(root, { recursive: true, force: true });
  });
  const slot = (id: string, platform: string) => {
    const repo = path.join(root, id);
    mkdirSync(repo);
    execFileSync('git', ['init', '-q', '-b', 'main', repo]);
    return { id, platform, repo, session: id, enabled: true, mode: 'dispatch' };
  };
  writeFileSync(
    pool,
    JSON.stringify({
      machine: os.hostname(),
      project: 'permit-fixture',
      platform: 'cli',
      host: 'localhost',
      slots: [
        slot('permit-ext-1', 'chrome-extension'),
        slot('permit-ext-2', 'chrome-extension'),
        slot('permit-ext-3', 'web'),
        slot('permit-mm-1', 'ios'),
      ],
    }),
  );
  const start = (slotId: string) => {
    const controller = new AbortController();
    const steps: string[] = [];
    const done = slotPrepare(
      { slotId },
      (event, payload) => {
        if (event === 'slot.prepare.step') steps.push(JSON.stringify(payload));
      },
      controller.signal,
    ).then(
      () => 'prepared',
      (error: Error) => error.message,
    );
    return { steps, done, abort: () => controller.abort() };
  };

  const first = start('permit-ext-1');
  await until('the first prepare runs', () => running.has('permit-ext-1'));
  const second = start('permit-ext-2');
  await until('the second prepare queues', () => second.steps.length > 0);
  assert.match(second.steps[0]!, /browser-permit.*permit-ext-1 preparing, limit 1/);
  const third = start('permit-ext-3');
  await until('the third prepare queues', () => third.steps.length > 0);
  const mobile = start('permit-mm-1');
  await until('the mobile prepare runs beside it', () => running.has('permit-mm-1'));

  second.abort();
  assert.match(await second.done, /Prepare cancelled/);
  assert.equal(running.has('permit-ext-2'), false);
  assert.equal(running.has('permit-ext-3'), false);

  running.get('permit-ext-1')!(new Error('build failed'));
  assert.match(await first.done, /build failed/);
  await until('the failed prepare hands its permit on', () => running.has('permit-ext-3'));
  running.get('permit-ext-3')!(new Error('stop'));
  running.get('permit-mm-1')!(new Error('stop'));
  await Promise.all([third.done, mobile.done]);
});
