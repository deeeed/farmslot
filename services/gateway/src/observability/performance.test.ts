import assert from 'node:assert/strict';
import test from 'node:test';

import { PerformanceRecorder } from '@farmslot/protocol/performance';

import {
  gatewayPerformance,
  LARGE_RPC_RESPONSE_BYTES_THRESHOLD,
  LARGE_RPC_RESPONSE_WARN_INTERVAL_MS,
  measureGatewayRequest,
  measureManagedOperation,
  recordGatewayBroadcast,
  recordGatewayResponse,
  recordHostOperationExec,
  registerHostOperations,
  resetLargeResponseWarningStateForTests,
  startPerformanceSampling,
  withHostOperation,
} from './performance.js';

test('new methods inherit dispatch, response bytes and concurrent process attribution', async () => {
  const method = 'new.registered.method';
  const metrics = new PerformanceRecorder('gateway', { methods: new Set([method]) });
  const result = await measureGatewayRequest(
    method,
    async () => {
      await Promise.all([
        measureManagedOperation('exec', 'git', async () => 42),
        measureManagedOperation('node', 'node', async () => 43),
      ]);
      recordGatewayResponse(123, true);
      return 17;
    },
    metrics,
  );
  assert.equal(result, 17);
  const s = metrics.snapshot();
  assert.equal(s.histograms.find((r) => r.name === 'farmslot_rpc_duration_seconds')?.count, 1);
  assert.equal(s.histograms.find((r) => r.name === 'farmslot_rpc_response_bytes')?.sum, 123);
  assert.equal(s.counters.find((r) => r.name === 'farmslot_exec_calls_total')?.value, 1);
  assert.equal(s.counters.find((r) => r.name === 'farmslot_node_calls_total')?.value, 1);
  assert.ok(s.counters.every((r) => r.labels.method === method));
});
test('dispatch preserves failures and isolates concurrent methods', async () => {
  const metrics = new PerformanceRecorder('gateway', { methods: new Set(['one', 'two']) });
  const error = new Error('original');
  await Promise.all([
    assert.rejects(
      measureGatewayRequest(
        'one',
        async () => {
          await measureManagedOperation('exec', 'git', async () => 0);
          throw error;
        },
        metrics,
      ),
      (e) => e === error,
    ),
    measureGatewayRequest(
      'two',
      async () => {
        recordGatewayResponse(64, true);
      },
      metrics,
    ),
  ]);
  assert.equal(
    metrics.snapshot().counters.find((r) => r.name === 'farmslot_rpc_errors_total')?.labels.method,
    'one',
  );
  assert.equal(
    metrics.snapshot().counters.find((r) => r.name === 'farmslot_exec_calls_total')?.labels.method,
    'one',
  );
});

test('detached execution and node wait remain outside a completed request costs', async () => {
  const metrics = new PerformanceRecorder('gateway', { methods: new Set(['foreground']) });
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const detached: Promise<void>[] = [];
  await measureGatewayRequest(
    'foreground',
    async () => {
      detached.push(measureManagedOperation('exec', 'git', () => gate));
      detached.push(measureManagedOperation('wait', 'node', () => gate));
    },
    metrics,
  );
  release();
  await Promise.all(detached);
  const rows = metrics.snapshot().counters;
  assert.equal(
    rows.find((row) => row.name === 'farmslot_exec_seconds_total')?.labels.method,
    '_background',
  );
  assert.equal(
    rows.find((row) => row.name === 'farmslot_node_wait_seconds_total')?.labels.method,
    '_background',
  );
});

test('commands a host service starts outside a request are counted under its operation', async () => {
  const execCalls = (method: string, kind: string) =>
    gatewayPerformance
      .snapshot()
      .counters.find(
        (row) =>
          row.name === 'farmslot_exec_calls_total' &&
          row.labels.method === method &&
          row.labels.kind === kind,
      )?.value ?? 0;
  registerHostOperations(['fixture.read']);

  await withHostOperation('fixture.read', () =>
    measureManagedOperation('exec', 'git', async () => {}),
  );
  assert.equal(execCalls('host:fixture.read', 'git'), 1);

  // Inside a request the command stays the request's cost.
  const metrics = new PerformanceRecorder('gateway', { methods: new Set(['foreground']) });
  await measureGatewayRequest(
    'foreground',
    () =>
      withHostOperation('fixture.read', () =>
        measureManagedOperation('exec', 'git', async () => {}),
      ),
    metrics,
  );
  assert.equal(
    metrics.snapshot().counters.find((row) => row.name === 'farmslot_exec_calls_total')?.labels
      .method,
    'foreground',
  );
  assert.equal(execCalls('host:fixture.read', 'git'), 1);

  // An operation nobody registered reads as unknown, like an unknown RPC method.
  const unknownBefore = execCalls('_unknown', 'shell');
  await withHostOperation('fixture.unregistered', () =>
    measureManagedOperation('exec', 'shell', async () => {}),
  );
  assert.equal(execCalls('_unknown', 'shell'), unknownBefore + 1);

  // Commands another process ran for an operation are added under the same label.
  recordHostOperationExec('fixture.read', { git: { calls: 3, seconds: 1.5 } });
  assert.equal(execCalls('host:fixture.read', 'git'), 4);
});

