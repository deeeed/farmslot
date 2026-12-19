import assert from 'node:assert/strict';
import os from 'node:os';
import { mock, test } from 'node:test';

import type { ExecResult } from '@farmslot/protocol';

// Real exports spread in, so every other importer of the module still loads.
const realExec = await import('../core/exec.js');
const calls: string[][] = [];
let reply: (argv: string[]) => Promise<ExecResult> = async () => ({
  stdout: '',
  stderr: 'probe unavailable',
  exitCode: 1,
});
mock.module('../core/exec.js', {
  namedExports: {
    ...realExec,
    execFileArgv: (argv: string[]) => {
      calls.push(argv);
      return reply(argv);
    },
  },
});
let collections = 0;
let tcpGate: Promise<void> = Promise.resolve();
const realTcp = await import('@farmslot/protocol/node/tcp-metrics');
mock.module('@farmslot/protocol/node/tcp-metrics', {
  namedExports: {
    ...realTcp,
    // Runs once per collection on every platform, unlike the darwin-only exec probes.
    collectTcpMetrics: async () => {
      collections += 1;
      await tcpGate;
      return {
        severity: 'unknown',
        error: 'fixture unavailable',
        collectedAt: '2024-01-01T00:00:00Z',
      };
    },
  },
});
const { collectLocalMetrics, startLocalCollection, stopLocalCollection } =
  await import('./node-health.js');

test('failed host probes fall back to documented defaults without blocking', async () => {
  calls.length = 0;
  const metrics = await collectLocalMetrics();
  // Disk is a statfs read, not a probe: a failing exec leaves it intact.
  assert.ok(!calls.some((argv) => argv[0] === 'df'), 'disk never shells out to df');
  assert.ok((metrics.diskFreeBytes ?? 0) > 0 && (metrics.diskTotalBytes ?? 0) > 0);
  assert.ok(metrics.diskPercent > 0 && metrics.diskPercent <= 100);
  if (process.platform === 'darwin') assert.equal(metrics.thermalPressure, undefined);
  const expected = Math.round(((os.totalmem() - os.freemem()) / os.totalmem()) * 100);
  assert.ok(Math.abs(metrics.memoryPercent - expected) <= 2, 'memory falls back to os.freemem');
  assert.ok(
    calls.every((argv) => !argv.some((arg) => arg.includes('|') || arg.includes(' '))),
    'probes run as argv, never through a shell',
  );
});

test('a slow collection is not stacked behind by the next tick', async (t) => {
  collections = 0;
  let release!: () => void;
  tcpGate = new Promise<void>((resolve) => (release = resolve));
  t.after(() => {
    stopLocalCollection();
    release();
    tcpGate = Promise.resolve();
  });
  startLocalCollection('local-test', 10);
  // Poll for the first tick with a ceiling instead of assuming when it lands.
  const deadline = Date.now() + 2_000;
  while (collections === 0 && Date.now() < deadline)
    await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(collections, 1, 'the first tick started a collection');
  // Several more 10 ms ticks pass while that collection is still pending.
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(collections, 1, 'later ticks waited for the pending collection');
});
