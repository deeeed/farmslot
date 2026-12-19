// analytics.test.ts — pipeline-ops analytics record builder + sink round-trip
// Usage: tsx services/gateway/src/runs/analytics.test.ts

import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { appendFile, mkdir, rename, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import type { Run, RunStep } from '@farmslot/protocol';

process.env.NODE_ENV = 'test';
const testRoot = mkdtempSync(path.join(tmpdir(), 'farmslot-analytics-test-'));
process.env.FARMSLOT_ANALYTICS_DIR = path.join(testRoot, 'analytics');

const {
  buildAnalyticsRecord,
  appendAnalyticsRecord,
  readAllAnalyticsRecords,
  emitAnalyticsForTerminalRun,
  aggregateAnalytics,
  readAnalyticsRecords,
} = await import('./analytics.js');
const { isRunRecord } = await import('./analytics-aggregate.js');
const runRecords = async () => (await readAllAnalyticsRecords()).records.filter(isRunRecord);

function step(
  name: string,
  status: RunStep['status'],
  startMs: number,
  endMs?: number,
  outputs?: Record<string, unknown>,
): RunStep {
  return {
    name,
    status,
    startedAt: new Date(startMs).toISOString(),
    completedAt: endMs != null ? new Date(endMs).toISOString() : undefined,
    durationMs: endMs != null ? endMs - startMs : undefined,
    outputs,
  };
}

function makeRun(overrides: Partial<Run> = {}): Run {
  const base = Date.parse('2026-06-22T10:00:00.000Z');
  return {
    id: 'run-1',
    familyId: 'fam-1',
    lane: 'production',
    flowType: 'fix-bug',
    status: 'done',
    project: 'demo-farm',
    ticketOrPr: 'DEMO-1',
    slotId: 'hostA-demo-1',
    branch: 'feature/x',
    taskFile: '.task/TASK.md',
    steps: [
      step('prepare', 'done', base, base + 60_000),
      step('monitor', 'done', base + 60_000, base + 660_000),
      step('review', 'done', base + 660_000, base + 960_000, { attempts: [{}, {}] }),
      step('ci-watch', 'done', base + 960_000, base + 1_560_000, {
        result: 'passed',
        pollCount: 3,
        inlineFixAttempts: 1,
      }),
    ],
    decisions: [],
    metrics: { nudgeCount: 2, model: 'opus', runner: 'claude', outcome: 'success' },
    createdAt: new Date(base).toISOString(),
    updatedAt: new Date(base + 1_800_000).toISOString(),
    completedAt: new Date(base + 1_800_000).toISOString(), // 30 min wall
    templateProvenance: {
      kind: 'task-template',
      flowType: 'fix-bug',
      project: 'demo-farm',
      role: 'worker',
      templatePath: 't.md',
      templateName: 'fix-bug',
      templateVariant: 'v2',
    },
    ...overrides,
  } as Run;
}

test('closed partial execution retains its failure evidence in analytics', () => {
  const run = makeRun({
    error: 'runtime timeout',
    steps: [{ name: 'monitor', status: 'failed' }],
    metrics: { ...makeRun().metrics, outcome: 'partial' },
  });
  const record = buildAnalyticsRecord(run);
  assert.equal(record.status, 'done');
  assert.equal(record.outcome, 'partial');
  assert.equal(record.failedStep, 'monitor');
  assert.equal(record.failureReason, 'timeout');
});

test('buildAnalyticsRecord flattens a clean done run', () => {
  const rec = buildAnalyticsRecord(makeRun());
  assert.equal(rec.status, 'done');
  assert.equal(rec.host, 'hostA');
  assert.equal(rec.failedStep, null);
  assert.equal(rec.failureReason, null);
  assert.equal(rec.wallMs, 1_800_000);
  // wall 1.8M − Σ steps (60k+600k+300k+600k = 1.56M) = 240k idle
  assert.equal(rec.idleMs, 240_000);
  assert.equal(rec.nudgeCount, 2);
  assert.equal(rec.reviewLoops, 2);
  assert.equal(rec.ciResult, 'passed');
  assert.equal(rec.ciPollCount, 3);
  assert.equal(rec.ciInlineFixAttempts, 1);
  assert.equal(rec.templateKey, 'fix-bug@v2');
  assert.equal(rec.steps.length, 4);
});

test('buildAnalyticsRecord captures worker tokens (by actual model); absent usage → null', () => {
  const withTokens = buildAnalyticsRecord(
    makeRun({
      id: 'tok-1',
      metrics: {
        nudgeCount: 0,
        model: 'opus',
        actualModel: 'claude-opus-4-8',
        runner: 'claude',
        outcome: 'success',
        sessionTotalTokens: 1260,
      },
    }),
  );
  assert.equal(withTokens.totalTokens, 1260);
  assert.deepEqual(withTokens.tokensByModel, { 'claude-opus-4-8': 1260 });

  // No usage reported → null total, empty by-model map.
  const noTokens = buildAnalyticsRecord(makeRun({ id: 'tok-0' }));
  assert.equal(noTokens.totalTokens, null);
  assert.deepEqual(noTokens.tokensByModel, {});
});

test('aggregateAnalytics rolls up token distribution and tokens-by-model', () => {
  const recs = [
    buildAnalyticsRecord(
      makeRun({
        id: 'agg-1',
        metrics: { nudgeCount: 0, model: 'opus', actualModel: 'opus', runner: 'claude' },
      }),
    ),
    buildAnalyticsRecord(
      makeRun({
        id: 'agg-2',
        metrics: {
          nudgeCount: 0,
          model: 'opus',
          actualModel: 'opus',
          runner: 'claude',
          sessionTotalTokens: 1000,
        },
      }),
    ),
    buildAnalyticsRecord(
      makeRun({
        id: 'agg-3',
        metrics: {
          nudgeCount: 0,
          model: 'sonnet',
          actualModel: 'sonnet',
          runner: 'claude',
          sessionTotalTokens: 500,
        },
      }),
    ),
  ];
  const res = aggregateAnalytics(recs, {}, '2026-06-22T00:00:00.000Z');
  // Distribution counts only runs that reported usage (n=2).
  assert.equal(res.tokens.n, 2);
  assert.equal(res.tokens.max, 1000);
  assert.deepEqual(res.tokensByModel, { opus: 1000, sonnet: 500 });
});

test('failure attribution: failed step + keyword-classified reason', () => {
  const base = Date.parse('2026-06-22T10:00:00.000Z');
  const rec = buildAnalyticsRecord(
    makeRun({
      status: 'failed',
      error: 'metro bundler timed out waiting for first response',
      steps: [step('prepare', 'failed', base, base + 30_000)],
      completedAt: new Date(base + 30_000).toISOString(),
    }),
  );
  assert.equal(rec.status, 'failed');
  assert.equal(rec.failedStep, 'prepare');
  assert.equal(rec.failureReason, 'metro-timeout');
});

test('failure attribution: explicit reason on step outputs wins over heuristic', () => {
  const base = Date.parse('2026-06-22T10:00:00.000Z');
  const rec = buildAnalyticsRecord(
    makeRun({
      status: 'failed',
      error: 'something about metro',
      steps: [step('prepare', 'failed', base, base + 30_000, { failureReason: 'dep-install' })],
      completedAt: new Date(base + 30_000).toISOString(),
    }),
  );
  assert.equal(rec.failureReason, 'dep-install');
});

test('failure attribution: invalid explicit reason falls back to heuristic, not the stray value', () => {
  const base = Date.parse('2026-06-22T10:00:00.000Z');
  const rec = buildAnalyticsRecord(
    makeRun({
      status: 'failed',
      error: 'metro bundler hung',
      steps: [step('prepare', 'failed', base, base + 30_000, { failureReason: 'not-a-real-code' })],
      completedAt: new Date(base + 30_000).toISOString(),
    }),
  );
  // The stray code is rejected; classification falls through to the keyword heuristic.
  assert.equal(rec.failureReason, 'metro-timeout');
});

test('cancelled run is attributed operator-cancelled', () => {
  const rec = buildAnalyticsRecord(makeRun({ status: 'cancelled' }));
  assert.equal(rec.failureReason, 'operator-cancelled');
});

test('sink append + read round-trips', async () => {
  await appendAnalyticsRecord(buildAnalyticsRecord(makeRun({ id: 'rt-1' })));
  const records = await runRecords();
  assert.ok(records.some((r) => r.runId === 'rt-1'));
});

test('monthly NDJSON retains checklist step durations after task pruning, using the worker attempt', async () => {
  const run = makeRun({
    id: 'checklist-timing-export',
    agentContexts: [
      {
        id: 'worker',
        role: 'fix-bug',
        label: 'Worker',
        status: 'complete',
        slotId: null,
        runId: 'checklist-timing-export',
        taskFile: '.task/TASK.md',
        startedAt: '2026-06-21T10:00:00Z',
        attemptStartedAt: '2026-06-22T10:00:00Z',
      },
    ],
  });
  run.metrics.checklistTiming = {
    schemaVersion: 1,
    source: 'CHECKLIST.md',
    events: [
      { stepNumber: 1, label: 'Prepare', checkedAt: '2026-06-22T10:08:22Z' },
      { stepNumber: 2, label: 'Inspect', checkedAt: '2026-06-22T10:10:00Z' },
    ],
  };
  const record = buildAnalyticsRecord(run);
  assert.deepEqual(record.checklistSteps, [
    { stepNumber: 1, label: 'Prepare', durationMs: 502_000 },
    { stepNumber: 2, label: 'Inspect', durationMs: 98_000 },
  ]);
  await appendAnalyticsRecord(record);
  const records = await runRecords();
  assert.deepEqual(
    records.find((item) => item.runId === run.id)?.checklistSteps,
    record.checklistSteps,
  );
  assert.equal(buildAnalyticsRecord(makeRun()).checklistSteps, undefined);
});

test('monthly checklist durations exclude marks before a resumed attempt, matching live progress', () => {
  const run = makeRun({
    agentContexts: [
      {
        id: 'worker',
        role: 'fix-bug',
        label: 'Worker',
        status: 'complete',
        slotId: null,
        runId: 'run-1',
        taskFile: '.task/TASK.md',
        startedAt: '2026-06-22T10:00:00Z',
        attemptStartedAt: '2026-06-22T11:00:00Z',
      },
    ],
  });
  run.metrics.checklistTiming = {
    schemaVersion: 1,
    events: [
      { stepNumber: 1, label: 'Earlier work', checkedAt: '2026-06-22T10:05:00Z' },
      { stepNumber: 2, label: 'Resume work', checkedAt: '2026-06-22T11:04:00Z' },
    ],
  };
  assert.deepEqual(buildAnalyticsRecord(run).checklistSteps, [
    { stepNumber: 2, label: 'Resume work', durationMs: 240_000 },
  ]);
});

test('emit is idempotent via analyticsEmittedAt', async () => {
  const run = makeRun({ id: 'idem-1' });
  const first = emitAnalyticsForTerminalRun(run);
  assert.ok(first); // returns an awaitable append promise on first emit
  await first;
  assert.ok(run.analyticsEmittedAt);
  assert.equal(emitAnalyticsForTerminalRun(run), null); // already emitted
});

test('stale failure append does not stamp after completedAt moves', async () => {
  const failedAt = '2026-06-22T10:00:00.000Z';
  const doneAt = '2026-06-22T10:00:01.000Z';
  const run = makeRun({
    id: 'stale-stamp-1',
    status: 'failed',
    error: 'review exhausted',
    completedAt: failedAt,
    metrics: { nudgeCount: 0, model: 'opus', runner: 'claude', outcome: 'failure' },
  });
  const first = emitAnalyticsForTerminalRun(run);
  assert.ok(first);
  run.completedAt = doneAt;
  run.status = 'done';
  await first;
  assert.equal(run.analyticsEmittedAt, undefined);
});

test('queued override appends after the in-flight failure row', async () => {
  const failedAt = '2026-06-22T10:00:00.000Z';
  const doneAt = '2026-06-22T10:00:01.000Z';
  const run = makeRun({
    id: 'override-1',
    status: 'failed',
    error: 'review exhausted',
    completedAt: failedAt,
    metrics: { nudgeCount: 0, model: 'opus', runner: 'claude', outcome: 'failure' },
  });
  const first = emitAnalyticsForTerminalRun(run);
  assert.ok(first);
  run.status = 'done';
  run.error = undefined;
  run.metrics = { ...run.metrics, outcome: 'success' };
  run.completedAt = doneAt;
  run.analyticsEmittedAt = undefined;
  const second = emitAnalyticsForTerminalRun(run);
  assert.ok(second);
  await first;
  await second;
  const records = await runRecords();
  const rows = records.filter((record) => record.runId === 'override-1');
  assert.equal(rows.at(-1)?.status, 'done');
  assert.equal(run.analyticsEmittedAt, doneAt);
});

test('non-terminal run is not emitted', () => {
  const run = makeRun({ id: 'active-1', status: 'monitoring', completedAt: undefined });
  assert.equal(emitAnalyticsForTerminalRun(run), null);
  assert.equal(run.analyticsEmittedAt, undefined);
});

test('aggregateAnalytics computes bottleneck, failures, filters, and dimensions', () => {
  const recs = [
    buildAnalyticsRecord(makeRun({ id: 'a1', project: 'p1', slotId: 'hostA-p1-1' })),
    buildAnalyticsRecord(makeRun({ id: 'a2', project: 'p2', slotId: 'hostB-p2-1' })),
    buildAnalyticsRecord(
      makeRun({
        id: 'a3',
        project: 'p1',
        slotId: 'hostA-p1-2',
        status: 'failed',
        error: 'merge conflict on rebase',
        steps: [
          {
            name: 'prepare',
            status: 'failed',
            startedAt: new Date(0).toISOString(),
            completedAt: new Date(10_000).toISOString(),
            durationMs: 10_000,
          },
        ],
        completedAt: new Date(10_000).toISOString(),
      }),
    ),
  ];
  const all = aggregateAnalytics(recs, {}, '2026-06-22T00:00:00.000Z', 2);
  assert.equal(all.matchedRuns, 3);
  assert.equal(all.byStatus.done, 2);
  assert.equal(all.byStatus.failed, 1);
  assert.equal(all.parseFailures, 2);
  assert.equal(all.byModel.opus, 3);
  assert.equal(all.byRunner.claude, 3);
  assert.equal(all.byTemplate['fix-bug@v2'], 3);
  assert.equal(all.failureByStep.prepare, 1);
  assert.equal(all.failureByReason['merge-conflict'], 1);
  assert.ok(all.bottleneck.find((b) => b.step === 'monitor'));
  assert.deepEqual(all.dimensions.projects, ['p1', 'p2']);
  assert.deepEqual(all.dimensions.hosts, ['hostA', 'hostB']);

  // Filter by project narrows the matched set but keeps full-corpus dimensions.
  const filtered = aggregateAnalytics(recs, { project: 'p1' }, '2026-06-22T00:00:00.000Z');
  assert.equal(filtered.matchedRuns, 2);
  assert.equal(filtered.scannedRuns, 3);
  assert.deepEqual(filtered.dimensions.projects, ['p1', 'p2']);
});

test('buildAnalyticsRecord tolerates a malformed run (missing steps/decisions/metrics)', () => {
  const bad = {
    id: 'bad-1',
    status: 'failed',
    project: 'p',
    flowType: 'fix-bug',
    lane: 'production',
    slotId: null,
    createdAt: new Date(0).toISOString(),
    updatedAt: new Date(1000).toISOString(),
    completedAt: new Date(1000).toISOString(),
  } as unknown as Run;
  const rec = buildAnalyticsRecord(bad);
  assert.equal(rec.runId, 'bad-1');
  assert.equal(rec.nudgeCount, 0);
  assert.deepEqual(rec.steps, []);
  // The emit hook must never throw out of updateRun/archiveRun/deleteRun.
  assert.doesNotThrow(() => emitAnalyticsForTerminalRun(bad));
});

test('aggregateAnalytics dedups duplicate runId records (latest wins)', () => {
  const base = Date.parse('2026-06-22T10:00:00.000Z');
  const first = buildAnalyticsRecord(makeRun({ id: 'dup', status: 'done' }));
  const second = buildAnalyticsRecord(
    makeRun({
      id: 'dup',
      status: 'failed',
      steps: [step('prepare', 'failed', base, base + 1000)],
      completedAt: new Date(base + 1000).toISOString(),
    }),
  );
  const res = aggregateAnalytics([first, second], {}, '2026-06-22T00:00:00.000Z');
  assert.equal(res.matchedRuns, 1);
  assert.equal(res.scannedRuns, 1);
  assert.equal(res.byStatus.failed, 1);
  assert.equal(res.byStatus.done, undefined);
});

test('readAllAnalyticsRecords skips future-schema records and counts corrupt lines', async () => {
  const dir = process.env.FARMSLOT_ANALYTICS_DIR as string;
  await mkdir(dir, { recursive: true });
  const lines = [
    JSON.stringify(buildAnalyticsRecord(makeRun({ id: 'schema-cur' }))), // current schema
    JSON.stringify({
      ...buildAnalyticsRecord(makeRun({ id: 'schema-future' })),
      schemaVersion: 999,
    }),
    '{ not valid json', // corrupt
  ];
  await writeFile(path.join(dir, 'events-2099-01.ndjson'), `${lines.join('\n')}\n`, 'utf-8');
  const { records: all, parseFailures } = await readAllAnalyticsRecords();
  const records = all.filter(isRunRecord);
  assert.ok(records.some((r) => r.runId === 'schema-cur'));
  assert.ok(!records.some((r) => r.runId === 'schema-future')); // newer schema skipped
  assert.ok(parseFailures >= 1); // corrupt line counted, not thrown
});

test('percentile uses nearest-rank (no high bias for small n)', () => {
  const base = Date.parse('2026-06-22T10:00:00.000Z');
  const recs = [10, 20, 30, 40].map((d, i) =>
    buildAnalyticsRecord(
      makeRun({
        id: `pct-${i}`,
        steps: [step('monitor', 'done', base, base + d)],
        completedAt: new Date(base + d).toISOString(),
      }),
    ),
  );
  const res = aggregateAnalytics(recs, {}, '2026-06-22T00:00:00.000Z');
  const monitor = res.bottleneck.find((b) => b.step === 'monitor');
  // nearest-rank p50 of [10,20,30,40] = rank ceil(0.5*4)=2 → 20 (not 30).
  assert.equal(monitor?.stats.p50, 20);
});

test('usage that lands after the terminal record re-emits it once', async () => {
  const usage = (costUsd: number, measuredAt: string) => [
    {
      runner: 'claude',
      runnerSessionId: 'late-w1',
      role: 'primary',
      totalTokens: 100,
      costUsd,
      costStatus: 'estimated' as const,
      source: 'runner-transcript' as const,
      measuredAt,
    },
  ];
  const run = makeRun({ id: 'late-usage-1', sessionUsage: usage(1, '2026-06-22T10:30:00.000Z') });
  await emitAnalyticsForTerminalRun(run);
  assert.equal(emitAnalyticsForTerminalRun(run), null, 'unchanged accounting is not re-emitted');
  run.sessionUsage = usage(3, '2026-06-22T11:00:00.000Z');
  await emitAnalyticsForTerminalRun(run);
  const rows = (await runRecords()).filter((record) => record.runId === 'late-usage-1');
  assert.deepEqual(
    rows.map((record) => record.usage?.totals.valueUsd),
    [1, 3],
  );
});

test('the parsed month cache rereads replaced files and only the tail of appended ones', async () => {
  const dir = process.env.FARMSLOT_ANALYTICS_DIR;
  assert.ok(dir);
  const file = path.join(dir, 'events-2098-03.ndjson');
  const line = (runId: string) =>
    `${JSON.stringify(buildAnalyticsRecord(makeRun({ id: runId, completedAt: '2098-03-01T00:00:00.000Z' })))}\n`;
  const ids = async () =>
    (await readAnalyticsRecords({ since: '2098-03-01T00:00:00.000Z' })).records
      .filter(isRunRecord)
      .map((r) => r.runId)
      .filter((id) => id.startsWith('cache-'));
  await writeFile(file, line('cache-a1'));
  assert.deepEqual(await ids(), ['cache-a1']);
  // Same size, rewritten in place: a later mtime must not reuse the old parse.
  await writeFile(file, line('cache-b1'));
  await utimes(file, new Date(), new Date(Date.now() + 5000));
  assert.deepEqual(await ids(), ['cache-b1']);
  // Atomic replacement with a larger file: a new inode is parsed from the start.
  await writeFile(`${file}.tmp`, line('cache-c1') + line('cache-c2'));
  await rename(`${file}.tmp`, file);
  assert.deepEqual(await ids(), ['cache-c1', 'cache-c2']);
  // Growth of the same file reads only the appended tail.
  await appendFile(file, line('cache-c3'));
  const read = await readAnalyticsRecords({ since: '2098-03-01T00:00:00.000Z' });
  assert.equal(read.stats.bytesRead, Buffer.byteLength(line('cache-c3')));
  assert.deepEqual(await ids(), ['cache-c1', 'cache-c2', 'cache-c3']);
});

test('a same-cost model correction re-emits the record', async () => {
  const row = (model: string) => ({
    runner: 'claude',
    runnerSessionId: 'model-fix-w1',
    role: 'primary',
    model,
    totalTokens: 100,
    costUsd: 2,
    costStatus: 'estimated' as const,
    source: 'runner-transcript' as const,
    measuredAt: '2026-06-22T10:30:00.000Z',
  });
  const run = makeRun({ id: 'model-fix-1', sessionUsage: [row('unknown')] });
  await emitAnalyticsForTerminalRun(run);
  run.sessionUsage = [row('claude-opus-5')];
  await emitAnalyticsForTerminalRun(run);
  const rows = (await runRecords()).filter((record) => record.runId === 'model-fix-1');
  assert.deepEqual(
    rows.map((record) => record.usage?.slices[0]?.model),
    ['unknown', 'claude-opus-5'],
  );
});

test('a route-only correction (no receipt model) re-emits with the corrected billing', async () => {
  const run = makeRun({
    id: 'route-fix-1',
    metrics: { nudgeCount: 0, model: 'litellm/gpt-5.4', runner: 'pi', outcome: 'success' },
    sessionUsage: [
      {
        runner: 'pi',
        runnerSessionId: 'route-fix-w1',
        role: 'primary',
        totalTokens: 100,
        costUsd: 1,
        costStatus: 'estimated',
        source: 'runner-transcript',
        measuredAt: '2026-06-22T10:30:00.000Z',
      },
    ],
  });
  await emitAnalyticsForTerminalRun(run);
  run.metrics = { ...run.metrics, model: 'ollama/gpt-5.4' };
  await emitAnalyticsForTerminalRun(run);
  const rows = (await runRecords()).filter((record) => record.runId === 'route-fix-1');
  assert.deepEqual(
    rows.map((record) => record.usage?.slices[0]?.billing),
    ['metered', 'local'],
  );
});