test('overlapping background requests keep separate execution tallies', async () => {
  const { withExecutionTally } = await import('./performance.js');
  const first: import('./performance.js').ExecTally = {};
  const second: import('./performance.js').ExecTally = {};
  let finish: () => void = () => assert.fail('missing execution gate');
  const gate = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const pending = withExecutionTally(first, () =>
    measureManagedOperation('exec', 'shell', () => gate),
  );
  await withExecutionTally(second, () =>
    measureManagedOperation('exec', 'git', async () => undefined),
  );
  finish();
  await pending;
  assert.equal(first.shell?.calls, 1);
  assert.equal(first.git, undefined);
  assert.equal(second.git?.calls, 1);
  assert.equal(second.shell, undefined);
});

test('a nested execution tally keeps its own counts and adds them to the outer one', async () => {
  const { withExecutionTally } = await import('./performance.js');
  const outer: import('./performance.js').ExecTally = {};
  const inner: import('./performance.js').ExecTally = {};
  await withExecutionTally(outer, async () => {
    await measureManagedOperation('exec', 'git', async () => undefined);
    await withExecutionTally(inner, () =>
      measureManagedOperation('exec', 'shell', async () => undefined),
    );
  });
  assert.equal(inner.shell?.calls, 1);
  assert.equal(inner.git, undefined);
  // Before, the inner tally shadowed the outer one and the outer lost the shell call.
  assert.equal(outer.shell?.calls, 1);
  assert.equal(outer.git?.calls, 1);
});

test('a background IPC reply retains its initiating request attribution', async () => {
  const { captureHostOperationExec } = await import('./performance.js');
  const metrics = new PerformanceRecorder('gateway', { methods: new Set(['foreground']) });
  await measureGatewayRequest(
    'foreground',
    async () => {
      const reply = captureHostOperationExec('commands.read');
      await Promise.resolve();
      reply({ shell: { calls: 2, seconds: 0.25 } });
    },
    metrics,
  );
  const counter = metrics
    .snapshot()
    .counters.find((row) => row.name === 'farmslot_exec_calls_total');
  assert.equal(counter?.labels.method, 'foreground');
  assert.equal(counter?.value, 2);
});

test('startPerformanceSampling records process memory and active WS client gauges', (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const metrics = new PerformanceRecorder('gateway');
  let activeClients = 3;
  const stop = startPerformanceSampling(() => activeClients, metrics);
  try {
    t.mock.timers.tick(1000);
    let snapshot = metrics.snapshot();
    const rss = snapshot.gauges.find((row) => row.name === 'farmslot_process_rss_bytes')?.value;
    const heap = snapshot.gauges.find(
      (row) => row.name === 'farmslot_process_heap_used_bytes',
    )?.value;
    const clients = snapshot.gauges.find((row) => row.name === 'farmslot_ws_clients_active')?.value;
    assert.ok(typeof rss === 'number' && rss > 0);
    assert.ok(typeof heap === 'number' && heap > 0);
    assert.equal(clients, 3);

    activeClients = 5;
    t.mock.timers.tick(1000);
    snapshot = metrics.snapshot();
    assert.equal(
      snapshot.gauges.find((row) => row.name === 'farmslot_ws_clients_active')?.value,
      5,
    );
  } finally {
    stop();
  }
});

