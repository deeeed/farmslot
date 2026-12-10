import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  accumulateNativeSessionAnalytics,
  createLiveSessionUsage,
  createUnavailableLiveSessionUsage,
  LIVE_SESSION_USAGE_COST_DELTA_USD,
  LIVE_SESSION_USAGE_THROTTLE_MS,
  liveSessionUsageFromAnalytics,
  liveSessionUsageKey,
  type NativeSessionEvent,
  parseLiveSessionUsage,
  reconcileLiveSessionUsage,
  removeFinalizedLiveSessionUsage,
  type Run,
  runListRow,
  runListSummaryRow,
  type RunnerSessionUsage,
  shouldAcceptLiveSessionUsageUpdate,
  summarizeRunLiveCost,
} from '../../src/index.js';

function baseEvent(
  sequence: number,
  partial: Partial<NativeSessionEvent> & Pick<NativeSessionEvent, 'type'>,
): NativeSessionEvent {
  return {
    sequence,
    at: '2026-12-10T00:00:00.000Z',
    sessionId: 'native-sess-1',
    generation: 'gen-1',
    ...partial,
  };
}

function makeFixtureRun(id: string, active: boolean): Run {
  const now = '2026-12-10T00:00:00.000Z';
  return {
    id,
    familyId: `fam-${id}`,
    lane: 'production',
    flowType: 'dev',
    status: active ? 'monitoring' : 'done',
    project: 'oss-demo',
    ticketOrPr: `ISSUE-${id}`,
    slotId: active ? 'slot-1' : null,
    branch: `feat/${id}`,
    taskFile: 'TASK.md',
    steps: [{ name: 'monitor', status: active ? 'running' : 'done', startedAt: now }],
    decisions: [],
    metrics: {
      nudgeCount: 0,
      model: 'claude-sonnet-5',
      runner: 'pi',
      ...(active ? {} : { costEstimate: 1.25 }),
    },
    ...(active
      ? {
          liveSessionUsage: {
            '["pi","sess-1"]': createLiveSessionUsage({
              runner: 'pi',
              runnerSessionId: 'sess-1',
              role: 'dev',
              model: 'claude-sonnet-5',
              inputTokens: 12_000,
              outputTokens: 3_000,
              totalTokens: 15_000,
              turns: 4,
              costUsd: 0.42,
              costSource: 'reported',
              observedAt: now,
            }),
          },
        }
      : {}),
    createdAt: now,
    updatedAt: now,
    ...(active ? {} : { completedAt: now }),
  };
}

