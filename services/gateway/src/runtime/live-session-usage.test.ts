import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { test } from 'node:test';

import {
  accumulateNativeSessionAnalytics,
  createLiveSessionUsage,
  createUnavailableLiveSessionUsage,
  type NativeSessionEvent,
  runListRow,
  runListSummaryRow,
  type RunnerSessionUsage,
} from '@farmslot/protocol';
import { runCostSummaryForRun } from '@farmslot/review-dispatch';

await import('./mock-pty.test-support.js');
const { createRun, updateRun, getRun, deleteRun } = await import('../runs/store.js');
const { recordRunSessionUsage } = await import('./agent-session-usage.js');
const {
  clearLiveSessionUsageThrottle,
  recordLiveSessionUsage,
  recordNativeSnapshotLiveUsage,
  recordObservabilityLiveUsage,
} = await import('./live-session-usage.js');

function nativeEvent(
  sequence: number,
  partial: Partial<NativeSessionEvent> & Pick<NativeSessionEvent, 'type'>,
): NativeSessionEvent {
  return {
    sequence,
    at: '2026-12-10T00:00:00.000Z',
    sessionId: 'native-1',
    generation: 'gen-1',
    ...partial,
  };
}

test('single gateway ingest path throttles per-turn updates (no per-turn writes; >=60s or >=$0.05)', async (t) => {
  clearLiveSessionUsageThrottle();
  const run = createRun({ flowType: 'dev', project: 'live-cost-fixture', ticketOrPr: 'LC-1' });
  t.after(async () => {
    clearLiveSessionUsageThrottle(run.id);
    updateRun(run.id, { status: 'cancelled', slotId: null });
    await deleteRun(run.id);
  });

  const t0 = Date.parse('2026-12-10T00:00:00.000Z');
  let writes = 0;

  // Simulate 100 rapid turns over 3 minutes at $0.001/turn ($0.10 total spend).
  for (let turn = 1; turn <= 100; turn++) {
    const nowMs = t0 + turn * 1_800;
    const accepted = recordLiveSessionUsage(
      run.id,
      createLiveSessionUsage({
        runner: 'pi',
        runnerSessionId: 'pi-s1',
        role: 'dev',
        model: 'gpt-5.4',
        inputTokens: turn * 500,
        outputTokens: turn * 100,
        totalTokens: turn * 600,
        turns: turn,
        costUsd: Number((turn * 0.001).toFixed(4)),
        costSource: 'reported',
        observedAt: new Date(nowMs).toISOString(),
      }),
      { nowMs },
    );
    if (accepted) writes += 1;
  }

  // First turn + at most ~3 throttled updates over 3 minutes (zero per-turn write storm).
  assert.ok(writes <= 5, `expected <= 5 throttled writes over 100 turns, got ${writes}`);
  const stored = getRun(run.id)!;
  const entry = Object.values(stored.liveSessionUsage ?? {})[0];
  assert.ok(entry);
  assert.equal(entry.final, false);
  assert.equal(entry.available, true);
  assert.ok(entry.costUsd !== null && entry.costUsd > 0);
});

