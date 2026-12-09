import assert from 'node:assert/strict';
import { beforeEach, mock, test } from 'node:test';

import {
  NATIVE_HOST_VERSION_SKEW,
  nativeHostUnavailableError,
} from '@farmslot/agent-runtime/native/host-unavailable';
import { Methods } from '@farmslot/protocol';

const node = await import('./node.js');
const calls: Array<{ method: string; executionNodeId: unknown }> = [];
/** Each queued reply is one probe: an error for a host that never answered, or ready. */
let replies: Array<Error | 'ready'> = [];
mock.module('./node.js', {
  namedExports: {
    ...node,
    routeNativeExecution: async (
      _owner: string,
      method: string,
      params?: Record<string, unknown>,
    ) => {
      calls.push({ method, executionNodeId: params?.executionNodeId });
      const reply = replies.shift() ?? 'ready';
      if (reply !== 'ready') throw reply;
      return { sessions: [] };
    },
  },
});
const {
  formatNativeHostSkewWaitDetail,
  NATIVE_HOST_SKEW_BACKOFF_MS,
  NATIVE_HOST_SKEW_WAIT_MS,
  NATIVE_HOST_WAIT_MS,
  resolveNativeHostSkewWaitBudgetMs,
  retryOnNativeHostVersionSkew,
  waitForNativeHostReady,
} = await import('./host-wait.js');
const unavailable = () => nativeHostUnavailableError('/root/host.log');
let clock = 0;
const slept: number[] = [];
const wait = (extra: Partial<Parameters<typeof waitForNativeHostReady>[0]> = {}) =>
  waitForNativeHostReady({
    owner: 'owner',
    executionNodeId: 'macpro',
    now: () => clock,
    sleep: async (ms: number) => {
      slept.push(ms);
      clock += ms;
    },
    ...extra,
  });
beforeEach(() => {
  calls.length = 0;
  slept.length = 0;
  replies = [];
  clock = 0;
});

test('a host that comes back during the wait is launched on, not refused', async () => {
  replies = [unavailable(), unavailable(), 'ready'];
  const result = await wait();
  assert.equal(result.probes, 3);
  assert.equal(result.waitedMs, 2_000, 'the two sleeps between probes');
  assert.deepEqual(
    calls.map((call) => call.method),
    [Methods.NATIVE_SESSION_LIST, Methods.NATIVE_SESSION_LIST, Methods.NATIVE_SESSION_LIST],
  );
  assert.equal(calls[0].executionNodeId, 'macpro', 'the probe reads the node that is restarting');
});

test('a host that never comes back refuses with the wait named', async () => {
  replies = Array.from({ length: 200 }, unavailable);
  await assert.rejects(wait(), (error: Error) => {
    assert.match(error.message, /No command was retried\./, 'the original refusal is kept');
    assert.match(error.message, /host on macpro stayed unavailable: waited 120 s of 120 s/);
    return true;
  });
  assert.equal(clock, NATIVE_HOST_WAIT_MS, 'the wait is bounded by its own ceiling');
});

test('a budget shorter than the ceiling bounds the wait and names its own length', async () => {
  replies = Array.from({ length: 200 }, unavailable);
  await assert.rejects(wait({ budgetMs: 10_000 }), /stayed unavailable: waited 10 s of 10 s/);
  assert.equal(clock, 10_000);
  assert.equal(slept.length, 10, 'one probe a second inside the budget');
});

test('no budget left refuses after one probe and says it did not wait', async () => {
  replies = Array.from({ length: 200 }, unavailable);
  await assert.rejects(
    wait({ budgetMs: 0 }),
    /stayed unavailable: the step had no budget left to wait for it/,
  );
  assert.equal(calls.length, 1, 'the host is still asked once');
  assert.deepEqual(slept, [], 'and nothing is spent waiting');
});

test('a failure other than a host that never answered is not waited out', async () => {
  const transport = Object.assign(
    new Error('Native execution node is unavailable for this owner'),
    {
      code: 'NATIVE_SESSION_ERROR',
    },
  );
  replies = [transport];
  await assert.rejects(wait(), /unavailable for this owner/);
  assert.equal(calls.length, 1);
  assert.deepEqual(slept, []);
});

test('work that is gone ends the wait instead of holding its slot', async () => {
  replies = [unavailable(), unavailable(), 'ready'];
  let probes = 0;
  await assert.rejects(
    wait({
      assertCurrent: async () => {
        if (probes++ === 1) throw new Error('Native worker slot ownership changed');
      },
    }),
    /slot ownership changed/,
  );
  assert.equal(calls.length, 1, 'the wait stops before probing again');
  assert.equal(clock, 1_000, 'and it spends nothing more');
});