test('liveSessionUsageFromAnalytics normalizes reported, estimated, local-free, unpriced, and unavailable states', () => {
  const reportedAcc = accumulateNativeSessionAnalytics([
    baseEvent(1, {
      type: 'turn.usage',
      commandId: 'c1',
      turnId: 't1',
      usage: { inputTokens: 10_000, outputTokens: 2_000, costUsd: 0.18 },
    }),
  ]);
  const reported = liveSessionUsageFromAnalytics(reportedAcc, {
    runner: 'pi',
    runnerSessionId: 'pi-1',
    role: 'dev',
    observedAt: '2026-12-10T00:01:00.000Z',
  });
  assert.ok(reported);
  assert.equal(reported.final, false);
  assert.equal(reported.available, true);
  assert.equal(reported.costUsd, 0.18);
  assert.equal(reported.costSource, 'reported');
  assert.equal(reported.totalTokens, 12_000);

  const estimatedAcc = accumulateNativeSessionAnalytics([
    baseEvent(1, {
      type: 'turn.usage',
      commandId: 'c1',
      turnId: 't1',
      usage: { inputTokens: 1_000_000, outputTokens: 100_000, cacheReadTokens: 0 },
      data: { model: 'gpt-5.3-codex' },
    }),
  ]);
  const estimated = liveSessionUsageFromAnalytics(estimatedAcc, {
    runner: 'codex',
    runnerSessionId: 'codex-1',
    role: 'dev',
    model: 'gpt-5.3-codex',
    observedAt: '2026-12-10T00:01:00.000Z',
  });
  assert.ok(estimated);
  assert.equal(estimated.available, true);
  assert.equal(estimated.costSource, 'estimated');
  assert.equal(estimated.costUsd, 3.15);

  const localAcc = accumulateNativeSessionAnalytics([
    baseEvent(1, {
      type: 'turn.usage',
      commandId: 'c1',
      usage: { inputTokens: 5_000, outputTokens: 1_000, local: true },
    }),
  ]);
  const local = liveSessionUsageFromAnalytics(localAcc, {
    runner: 'pi',
    runnerSessionId: 'pi-local',
    observedAt: '2026-12-10T00:01:00.000Z',
  });
  assert.ok(local);
  assert.equal(local.available, true);
  assert.equal(local.costUsd, 0);
  assert.equal(local.costSource, 'local-free');

  const unpricedAcc = accumulateNativeSessionAnalytics([
    baseEvent(1, {
      type: 'turn.usage',
      commandId: 'c1',
      usage: { inputTokens: 5_000, outputTokens: 1_000, local: false },
      data: { model: 'custom-unlisted-model' },
    }),
  ]);
  const unpriced = liveSessionUsageFromAnalytics(unpricedAcc, {
    runner: 'pi',
    runnerSessionId: 'pi-unpriced',
    model: 'custom-unlisted-model',
    observedAt: '2026-12-10T00:01:00.000Z',
  });
  assert.ok(unpriced);
  assert.equal(unpriced.available, true);
  assert.equal(unpriced.costUsd, null);
  assert.equal(unpriced.costSource, 'unavailable');

  // Runner completes turns without emitting any usage events -> explicit available: false (never fake $0).
  const silentAcc = accumulateNativeSessionAnalytics([
    baseEvent(1, { type: 'turn.completed', commandId: 'c1', status: 'completed' }),
  ]);
  const unavailable = liveSessionUsageFromAnalytics(silentAcc, {
    runner: 'cursor',
    runnerSessionId: 'cur-1',
    observedAt: '2026-12-10T00:01:00.000Z',
  });
  assert.ok(unavailable);
  assert.equal(unavailable.final, false);
  assert.equal(unavailable.available, false);
  assert.equal(unavailable.costUsd, null);
  assert.equal(unavailable.costSource, 'unavailable');
  assert.ok(unavailable.unavailableReason);
});

test('shouldAcceptLiveSessionUsageUpdate enforces 60s time throttle and $0.05 cost delta threshold', () => {
  const t0 = Date.parse('2026-12-10T00:00:00.000Z');
  const first = createLiveSessionUsage({
    runner: 'claude',
    runnerSessionId: 'c-1',
    costUsd: 0.1,
    totalTokens: 5_000,
    observedAt: new Date(t0).toISOString(),
  });
  assert.equal(shouldAcceptLiveSessionUsageUpdate(undefined, first, { nowMs: t0 }), true);

  // Small delta 10s later -> throttled.
  const smallSoon = createLiveSessionUsage({
    runner: 'claude',
    runnerSessionId: 'c-1',
    costUsd: 0.12,
    totalTokens: 6_000,
    observedAt: new Date(t0 + 10_000).toISOString(),
  });
  assert.equal(
    shouldAcceptLiveSessionUsageUpdate(first, smallSoon, {
      nowMs: t0 + 10_000,
      lastAcceptedAtMs: t0,
    }),
    false,
  );

  // Identical payload after 120s -> still dropped (no idle write churn).
  assert.equal(
    shouldAcceptLiveSessionUsageUpdate(
      first,
      { ...first, observedAt: new Date(t0 + 120_000).toISOString() },
      {
        nowMs: t0 + 120_000,
        lastAcceptedAtMs: t0,
      },
    ),
    false,
  );

  // Cost delta >= $0.05 5s later -> accepted immediately.
  const largeDelta = createLiveSessionUsage({
    runner: 'claude',
    runnerSessionId: 'c-1',
    costUsd: 0.1 + LIVE_SESSION_USAGE_COST_DELTA_USD,
    totalTokens: 12_000,
    observedAt: new Date(t0 + 5_000).toISOString(),
  });
  assert.equal(
    shouldAcceptLiveSessionUsageUpdate(first, largeDelta, {
      nowMs: t0 + 5_000,
      lastAcceptedAtMs: t0,
    }),
    true,
  );

  // Small delta after >= 60s -> accepted.
  const afterWindow = createLiveSessionUsage({
    runner: 'claude',
    runnerSessionId: 'c-1',
    costUsd: 0.11,
    totalTokens: 5_500,
    observedAt: new Date(t0 + LIVE_SESSION_USAGE_THROTTLE_MS).toISOString(),
  });
  assert.equal(
    shouldAcceptLiveSessionUsageUpdate(first, afterWindow, {
      nowMs: t0 + LIVE_SESSION_USAGE_THROTTLE_MS,
      lastAcceptedAtMs: t0,
    }),
    true,
  );
});

