// Zero-mock tests for the analytics usage block (schema v3) and the cost rollup.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import type {
  AnalyticsRecord,
  ReviewStatus,
  Run,
  RunAnalyticsRecord,
  RunDecision,
  RunnerSessionUsage,
  SessionAnalyticsRecord,
} from '@farmslot/protocol';
import { runCostSummaryForRun } from '@farmslot/review-dispatch';

import { makeReadyGatePackage } from '../run-engine/test-fixtures.js';

import { aggregateAnalytics } from './analytics-aggregate.js';
import { departedFamilyRuns } from './analytics-baseline.js';
import { buildAnalyticsRecord } from './analytics-record.js';
import { usageFromSlices, usageSlice } from './analytics-usage.js';

const DONE = '2026-12-18T10:30:00.000Z';

function receipt(fields: Partial<RunnerSessionUsage>): RunnerSessionUsage {
  return {
    measuredAt: DONE,
    source: 'runner-transcript',
    scope: 'session-total',
    runner: 'claude',
    costStatus: 'estimated',
    ...fields,
  };
}

function makeRun(sessionUsage: RunnerSessionUsage[], overrides: Partial<Run> = {}): Run {
  return {
    id: 'cost-run',
    familyId: 'fam',
    lane: 'production',
    flowType: 'dev',
    status: 'done',
    project: 'alpha',
    ticketOrPr: 'ALPHA-1',
    slotId: 'hostA-alpha-1',
    branch: 'feat/x',
    taskFile: '.task/TASK.md',
    steps: [],
    decisions: [],
    metrics: {
      nudgeCount: 0,
      model: 'claude-opus-5',
      runner: 'claude',
      outcome: 'success',
      providerAccountLabel: 'seat-a',
    },
    createdAt: '2026-12-18T10:00:00.000Z',
    updatedAt: DONE,
    completedAt: DONE,
    sessionUsage,
    ...overrides,
  };
}

const worker = receipt({
  role: 'primary',
  runnerSessionId: 'w1',
  model: 'claude-opus-5',
  inputTokens: 600,
  outputTokens: 200,
  cacheRead: 200,
  reasoningOutputTokens: 100,
  totalTokens: 1000,
  costUsd: 1.5,
});

test('a review session observed twice is counted once and matches the run-detail subtotal', () => {
  const run = makeRun([
    worker,
    receipt({ role: 'review', runnerSessionId: 'r1', totalTokens: 500, costUsd: 0.4 }),
    receipt({
      role: 'review',
      runnerSessionId: 'r1',
      totalTokens: 800,
      costUsd: 0.6,
      measuredAt: '2026-12-18T10:31:00.000Z',
    }),
  ]);
  const usage = buildAnalyticsRecord(run).usage;
  assert.ok(usage);
  // The second snapshot contributes only its growth over the first.
  assert.equal(Number(usage.totals.valueUsd.toFixed(10)), 2.1);
  assert.equal(usage.totals.totalTokens, 1800);
  assert.equal(usage.coverage, 'full');
  assert.deepEqual(usage.slices.map((s) => s.role).sort(), ['review', 'review', 'worker']);
  assert.equal(usage.slices.find((s) => s.role === 'worker')?.seat, 'seat-a');
  assert.equal(usage.slices.find((s) => s.role === 'review')?.seat, null);
  // Subscription work is never billed; its value is a shadow amount.
  assert.equal(usage.totals.billedUsd, 0);
  assert.match(runCostSummaryForRun(run)?.subtotal ?? '', /\$2\.10/);
});

