// Zero-mock tests for the analytics usage block (schema v3) and the cost rollup.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import type {
  AnalyticsRecord,
  Run,
  RunAnalyticsRecord,
  RunnerSessionUsage,
  SessionAnalyticsRecord,
} from '@farmslot/protocol';
import { runCostSummaryForRun } from '@farmslot/review-dispatch';

import { aggregateAnalytics } from './analytics-aggregate.js';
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
  assert.equal(usage.slices.length, 2);
  assert.equal(usage.totals.valueUsd, 2.1);
  assert.equal(usage.totals.totalTokens, 1800);
  assert.equal(usage.coverage, 'full');
  assert.deepEqual(usage.slices.map((s) => s.role).sort(), ['review', 'worker']);
  assert.equal(usage.slices.find((s) => s.role === 'worker')?.seat, 'seat-a');
  assert.equal(usage.slices.find((s) => s.role === 'review')?.seat, null);
  // Subscription work is never billed; its value is a shadow amount.
  assert.equal(usage.totals.billedUsd, 0);
  assert.match(runCostSummaryForRun(run)?.subtotal ?? '', /\$2\.10/);
});

test('a warm-handoff lifetime owned by an earlier run is left to that run', () => {
  const inherited = receipt({
    role: 'primary',
    runnerSessionId: 'w0',
    includesPriorRunLifetime: true,
    totalTokens: 9000,
    costUsd: 9,
  });
  const usage = buildAnalyticsRecord(makeRun([worker, inherited])).usage;
  assert.ok(usage);
  assert.equal(usage.sharedSessions, 1);
  assert.equal(usage.totals.valueUsd, 1.5);
  assert.equal(usage.coverage, 'partial');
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