const skewError = (busy = '02254faf-1111-2222-3333-444444444444 (running)') =>
  Object.assign(
    new Error(
      `Native host runtime version skew: node 0.53.0 (build new123), host 0.53.0 (build old456). Existing sessions remain available; new launches fail until the host is refreshed. Busy: ${busy}.`,
    ),
    { code: NATIVE_HOST_VERSION_SKEW },
  );

test('retryOnNativeHostVersionSkew retries with stepped backoff and succeeds once skew clears', async () => {
  let attempts = 0;
  let admissionChecks = 0;
  const details: string[] = [];
  const result = await retryOnNativeHostVersionSkew({
    executionNodeId: 'worker-node',
    budgetMs: 60_000,
    now: () => clock,
    sleep: async (ms: number) => {
      slept.push(ms);
      clock += ms;
    },
    assertCurrent: () => {
      admissionChecks += 1;
    },
    onWait: (progress) => {
      details.push(formatNativeHostSkewWaitDetail(progress));
    },
    operation: async () => {
      attempts += 1;
      if (attempts <= 3) throw skewError();
      return 'launched';
    },
  });
  assert.equal(result, 'launched');
  assert.equal(attempts, 4);
  assert.equal(admissionChecks, 3, 'full admission runs before every retry (attempts >= 2)');
  assert.deepEqual(slept, [
    NATIVE_HOST_SKEW_BACKOFF_MS[0],
    NATIVE_HOST_SKEW_BACKOFF_MS[1],
    NATIVE_HOST_SKEW_BACKOFF_MS[2],
  ]);
  assert.equal(details.length, 3);
  assert.match(details[0]!, /Waiting for native host refresh on worker-node \(0s\/60s\)/);
  assert.match(details[0]!, /02254faf-1111-2222-3333-444444444444 \(running\)/);
});

test('retryOnNativeHostVersionSkew times out with actionable NATIVE_HOST_VERSION_SKEW error', async () => {
  let attempts = 0;
  await assert.rejects(
    retryOnNativeHostVersionSkew({
      executionNodeId: 'worker-node',
      budgetMs: 10_000,
      backoffMs: [2_000, 4_000, 8_000],
      now: () => clock,
      sleep: async (ms: number) => {
        slept.push(ms);
        clock += ms;
      },
      operation: async () => {
        attempts += 1;
        throw skewError();
      },
    }),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.equal((error as { code?: string }).code, NATIVE_HOST_VERSION_SKEW);
      assert.match(
        error.message,
        /Native host on worker-node remained on an older runtime after waiting 10 s of 10 s \(4 attempts\)/,
      );
      assert.doesNotMatch(error.message, /unconfirmed/i);
      return true;
    },
  );
  assert.equal(attempts, 4);
  assert.deepEqual(slept, [2_000, 4_000, 4_000]);
  assert.equal(clock, 10_000);
});

test('retryOnNativeHostVersionSkew with zero budget refuses immediately without sleeping', async () => {
  await assert.rejects(
    retryOnNativeHostVersionSkew({
      executionNodeId: 'worker-node',
      budgetMs: 0,
      now: () => clock,
      sleep: async (ms: number) => {
        slept.push(ms);
        clock += ms;
      },
      operation: async () => {
        throw skewError();
      },
    }),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.equal((error as { code?: string }).code, NATIVE_HOST_VERSION_SKEW);
      assert.match(error.message, /skew wait budget is 0 s/);
      return true;
    },
  );
  assert.deepEqual(slept, []);
});