test('a conversation shared across family runs adds up to its final lifetime once', () => {
  const first = makeRun([worker], { id: 'run-a', createdAt: '2026-12-18T09:00:00.000Z' });
  const second = makeRun(
    [
      receipt({
        role: 'primary',
        runnerSessionId: 'w1',
        includesPriorRunLifetime: true,
        inputTokens: 2400,
        outputTokens: 800,
        cacheRead: 800,
        reasoningOutputTokens: 300,
        totalTokens: 4000,
        costUsd: 6,
        measuredAt: '2026-12-18T11:00:00.000Z',
      }),
      receipt({ role: 'review', runnerSessionId: 'r9', totalTokens: 500, costUsd: 4 }),
    ],
    { id: 'run-b', createdAt: '2026-12-18T10:00:00.000Z' },
  );
  const third = makeRun(
    [
      receipt({
        role: 'review',
        runnerSessionId: 'r9',
        totalTokens: 700,
        costUsd: 6,
        measuredAt: '2026-12-18T12:00:00.000Z',
      }),
    ],
    { id: 'run-c', createdAt: '2026-12-18T11:30:00.000Z' },
  );
  const family = [first, second, third];
  const records = family.map((run) => buildAnalyticsRecord(run, { familyRuns: family }).usage);
  assert.deepEqual(
    records.map((u) => u?.totals.valueUsd),
    [1.5, 8.5, 2],
    'A keeps $1.5; B adds the $4.5 worker growth and the $4 reviewer; C adds $2 reviewer growth',
  );
  assert.equal(
    records.reduce((sum, u) => sum + (u?.totals.totalTokens ?? 0), 0),
    4700,
    'worker lifetime 4000 + reviewer lifetime 700',
  );
  assert.equal(
    records[1]?.slices.find((s) => s.role === 'worker')?.reasoningTokens,
    200,
    'reasoning tokens count only their growth (300 lifetime - 100 earlier)',
  );
  assert.equal(records[1]?.sharedSessions, 1);
  assert.equal(records[1]?.slices.find((s) => s.role === 'worker')?.carried, true);
  assert.equal(records[2]?.slices[0]?.carried, true);
});

test('unpriced receipts are counted, excluded from $ and never priced as zero', () => {
  const usage = buildAnalyticsRecord(
    makeRun([
      receipt({
        role: 'primary',
        runnerSessionId: 'u1',
        totalTokens: 400,
        costUsd: null,
        costStatus: 'unpriced',
      }),
    ]),
  ).usage;
  assert.ok(usage);
  assert.equal(usage.totals.unpricedReceipts, 1);
  assert.equal(usage.totals.valueUsd, 0);
  assert.equal(usage.totals.totalTokens, 400);
  assert.equal(usage.coverage, 'tokens-only');
});

test('local inference is billed $0 with a labelled shadow value, or unpriced without a rate', () => {
  const tokens = {
    inputTokens: 1_000_000,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    reasoningTokens: 0,
    totalTokens: 1_000_000,
  };
  const at = DONE;
  const priced = usageSlice({
    tokens,
    model: 'ollama/gpt-5.4',
    billing: 'local',
    seat: null,
    role: 'worker',
    sessionId: 's',
    recordedCostUsd: 0,
    at,
  });
  assert.equal(priced.billedUsd, 0);
  assert.equal(priced.valueUsd, 2.5);
  assert.equal(priced.unpricedReceipts, 0);
  assert.equal(priced.provider, 'ollama');
  const unrated = usageSlice({
    tokens,
    model: 'localsparks/deepseek-v4-flash',
    billing: 'local',
    seat: null,
    role: 'worker',
    sessionId: 's',
    recordedCostUsd: 0,
    at,
  });
  assert.equal(unrated.valueUsd, 0);
  assert.equal(unrated.unpricedReceipts, 1);
});

test('billing comes from declarative runner metadata and the structured provider route', () => {
  const run = makeRun(
    [
      receipt({
        role: 'primary',
        runner: 'pi',
        runnerSessionId: 'p1',
        model: 'litellm/gpt-5.4',
        totalTokens: 100,
        costUsd: 0.5,
      }),
      receipt({
        role: 'review',
        runner: 'pi',
        runnerSessionId: 'p2',
        model: 'localsparks/deepseek-v4-flash',
        totalTokens: 100,
        costUsd: 0,
      }),
    ],
    { metrics: { nudgeCount: 0, model: 'litellm/gpt-5.4', runner: 'pi' } },
  );
  const usage = buildAnalyticsRecord(run).usage;
  assert.ok(usage);
  const byRole = Object.fromEntries(usage.slices.map((s) => [s.role, s]));
  assert.equal(byRole.worker?.billing, 'metered');
  assert.equal(byRole.worker?.billedUsd, 0.5);
  assert.equal(byRole.review?.billing, 'local');
  assert.equal(byRole.review?.billedUsd, 0);
});