test('startPerformanceSampling preserves backward compatibility when getActiveClients is omitted', (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const metrics = new PerformanceRecorder('gateway');
  const stop = startPerformanceSampling(undefined, metrics);
  try {
    t.mock.timers.tick(1000);
    const snapshot = metrics.snapshot();
    assert.ok(snapshot.gauges.some((row) => row.name === 'farmslot_process_rss_bytes'));
    assert.ok(snapshot.gauges.some((row) => row.name === 'farmslot_process_heap_used_bytes'));
    assert.equal(
      snapshot.gauges.find((row) => row.name === 'farmslot_ws_clients_active'),
      undefined,
    );
  } finally {
    stop();
  }
});

test('recordGatewayResponse emits rate-limited structured warning above 512 KiB', async (t) => {
  resetLargeResponseWarningStateForTests();
  const warnings: Array<{ prefix: string; payload: Record<string, unknown> }> = [];
  t.mock.method(console, 'warn', (prefix: unknown, json: unknown) => {
    if (prefix === '[performance] large RPC response' && typeof json === 'string') {
      warnings.push({ prefix, payload: JSON.parse(json) as Record<string, unknown> });
    }
  });

  const metrics = new PerformanceRecorder('gateway', {
    methods: new Set(['run.get', 'fleet.status']),
  });

  await measureGatewayRequest(
    'run.get',
    async () => {
      // Exactly at threshold should not warn.
      recordGatewayResponse(LARGE_RPC_RESPONSE_BYTES_THRESHOLD, true, 1_000);
    },
    metrics,
  );
  assert.equal(warnings.length, 0);

  // Over threshold warns immediately.
  await measureGatewayRequest(
    'run.get',
    async () => {
      recordGatewayResponse(LARGE_RPC_RESPONSE_BYTES_THRESHOLD + 1024, true, 1_000);
    },
    metrics,
  );
  assert.equal(warnings.length, 1);
  assert.deepEqual(warnings[0]?.payload, {
    method: 'run.get',
    responseBytes: LARGE_RPC_RESPONSE_BYTES_THRESHOLD + 1024,
    ok: true,
    thresholdBytes: LARGE_RPC_RESPONSE_BYTES_THRESHOLD,
  });

  // Within rate-limit window: suppressed for same method.
  await measureGatewayRequest(
    'run.get',
    async () => {
      recordGatewayResponse(LARGE_RPC_RESPONSE_BYTES_THRESHOLD + 2048, false, 30_000);
    },
    metrics,
  );
  assert.equal(warnings.length, 1);

  // Independent method still warns immediately.
  await measureGatewayRequest(
    'fleet.status',
    async () => {
      recordGatewayResponse(LARGE_RPC_RESPONSE_BYTES_THRESHOLD + 4096, true, 30_000);
    },
    metrics,
  );
  assert.equal(warnings.length, 2);
  assert.equal(warnings[1]?.payload.method, 'fleet.status');

  // After rate-limit interval expires: same method warns again.
  await measureGatewayRequest(
    'run.get',
    async () => {
      recordGatewayResponse(
        LARGE_RPC_RESPONSE_BYTES_THRESHOLD + 8192,
        false,
        1_000 + LARGE_RPC_RESPONSE_WARN_INTERVAL_MS,
      );
    },
    metrics,
  );
  assert.equal(warnings.length, 3);
  assert.deepEqual(warnings[2]?.payload, {
    method: 'run.get',
    responseBytes: LARGE_RPC_RESPONSE_BYTES_THRESHOLD + 8192,
    ok: false,
    thresholdBytes: LARGE_RPC_RESPONSE_BYTES_THRESHOLD,
  });
});

test('recordGatewayBroadcast tracks outbound frame counts and bytes per event', () => {
  const metrics = new PerformanceRecorder('gateway');
  recordGatewayBroadcast('fleet.updated', 4096, 1, metrics);
  recordGatewayBroadcast('fleet.updated', 3072, 3, metrics);
  recordGatewayBroadcast('fleet.updated', 999, 0, metrics);
  recordGatewayBroadcast('custom.unregistered.event', 512, 1, metrics);

  const counters = metrics.snapshot().counters;
  assert.equal(
    counters.find(
      (row) =>
        row.name === 'farmslot_ws_broadcast_frames_total' && row.labels.event === 'fleet.updated',
    )?.value,
    4,
  );
  assert.equal(
    counters.find(
      (row) =>
        row.name === 'farmslot_ws_broadcast_bytes_total' && row.labels.event === 'fleet.updated',
    )?.value,
    7168,
  );
  assert.equal(
    counters.find(
      (row) => row.name === 'farmslot_ws_broadcast_frames_total' && row.labels.event === '_unknown',
    )?.value,
    1,
  );
});