test('retryOnNativeHostVersionSkew exits immediately on AbortSignal without leaking timers', async () => {
  // 1. Pre-aborted signal never invokes operation or creates timers.
  const preAborted = new AbortController();
  preAborted.abort(new Error('run cancelled before wait'));
  let preAbortedAttempts = 0;
  await assert.rejects(
    retryOnNativeHostVersionSkew({
      executionNodeId: 'worker-node',
      budgetMs: 60_000,
      signal: preAborted.signal,
      operation: async () => {
        preAbortedAttempts += 1;
        return 'never';
      },
    }),
    /run cancelled before wait/,
  );
  assert.equal(preAbortedAttempts, 0);

  // 2. Mid-sleep abort cancels the active timer immediately and leaves zero active timers.
  const controller = new AbortController();
  const activeTimers = new Set<ReturnType<typeof setTimeout>>();
  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;
  globalThis.setTimeout = ((...args: Parameters<typeof setTimeout>) => {
    const handle = realSetTimeout(...args);
    activeTimers.add(handle);
    return handle;
  }) as typeof setTimeout;
  globalThis.clearTimeout = ((handle: ReturnType<typeof setTimeout>) => {
    activeTimers.delete(handle);
    return realClearTimeout(handle);
  }) as typeof clearTimeout;
  try {
    const startedAt = Date.now();
    await assert.rejects(
      retryOnNativeHostVersionSkew({
        executionNodeId: 'worker-node',
        budgetMs: 60_000,
        backoffMs: [30_000],
        signal: controller.signal,
        onWait: () => {
          realSetTimeout(() => controller.abort(new Error('run cancelled mid-wait')), 10);
        },
        operation: async () => {
          throw skewError();
        },
      }),
      /run cancelled mid-wait/,
    );
    const elapsedMs = Date.now() - startedAt;
    assert.ok(elapsedMs < 2_000, `expected immediate abort exit, took ${elapsedMs}ms`);
    assert.equal(activeTimers.size, 0, 'abort must clear all pending wait timers');
  } finally {
    globalThis.setTimeout = realSetTimeout;
    globalThis.clearTimeout = realClearTimeout;
  }
});

test('retryOnNativeHostVersionSkew propagates non-skew errors immediately without waiting', async () => {
  let attempts = 0;
  await assert.rejects(
    retryOnNativeHostVersionSkew({
      executionNodeId: 'worker-node',
      budgetMs: 60_000,
      now: () => clock,
      sleep: async (ms: number) => {
        slept.push(ms);
        clock += ms;
      },
      operation: async () => {
        attempts += 1;
        throw new Error('Native worker reservation belongs to another execution context');
      },
    }),
    /belongs to another execution context/,
  );
  assert.equal(attempts, 1);
  assert.deepEqual(slept, []);
});

test('resolveNativeHostSkewWaitBudgetMs honors explicit budget, env override, and default', () => {
  assert.equal(resolveNativeHostSkewWaitBudgetMs(undefined, {}), NATIVE_HOST_SKEW_WAIT_MS);
  assert.equal(
    resolveNativeHostSkewWaitBudgetMs(undefined, { FARMSLOT_NATIVE_HOST_SKEW_WAIT_MS: '45000' }),
    45_000,
  );
  assert.equal(
    resolveNativeHostSkewWaitBudgetMs(undefined, { FARMSLOT_NATIVE_HOST_SKEW_WAIT_MS: 'invalid' }),
    NATIVE_HOST_SKEW_WAIT_MS,
  );
  assert.equal(
    resolveNativeHostSkewWaitBudgetMs(5_000, { FARMSLOT_NATIVE_HOST_SKEW_WAIT_MS: '45000' }),
    5_000,
  );
});

test('retryOnNativeHostVersionSkew re-checks abort and deadline after awaited retry admission', async () => {
  // 1. Signal aborted while assertCurrent is awaiting must not invoke operation again.
  const controller = new AbortController();
  let attempts = 0;
  await assert.rejects(
    retryOnNativeHostVersionSkew({
      executionNodeId: 'worker-node',
      budgetMs: 60_000,
      signal: controller.signal,
      now: () => clock,
      sleep: async (ms: number) => {
        clock += ms;
      },
      assertCurrent: async () => {
        controller.abort(new Error('aborted during admission'));
      },
      operation: async () => {
        attempts += 1;
        throw skewError();
      },
    }),
    /aborted during admission/,
  );
  assert.equal(attempts, 1, 'operation must not run after abort during retry admission');

  // 2. Retry admission that overruns past deadline must timeout without another mutation.
  clock = 0;
  let deadlineAttempts = 0;
  await assert.rejects(
    retryOnNativeHostVersionSkew({
      executionNodeId: 'worker-node',
      budgetMs: 5_000,
      backoffMs: [2_000],
      now: () => clock,
      sleep: async (ms: number) => {
        clock += ms;
      },
      assertCurrent: async () => {
        clock += 4_000;
      },
      operation: async () => {
        deadlineAttempts += 1;
        throw skewError();
      },
    }),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.equal((error as { code?: string }).code, NATIVE_HOST_VERSION_SKEW);
      assert.match(error.message, /remained on an older runtime/);
      return true;
    },
  );
  assert.equal(deadlineAttempts, 1, 'operation must not run once retry admission passes deadline');
});