test('final receipt atomically reconciles and removes liveSessionUsage with zero double-count', async (t) => {
  clearLiveSessionUsageThrottle();
  const run = createRun({ flowType: 'dev', project: 'live-cost-fixture', ticketOrPr: 'LC-2' });
  t.after(async () => {
    clearLiveSessionUsageThrottle(run.id);
    updateRun(run.id, { status: 'cancelled', slotId: null });
    await deleteRun(run.id);
  });

  const nowMs = Date.parse('2026-12-10T00:01:00.000Z');
  // Seed an active context (which creates an unmeasured placeholder row in sessionUsage).
  updateRun(run.id, {
    agentContexts: [
      {
        id: 'dev',
        role: 'dev',
        label: 'worker',
        status: 'working',
        slotId: null,
        runId: run.id,
        runner: 'claude',
        model: 'claude-sonnet-5',
        startedAt: '2026-12-10T00:00:00.000Z',
        runnerSessionId: 'claude-s1',
        runnerSessionPath: null,
      },
    ],
  });

  // Ingest live provisional usage ($0.42) via the standardized native snapshot adapter.
  const analytics = accumulateNativeSessionAnalytics([
    nativeEvent(1, {
      type: 'turn.usage',
      commandId: 'c1',
      usage: { inputTokens: 100_000, outputTokens: 10_000, costUsd: 0.42 },
      data: { model: 'claude-sonnet-5' },
    }),
  ]);
  const accepted = recordNativeSnapshotLiveUsage(
    run.id,
    getRun(run.id)!.agentContexts![0],
    {
      session: {
        id: 'native-1',
        runner: 'claude',
        nativeSessionId: 'claude-s1',
        model: 'claude-sonnet-5',
      },
      analytics,
    },
    { nowMs },
  );
  assert.equal(accepted, true);

  const midSummary = runCostSummaryForRun({ ...getRun(run.id)! });
  assert.ok(midSummary);
  assert.equal(midSummary.isLive, true);
  assert.equal(midSummary.totalCostUsd, 0.42);
  assert.match(midSummary.subtotal, /~\$0\.42 live/);

  // Final receipt lands ($0.48) -> atomically removes live entry, zero double count!
  const finalReceipt: RunnerSessionUsage = {
    runner: 'claude',
    runnerSessionId: 'claude-s1',
    role: 'dev',
    source: 'runner-transcript',
    costUsd: 0.48,
    costStatus: 'estimated',
    totalTokens: 120_000,
    measuredAt: '2026-12-10T00:05:00.000Z',
  };
  recordRunSessionUsage(run.id, finalReceipt);

  const afterFinal = getRun(run.id)!;
  assert.equal(afterFinal.liveSessionUsage, undefined);
  const finalSummary = runCostSummaryForRun({ ...afterFinal });
  assert.ok(finalSummary);
  assert.equal(finalSummary.isLive, false);
  assert.equal(finalSummary.totalCostUsd, 0.48);
  assert.match(finalSummary.subtotal, /Known subtotal \$0\.4800/);

  // A late stale live update for the already-finalized session is rejected.
  const lateAccepted = recordLiveSessionUsage(
    run.id,
    createLiveSessionUsage({
      runner: 'claude',
      runnerSessionId: 'claude-s1',
      role: 'dev',
      costUsd: 0.99,
      observedAt: '2026-12-10T00:06:00.000Z',
    }),
    { nowMs: nowMs + 300_000 },
  );
  assert.equal(lateAccepted, false);
  assert.equal(getRun(run.id)!.liveSessionUsage, undefined);
});