function runRecord(
  id: string,
  ts: string,
  value: number,
  overrides: Partial<RunAnalyticsRecord> = {},
): RunAnalyticsRecord {
  const base = buildAnalyticsRecord(
    makeRun(
      [
        receipt({
          role: 'primary',
          runnerSessionId: `w-${id}`,
          runner: 'pi',
          model: 'litellm/gpt-5.4',
          totalTokens: 100,
          cacheRead: 40,
          inputTokens: 60,
          costUsd: value,
        }),
      ],
      { id, completedAt: ts, updatedAt: ts },
    ),
  );
  return { ...base, ...overrides };
}

const sessionRecord: SessionAnalyticsRecord = {
  schemaVersion: 3,
  kind: 'session',
  ts: '2026-12-19T09:10:00.000Z',
  sessionId: 'chat-1',
  source: 'chat',
  project: 'beta',
  host: 'hostA',
  runner: 'claude',
  model: 'claude-opus-5',
  title: 'Chat',
  usage: usageFromSlices(
    [
      usageSlice({
        tokens: {
          inputTokens: 10,
          outputTokens: 10,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          reasoningTokens: 0,
          totalTokens: 20,
        },
        model: 'claude-opus-5',
        billing: 'subscription',
        seat: null,
        role: 'chat',
        sessionId: 'chat-1',
        recordedCostUsd: 0.25,
        at: '2026-12-19T09:10:00.000Z',
      }),
    ],
    0,
  ),
};

const NOW = '2026-12-19T12:00:00.000Z';
const corpus: AnalyticsRecord[] = [
  runRecord('old', '2026-12-18T09:00:00.000Z', 3), // previous 24h window
  runRecord('a', '2026-12-19T08:15:00.000Z', 1),
  runRecord('a', '2026-12-19T08:15:00.000Z', 2), // enrich rewrite: last record wins
  runRecord('b', '2026-12-19T10:45:00.000Z', 0.5, { project: 'beta', status: 'failed' }),
  sessionRecord,
  {
    ...runRecord('legacy', '2026-12-19T11:00:00.000Z', 0),
    schemaVersion: 2,
    usage: undefined,
    tokensByModel: { 'claude-opus-5': 700 },
  },
];

test('a 24h window buckets hourly, compares the prior window and rolls up native sessions', () => {
  const result = aggregateAnalytics(corpus, { window: '24h', include: ['cost'] }, NOW);
  const cost = result.cost;
  assert.ok(cost);
  assert.equal(cost.bucket, 'hour');
  assert.equal(cost.series.length, 24);
  assert.equal(cost.runs, 3);
  assert.equal(cost.sessions, 1);
  assert.equal(cost.totals.valueUsd, 2.75);
  assert.equal(cost.totals.billedUsd, 2.5);
  assert.equal(cost.previous?.valueUsd, 3);
  assert.equal(cost.previousRuns, 1);
  assert.equal(cost.failedValueUsd, 0.5);
  assert.equal(cost.failedUnpricedReceipts, 0);
  assert.equal(cost.meteredUnpricedReceipts, 0, 'the unpriced legacy tokens are not metered');
  assert.equal(cost.previousMeteredUnpricedReceipts, 0);
  assert.equal(cost.byFlow.chat?.valueUsd, 0.25);
  assert.deepEqual(
    cost.byProject.map((p) => [p.project, p.runs, p.sessions]),
    [
      ['alpha', 2, 0],
      ['beta', 1, 1],
    ],
  );
  assert.deepEqual(cost.coverage, { full: 3, partial: 0, tokensOnly: 1, legacyNoUsage: 0 });
  assert.equal(cost.totals.unpricedReceipts, 1, 'legacy tokens stay visible as unpriced');
  const hour = cost.series.find((b) => b.t === '2026-12-19T08:00:00.000Z');
  assert.equal(hour?.byBilling.metered.valueUsd, 2);
  assert.equal(cost.topRuns[0]?.runId, 'a');
  assert.equal(result.included?.includes('ops'), false);
  assert.equal(result.bottleneck.length, 0, 'ops work skipped when only cost is requested');
});

