import assert from 'node:assert/strict';
import test from 'node:test';

import { parsePrepareSentinel } from './prepare-command.js';
import { recoverPrepareSentinel } from './prepare-sentinel-recovery.js';

const NONCE = 'abc123def456';

test('recoverPrepareSentinel recovers exit 0 after transient node-link poll timeouts exceed 6s', async () => {
  let clock = 0;
  let calls = 0;
  const code = await recoverPrepareSentinel({
    now: () => clock,
    sleep: async (ms) => {
      clock += ms;
    },
    pollTimeoutMs: 5_000,
    missingTimeoutMs: 6_000,
    unreachableTimeoutMs: 30_000,
    retryIntervalMs: 500,
    readSentinel: async (timeoutMs) => {
      assert.equal(timeoutMs, 5_000);
      calls += 1;
      if (calls <= 2) {
        // Two 5s admission timeouts = 10s elapsed (> 6s old deadline).
        clock += 5_000;
        return null;
      }
      return { stdout: `0 ${NONCE}\n`, stderr: '', exitCode: 0 };
    },
    parseSentinel: (stdout) => parsePrepareSentinel(stdout, NONCE),
  });

  assert.equal(code, 0);
  assert.equal(calls, 3);
});

test('recoverPrepareSentinel returns 1 after 6s of readable missing-sentinel polls', async () => {
  let clock = 0;
  let calls = 0;
  const code = await recoverPrepareSentinel({
    now: () => clock,
    sleep: async (ms) => {
      clock += ms;
    },
    missingTimeoutMs: 6_000,
    unreachableTimeoutMs: 30_000,
    retryIntervalMs: 500,
    readSentinel: async () => {
      calls += 1;
      return { stdout: '', stderr: '', exitCode: 1 };
    },
    parseSentinel: (stdout) => parsePrepareSentinel(stdout, NONCE),
  });

  assert.equal(code, 1);
  assert.ok(clock >= 6_000 && clock < 10_000, `expected ~6s missing window, got ${clock}ms`);
  assert.ok(calls >= 12);
});

test('recoverPrepareSentinel bounds unreachable poll failures at unreachableTimeoutMs', async () => {
  let clock = 0;
  const code = await recoverPrepareSentinel({
    now: () => clock,
    sleep: async (ms) => {
      clock += ms;
    },
    pollTimeoutMs: 5_000,
    missingTimeoutMs: 6_000,
    unreachableTimeoutMs: 15_000,
    retryIntervalMs: 500,
    readSentinel: async () => {
      clock += 5_000;
      return null;
    },
    parseSentinel: (stdout) => parsePrepareSentinel(stdout, NONCE),
  });

  assert.equal(code, 1);
  assert.ok(clock >= 15_000 && clock <= 20_000, `expected bounded unreachable cap, got ${clock}ms`);
});

test('recoverPrepareSentinel treats executor timeout exit 124 as unavailable rather than a missing file', async () => {
  let clock = 0;
  let calls = 0;
  const code = await recoverPrepareSentinel({
    now: () => clock,
    sleep: async (ms) => {
      clock += ms;
    },
    pollTimeoutMs: 5_000,
    missingTimeoutMs: 6_000,
    unreachableTimeoutMs: 30_000,
    retryIntervalMs: 500,
    readSentinel: async () => {
      calls += 1;
      if (calls <= 2) {
        clock += 5_000;
        return { stdout: '', stderr: 'timed out', exitCode: 124 };
      }
      return { stdout: `0 ${NONCE}\n`, stderr: '', exitCode: 0 };
    },
    parseSentinel: (stdout) => parsePrepareSentinel(stdout, NONCE),
  });

  assert.equal(code, 0);
  assert.equal(calls, 3);
});

test('recoverPrepareSentinel clamps per-poll timeout to remaining unreachable budget', async () => {
  let clock = 0;
  const seenTimeouts: number[] = [];
  const code = await recoverPrepareSentinel({
    now: () => clock,
    sleep: async (ms) => {
      clock += ms;
    },
    pollTimeoutMs: 5_000,
    missingTimeoutMs: 6_000,
    unreachableTimeoutMs: 8_000,
    retryIntervalMs: 500,
    readSentinel: async (timeoutMs) => {
      seenTimeouts.push(timeoutMs);
      clock += timeoutMs;
      return null;
    },
    parseSentinel: (stdout) => parsePrepareSentinel(stdout, NONCE),
  });

  assert.equal(code, 1);
  assert.deepEqual(seenTimeouts, [5_000, 2_500]);
});

test('recoverPrepareSentinel returns 130 when aborted', async () => {
  const controller = new AbortController();
  controller.abort();
  const code = await recoverPrepareSentinel({
    signal: controller.signal,
    readSentinel: async () => assert.fail('must not poll after abort'),
    parseSentinel: (stdout) => parsePrepareSentinel(stdout, NONCE),
  });
  assert.equal(code, 130);
});