test('multi-session run sums finalized sessions + active provisional sessions and supports available:false', async (t) => {
  clearLiveSessionUsageThrottle();
  const run = createRun({ flowType: 'dev', project: 'live-cost-fixture', ticketOrPr: 'LC-3' });
  t.after(async () => {
    clearLiveSessionUsageThrottle(run.id);
    updateRun(run.id, { status: 'cancelled', slotId: null });
    await deleteRun(run.id);
  });

  // Finalized implementation session ($1.50).
  recordRunSessionUsage(run.id, {
    runner: 'codex',
    runnerSessionId: 'codex-impl',
    role: 'dev',
    source: 'runner-transcript',
    costUsd: 1.5,
    costStatus: 'estimated',
    totalTokens: 500_000,
    measuredAt: '2026-12-10T00:02:00.000Z',
  });

  // Active review session via tmux observability reading ($0.35 live).
  const acceptedReview = recordObservabilityLiveUsage(
    run.id,
    { id: 'review', role: 'review', runner: 'pi', runnerSessionId: 'pi-rev', model: 'gpt-5.4' },
    {
      liveUsage: createLiveSessionUsage({
        runner: 'pi',
        runnerSessionId: 'pi-rev',
        role: 'review',
        costUsd: 0.35,
        costSource: 'reported',
        totalTokens: 40_000,
        observedAt: '2026-12-10T00:03:00.000Z',
      }),
    },
    { nowMs: Date.parse('2026-12-10T00:03:00.000Z') },
  );
  assert.equal(acceptedReview, true);

  const combined = runCostSummaryForRun(getRun(run.id)!);
  assert.ok(combined);
  assert.equal(combined.totalCostUsd, 1.85);
  assert.equal(combined.liveCostUsd, 0.35);
  assert.match(combined.subtotal, /~\$1\.85/);
  assert.equal(combined.liveBadge, 'incl. ~$0.35 live');

  // Explicit available: false session (e.g. Cursor without live usage events).
  const cursorRun = createRun({
    flowType: 'dev',
    project: 'live-cost-fixture',
    ticketOrPr: 'LC-4',
  });
  t.after(async () => {
    clearLiveSessionUsageThrottle(cursorRun.id);
    updateRun(cursorRun.id, { status: 'cancelled', slotId: null });
    await deleteRun(cursorRun.id);
  });
  const acceptedUnavailable = recordObservabilityLiveUsage(
    cursorRun.id,
    { id: 'dev', role: 'dev', runner: 'cursor', runnerSessionId: null, model: 'composer-2.5' },
    {
      liveUsage: createUnavailableLiveSessionUsage({
        runner: 'cursor',
        sessionKey: JSON.stringify(['cursor', 'pid', '4242']),
        observedAt: '2026-12-10T00:03:00.000Z',
      }),
    },
    { nowMs: Date.parse('2026-12-10T00:03:00.000Z') },
  );
  assert.equal(acceptedUnavailable, true);
  const unavailableSummary = runCostSummaryForRun(getRun(cursorRun.id)!);
  assert.ok(unavailableSummary);
  assert.equal(unavailableSummary.subtotal, 'Live cost unavailable');
  assert.equal(unavailableSummary.liveCostUsd, null);
  assert.doesNotMatch(unavailableSummary.subtotal, /\$0/);
});

test('run.list serialization latency parity with liveSessionUsage on active runs', async (t) => {
  const runs = Array.from({ length: 100 }, (_, index) => {
    const run = createRun({
      flowType: 'dev',
      project: 'live-cost-perf',
      ticketOrPr: `PERF-${index}`,
    });
    if (index >= 7) {
      updateRun(run.id, { status: 'done', completedAt: new Date().toISOString() });
    }
    return getRun(run.id)!;
  });
  t.after(async () => {
    for (const run of runs) {
      clearLiveSessionUsageThrottle(run.id);
      updateRun(run.id, { status: 'cancelled', slotId: null });
      await deleteRun(run.id);
    }
  });

  const beforeStart = performance.now();
  const beforeJson = JSON.stringify(runs.map((run) => runListSummaryRow(run)));
  const beforeMs = performance.now() - beforeStart;

  for (let i = 0; i < 7; i++) {
    recordLiveSessionUsage(
      runs[i]!.id,
      createLiveSessionUsage({
        runner: i % 2 === 0 ? 'pi' : 'claude',
        runnerSessionId: `perf-sess-${i}`,
        role: 'dev',
        costUsd: 0.42 + i * 0.1,
        costSource: 'reported',
        totalTokens: 25_000,
        observedAt: '2026-12-10T00:01:00.000Z',
      }),
      { nowMs: Date.parse('2026-12-10T00:01:00.000Z') },
    );
  }
  const updatedRuns = runs.map((run) => getRun(run.id)!);

  const afterStart = performance.now();
  const afterJson = JSON.stringify(updatedRuns.map((run) => runListSummaryRow(run)));
  const afterMs = performance.now() - afterStart;

  // Full list row check as well: terminal rows carry zero liveSessionUsage bytes.
  assert.equal(runListRow(updatedRuns[50]!).liveSessionUsage, undefined);
  assert.ok(runListRow(updatedRuns[0]!).liveSessionUsage);
  const byteDelta = Buffer.byteLength(afterJson) - Buffer.byteLength(beforeJson);
  assert.ok(byteDelta < 3_500, `expected < 3.5 KB payload delta, got ${byteDelta} B`);
  assert.ok(
    afterMs < Math.max(50, beforeMs * 4),
    `run.list serialization regressed: ${beforeMs.toFixed(2)}ms -> ${afterMs.toFixed(2)}ms`,
  );
});