test('project and billing filters narrow the rollup; ranges over 48h bucket by day', () => {
  const cost = aggregateAnalytics(
    corpus,
    { window: '7d', include: ['cost'], projects: ['beta'], billing: ['subscription'] },
    NOW,
  ).cost;
  assert.ok(cost);
  assert.equal(cost.bucket, 'day');
  assert.equal(cost.runs, 0);
  assert.equal(cost.sessions, 1);
  assert.equal(cost.totals.valueUsd, 0.25);
  assert.equal(cost.totals.billedUsd, 0);
});

test('a conversation that served several phases is attributed to its primary phase', () => {
  const usage = buildAnalyticsRecord(
    makeRun([{ ...worker, roles: ['primary', 'review-fix'] }]),
  ).usage;
  assert.equal(usage?.slices[0]?.role, 'worker');
});

test('billing follows the provider route even when the receipt reports a bare model', () => {
  const usage = buildAnalyticsRecord(
    makeRun(
      [
        receipt({
          role: 'primary',
          runner: 'pi',
          runnerSessionId: 'bare',
          model: 'localsparks/gpt-5.4',
          actualModel: 'gpt-5.4',
          inputTokens: 1_000_000,
          totalTokens: 1_000_000,
          costUsd: 0,
        }),
      ],
      { metrics: { nudgeCount: 0, model: 'localsparks/gpt-5.4', runner: 'pi' } },
    ),
  ).usage;
  const slice = usage?.slices[0];
  assert.equal(slice?.billing, 'local');
  assert.equal(slice?.provider, 'localsparks');
  assert.equal(slice?.model, 'gpt-5.4');
  assert.equal(slice?.billedUsd, 0);
  assert.equal(slice?.valueUsd, 2.5, 'shadow value at the bare model reference rate');
});

test('a multi-model session splits into per-model slices that keep its subtotal', () => {
  const usage = buildAnalyticsRecord(
    makeRun([
      receipt({
        role: 'primary',
        runnerSessionId: 'mm',
        totalTokens: 1000,
        costUsd: 10,
        modelUsage: {
          'claude-opus-5': { inputTokens: 500, outputTokens: 300, totalTokens: 800, costUsd: 8 },
          'claude-haiku-5-5': {
            inputTokens: 150,
            outputTokens: 50,
            totalTokens: 200,
            costUsd: 2,
          },
        },
      }),
    ]),
  ).usage;
  assert.deepEqual(
    usage?.slices.map((s) => [s.model, s.valueUsd, s.totalTokens]),
    [
      ['claude-opus-5', 8, 800],
      ['claude-haiku-5-5', 2, 200],
    ],
  );
  assert.equal(usage?.totals.valueUsd, 10);
});

test('rebuilding the same run object after its receipts change uses the new receipts', () => {
  const run = makeRun([{ ...worker, costUsd: 4 }]);
  assert.equal(buildAnalyticsRecord(run).usage?.totals.valueUsd, 4);
  run.sessionUsage = [{ ...worker, costUsd: 7, measuredAt: '2026-12-18T10:40:00.000Z' }];
  assert.equal(buildAnalyticsRecord(run).usage?.totals.valueUsd, 7);
});

test('a long hourly request falls back to daily buckets and the series reconciles with totals', () => {
  const records = [
    runRecord('sep', '2026-09-02T10:00:00.000Z', 4),
    runRecord('dec', '2026-12-18T10:00:00.000Z', 6),
  ];
  const cost = aggregateAnalytics(
    records,
    {
      since: '2026-09-01T00:00:00.000Z',
      until: '2026-12-19T00:00:00.000Z',
      bucket: 'hour',
      include: ['cost'],
    },
    NOW,
  ).cost;
  assert.ok(cost);
  assert.equal(cost.bucket, 'day');
  const seriesValue = cost.series.reduce(
    (sum, b) => sum + Object.values(b.byBilling).reduce((s, p) => s + p.valueUsd, 0),
    0,
  );
  assert.equal(seriesValue, cost.totals.valueUsd);
  assert.equal(cost.totals.valueUsd, 10);
});