test('reconcileLiveSessionUsage and removeFinalizedLiveSessionUsage prevent double-counting when final receipt arrives', () => {
  const key1 = liveSessionUsageKey({ runner: 'pi', runnerSessionId: 's1' })!;
  const key2 = liveSessionUsageKey({ runner: 'codex', runnerSessionId: 's2' })!;
  const liveMap = {
    [key1]: createLiveSessionUsage({
      runner: 'pi',
      runnerSessionId: 's1',
      role: 'dev',
      costUsd: 0.42,
      observedAt: '2026-12-10T00:01:00.000Z',
    }),
    [key2]: createUnavailableLiveSessionUsage({
      runner: 'codex',
      runnerSessionId: 's2',
      role: 'review',
      observedAt: '2026-12-10T00:01:00.000Z',
    }),
  };

  // Unmeasured active-session placeholder does NOT suppress live usage.
  const placeholder: RunnerSessionUsage = {
    runner: 'pi',
    runnerSessionId: 's1',
    source: 'unavailable',
    error: 'Session usage has not been measured',
    measuredAt: '2026-12-10T00:00:00.000Z',
  };
  const beforeFinal = reconcileLiveSessionUsage(liveMap, [placeholder]);
  assert.equal(beforeFinal.length, 2);
  assert.equal(summarizeRunLiveCost(beforeFinal).liveCostUsd, 0.42);
  assert.equal(summarizeRunLiveCost(beforeFinal).unavailableLiveCount, 1);

  // Final receipt arrives for s1 -> s1 is removed atomically; s2 stays active.
  const finalReceipt: RunnerSessionUsage = {
    runner: 'pi',
    runnerSessionId: 's1',
    source: 'runner-transcript',
    costUsd: 0.48,
    totalTokens: 18_000,
    measuredAt: '2026-12-10T00:05:00.000Z',
  };
  const afterFinal = reconcileLiveSessionUsage(liveMap, [finalReceipt]);
  assert.equal(afterFinal.length, 1);
  assert.equal(afterFinal[0]!.runnerSessionId, 's2');

  const pruned = removeFinalizedLiveSessionUsage(liveMap, finalReceipt);
  assert.ok(pruned);
  assert.equal(Object.keys(pruned).length, 1);
  assert.equal(pruned[key1], undefined);
  assert.ok(pruned[key2]);

  // parseLiveSessionUsage round-trips cleanly and rejects non-provisional payloads.
  assert.deepEqual(parseLiveSessionUsage(liveMap[key1]), liveMap[key1]);
  assert.equal(parseLiveSessionUsage({ ...liveMap[key1], final: true }), null);
});

test('runListRow and runListSummaryRow remain lightweight with liveSessionUsage on active runs only', () => {
  const baselineRuns = Array.from({ length: 207 }, (_, i) => {
    const run = makeFixtureRun(`run-${i}`, i < 7);
    const { liveSessionUsage: _omitted, ...withoutLive } = run;
    return withoutLive;
  });
  const liveRuns = Array.from({ length: 207 }, (_, i) => makeFixtureRun(`run-${i}`, i < 7));

  const baselineBytes = Buffer.byteLength(JSON.stringify(baselineRuns.map(runListSummaryRow)));
  const withLiveRows = liveRuns.map(runListSummaryRow);
  const withLiveBytes = Buffer.byteLength(JSON.stringify(withLiveRows));

  // Terminal runs carry 0 bytes of liveSessionUsage overhead; 7 active runs add < 3 KB total.
  assert.equal(withLiveRows[10]!.liveSessionUsage, undefined);
  assert.ok(withLiveRows[0]!.liveSessionUsage);
  assert.ok(
    withLiveBytes - baselineBytes < 3_500,
    `expected < 3.5 KB overhead for 7 active runs, got ${withLiveBytes - baselineBytes} bytes`,
  );

  // Full runListRow also preserves active liveSessionUsage without inflating terminal rows.
  const fullActive = runListRow(liveRuns[0]!);
  const fullDone = runListRow(liveRuns[10]!);
  assert.ok(fullActive.liveSessionUsage);
  assert.equal(fullDone.liveSessionUsage, undefined);
});