test('family runs that left the store keep their share across later lifetime readings', () => {
  const reviewer = (costUsd: number, totalTokens: number, measuredAt: string) =>
    receipt({ role: 'review', runnerSessionId: 'rv1', totalTokens, costUsd, measuredAt });
  const runA = makeRun([reviewer(4, 400, '2026-12-18T09:30:00.000Z')], {
    id: 'arch-a',
    createdAt: '2026-12-18T09:00:00.000Z',
    completedAt: '2026-12-18T09:40:00.000Z',
  });
  const runB = makeRun([reviewer(6, 700, '2026-12-18T10:30:00.000Z')], {
    id: 'arch-b',
    createdAt: '2026-12-18T10:00:00.000Z',
    completedAt: '2026-12-18T10:40:00.000Z',
  });
  const runC = makeRun([reviewer(9, 1000, '2026-12-18T11:30:00.000Z')], {
    id: 'arch-c',
    createdAt: '2026-12-18T11:00:00.000Z',
    completedAt: '2026-12-18T11:40:00.000Z',
  });
  const all = [runA, runB, runC];
  const recordA = buildAnalyticsRecord(runA, { familyRuns: all });
  // `arch-a` was archived: the live family is B and C; A re-enters through its sink record.
  const live = [runB, runC];
  const rebuild = (run: Run) =>
    buildAnalyticsRecord(run, {
      familyRuns: [...live, ...departedFamilyRuns([recordA], run, new Set(live.map((r) => r.id)))],
    });
  const values = [recordA, rebuild(runB), rebuild(runC)].map((r) => r.usage?.totals.valueUsd);
  assert.deepEqual(values, [4, 2, 3]);
  const cost = aggregateAnalytics(
    [recordA, rebuild(runB), rebuild(runC)],
    { include: ['cost'] },
    NOW,
  ).cost;
  assert.equal(cost?.totals.valueUsd, 9);
  assert.equal(cost?.totals.totalTokens, 1000);
});

test('a departed run never erases a later run delta of the same conversation', () => {
  const runA = makeRun(
    [receipt({ role: 'review', runnerSessionId: 'rv2', totalTokens: 500, costUsd: 5 })],
    { id: 'delta-a', createdAt: '2026-12-18T09:00:00.000Z' },
  );
  const runB = makeRun(
    [
      receipt({
        role: 'review',
        runnerSessionId: 'rv2',
        scope: 'run-delta',
        totalTokens: 100,
        costUsd: 1,
        measuredAt: '2026-12-18T10:30:00.000Z',
      }),
    ],
    { id: 'delta-b', createdAt: '2026-12-18T10:00:00.000Z' },
  );
  const recordA = buildAnalyticsRecord(runA, { familyRuns: [runA, runB] });
  const recordB = buildAnalyticsRecord(runB, {
    familyRuns: [runB, ...departedFamilyRuns([recordA], runB, new Set(['delta-b']))],
  });
  assert.equal(recordB.usage?.totals.valueUsd, 1);
});

test('a shared conversation with no growth records an empty usage block, not lifetime tokens', () => {
  const first = makeRun([worker], { id: 'still-a', createdAt: '2026-12-18T09:00:00.000Z' });
  const second = makeRun([{ ...worker, measuredAt: '2026-12-18T11:00:00.000Z' }], {
    id: 'still-b',
    createdAt: '2026-12-18T10:00:00.000Z',
    metrics: { nudgeCount: 0, model: 'claude-opus-5', runner: 'claude', sessionTotalTokens: 1000 },
  });
  const family = [first, second];
  const records = family.map((run) => buildAnalyticsRecord(run, { familyRuns: family }));
  assert.deepEqual(records[1]?.usage?.slices, []);
  const cost = aggregateAnalytics(records, { include: ['cost'] }, NOW).cost;
  assert.equal(cost?.totals.totalTokens, 1000, 'the unchanged conversation is counted once');
});

test('reviews recorded only on the ready decision are recovered, as run detail does', () => {
  const review: ReviewStatus = {
    id: 'rv-ready',
    runner: 'codex',
    mode: 'cold',
    loopNumber: 1,
    verdict: 'pass',
    unresolvedCount: 0,
    usage: receipt({ runner: 'codex', runnerSessionId: 'rv-ready', totalTokens: 90, costUsd: 3 }),
  };
  const prPackage = makeReadyGatePackage();
  const decision: RunDecision = {
    id: 'publish-gate',
    type: 'engine_human_gate',
    title: 'Ready',
    description: 'Ready',
    actions: [],
    createdAt: DONE,
    payload: {
      kind: 'ready',
      prNumber: null,
      repo: null,
      diffStat: prPackage.diffStat,
      workerReport: 'ready',
      branch: prPackage.branch,
      headSha: prPackage.headSha,
      artifactManifest: prPackage.evidenceManifest,
      prPackage,
      publicationTarget: 'ready',
      publicationStatus: 'not_published',
      reviewPolicy: prPackage.reviewPolicy,
      reviews: [review],
    },
  };
  // An unavailable canonical placeholder for the same reviewer must not hide the measured one.
  const placeholder = receipt({
    role: 'review',
    runner: 'codex',
    runnerSessionId: 'rv-ready',
    source: 'unavailable',
    error: 'capture failed',
  });
  const run = makeRun([worker, placeholder], { decisions: [decision] });
  const usage = buildAnalyticsRecord(run).usage;
  assert.equal(usage?.totals.valueUsd, 4.5);
  assert.match(runCostSummaryForRun(run)?.subtotal ?? '', /\$4\.50/);
});

test('a per-model breakdown that does not reproduce the receipt cost stays one slice', () => {
  const usage = buildAnalyticsRecord(
    makeRun([
      receipt({
        role: 'primary',
        runnerSessionId: 'mm-bad',
        totalTokens: 1000,
        costUsd: 10,
        modelUsage: {
          'claude-opus-5': { inputTokens: 500, outputTokens: 300, totalTokens: 800, costUsd: 8 },
          'claude-haiku-5-5': { inputTokens: 150, outputTokens: 50, totalTokens: 200, costUsd: 3 },
        },
      }),
    ]),
  ).usage;
  assert.equal(usage?.slices.length, 1);
  assert.equal(usage?.totals.valueUsd, 10);
  assert.equal(usage?.totals.receipts, 1);
});

test('an absurd custom range is framed by its records instead of allocating empty years', () => {
  const cost = aggregateAnalytics(
    [runRecord('far', '2026-12-18T10:00:00.000Z', 6)],
    { since: '2026-01-01T00:00:00.000Z', until: '9999-12-31T00:00:00.000Z', include: ['cost'] },
    NOW,
  ).cost;
  assert.ok(cost);
  assert.ok(cost.series.length <= 366, `series has ${cost.series.length} buckets`);
  const seriesValue = cost.series.reduce(
    (sum, b) => sum + Object.values(b.byBilling).reduce((s, p) => s + p.valueUsd, 0),
    0,
  );
  assert.equal(seriesValue, 6);
});

test('an unpriced multi-model receipt stays one unpriced slice', () => {
  const usage = buildAnalyticsRecord(
    makeRun([
      receipt({
        role: 'primary',
        runnerSessionId: 'mm-unpriced',
        totalTokens: 1000,
        costUsd: null,
        costStatus: 'unpriced',
        modelUsage: {
          'model-a': { inputTokens: 500, outputTokens: 300, totalTokens: 800 },
          'model-b': { inputTokens: 150, outputTokens: 50, totalTokens: 200 },
        },
      }),
    ]),
  ).usage;
  assert.equal(usage?.slices.length, 1);
  assert.equal(usage?.totals.receipts, 1);
  assert.equal(usage?.totals.unpricedReceipts, 1);
});
