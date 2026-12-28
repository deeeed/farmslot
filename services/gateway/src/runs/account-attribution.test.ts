// Zero-mock tests: references, live attribution of chats and runs, and the per-account rollup.
import assert from 'node:assert/strict';
import { statSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { after, test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import {
  ACCOUNT_REF_PATTERN,
  formatUsageValue,
  type AnalyticsRecord,
  type LiveSessionUsage,
  type ProviderRunnerAccountStatus,
  type Run,
} from '@farmslot/protocol';

import { isolatedTestPath } from '../core/isolated-test-path.js';
import { bindSlotCheckouts } from '../fleet/slot-storage.js';
import { accountRefFor, withAccountRefs } from '../runners/account-refs.js';
import { recordMachineSeatIdentities } from '../runners/seat-identity-cache.js';

import {
  accountUsageForLive,
  type AttributedSession,
  flushAccountAttribution,
  noteNativeAccountUsage,
  startAccountAttribution,
} from './account-attribution.js';
import { aggregateAnalytics } from './analytics-aggregate.js';
import { buildAnalyticsRecord } from './analytics-record.js';
import { buildSessionAnalyticsRecord } from './analytics-session.js';
import { analyticsDir } from './analytics-sink.js';

const NODE = 'hostA';
const NOW = '2026-12-19T00:00:00.000Z';
const ANN = 'claude:ann@example.test';
const BOB = 'claude:bob@example.test';

const seat = (profile: string, email: string) => ({
  accountEmail: email,
  remainingPercent: null,
  usedPercent: null,
  resetsAt: null,
  loginMethod: null,
  source: 'native-rpc',
  seat: { profile, active: profile === 'ambient' },
});

const claudeSeats: ProviderRunnerAccountStatus = {
  runner: 'claude',
  status: 'ambient',
  activeLabel: 'ambient',
  seats: [seat('ambient', 'ann@example.test'), seat('work', 'bob@example.test')],
};
recordMachineSeatIdentities(NODE, [claudeSeats]);
bindSlotCheckouts([
  {
    project: 'alpha',
    machine: NODE,
    host: `${NODE}.invalid`,
    platform: 'darwin',
    os: 'macos',
    sshUser: 'tester',
    slots: [
      {
        id: `${NODE}-alpha-1`,
        project: 'alpha',
        repo: '/tmp/alpha-1',
        session: 'alpha-1',
        enabled: true,
        mode: 'dispatch',
      },
    ],
  },
]);
after(() => bindSlotCheckouts([]));
const beforeTracking = new Date(Date.now() - 1_000).toISOString();
await startAccountAttribution();
const afterTracking = new Date().toISOString();
// So that tracking started by the first reading instead would begin measurably later.
await delay(5);

function live(tokens: number, sessionId = 's1'): LiveSessionUsage {
  return {
    sessionKey: JSON.stringify(['claude', sessionId]),
    runner: 'claude',
    runnerSessionId: sessionId,
    model: 'claude-opus-5',
    available: true,
    inputTokens: tokens,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    reasoningTokens: 0,
    totalTokens: tokens,
    costUsd: tokens / 100,
    costSource: 'reported',
    observedAt: '2026-12-18T10:30:00.000Z',
  } as LiveSessionUsage;
}

const chat = (id: string, tokens: number, profileId?: string): AttributedSession => ({
  id,
  runner: 'claude',
  ...(profileId ? { profileId } : {}),
  liveUsage: live(tokens, id),
  startedAt: new Date().toISOString(),
});

test('references are keyed, stable, opaque and private', () => {
  const ref = accountRefFor(ANN);
  assert.match(ref, ACCOUNT_REF_PATTERN);
  assert.equal(accountRefFor(' Claude:Ann@example.test '), ref);
  assert.notEqual(accountRefFor(BOB), ref);
  const key = path.join(isolatedTestPath('farmslot-test-account-ref'), 'account-ref.key');
  assert.equal(statSync(key).mode & 0o777, 0o600);
});

test('snapshots carry a reference per login and never merge unidentified ones', () => {
  const nameless: ProviderRunnerAccountStatus = {
    runner: 'antigravity',
    status: 'ambient',
    activeLabel: 'ambient',
    usage: { ...seat('ambient', ''), accountEmail: null },
  };
  const { machines } = withAccountRefs({
    checkedAt: '',
    machines: ['a', 'b'].map((machine) => ({
      machine,
      checkedAt: '',
      runners: [claudeSeats, nameless],
    })),
  });
  const [a, b] = machines.map(({ runners }) => runners);
  assert.equal(a?.[0]?.seats?.[0]?.accountRef, accountRefFor(ANN));
  assert.equal(a?.[0]?.seats?.[1]?.accountRef, b?.[0]?.seats?.[1]?.accountRef);
  assert.match(a?.[1]?.usage?.accountRef ?? '', ACCOUNT_REF_PATTERN);
  assert.notEqual(a?.[1]?.usage?.accountRef, b?.[1]?.usage?.accountRef);
});

test('a chat that switches profile midway charges both accounts, and the record says so', async () => {
  await noteNativeAccountUsage(NODE, chat('switcher', 60));
  await noteNativeAccountUsage(NODE, chat('switcher', 100));
  await noteNativeAccountUsage(NODE, chat('switcher', 100, 'work'));
  const accounts = await noteNativeAccountUsage(NODE, chat('switcher', 150, 'work'));
  assert.deepEqual(
    accounts?.map(({ accountRef, through }) => [accountRef, through.totalTokens]),
    [
      [accountRefFor(ANN), 100],
      [accountRefFor(BOB), 150],
    ],
  );
  const record = buildSessionAnalyticsRecord(
    { ...chat('switcher', 150, 'work'), executionNodeId: NODE } as never,
    'chat',
    { project: 'alpha', host: NODE, ts: '2026-12-18T11:00:00.000Z', accounts },
  );
  assert.ok(record);
  const { cost } = aggregateAnalytics([record], { include: ['cost'] }, NOW);
  assert.deepEqual(
    cost?.byAccount?.map(({ accountRef, totalTokens, valueUsd, receipts }) => [
      accountRef,
      totalTokens,
      valueUsd,
      receipts,
    ]),
    [
      [accountRefFor(ANN), 100, 1, 1],
      [accountRefFor(BOB), 50, 0.5, 0],
    ],
  );
  assert.equal(cost?.totals.receipts, 1);
  assert.doesNotMatch(JSON.stringify([record, cost]), /example\.test/);
});

test('only a chat started since the gateway began watching is charged from its first turn', async () => {
  const refs = async (session: AttributedSession) =>
    (await noteNativeAccountUsage(NODE, session))?.map(({ accountRef }) => accountRef);
  assert.deepEqual(await refs({ ...chat('first', 10), startedAt: afterTracking }), [
    accountRefFor(ANN),
  ]);
  // What it used before it was first seen belongs to nobody; only later growth has an account.
  const older = { ...chat('older', 10), startedAt: beforeTracking };
  assert.deepEqual(await refs(older), [null, accountRefFor(ANN)]);
});

test('an account whose part of a receipt has no price shows as unpriced, not free', async () => {
  const unpriced = (tokens: number, profileId?: string): AttributedSession => {
    const session = chat('unpriced', tokens, profileId);
    return {
      ...session,
      liveUsage: { ...live(tokens, 'unpriced'), model: 'claude-unlisted', costUsd: null },
    };
  };
  await noteNativeAccountUsage(NODE, unpriced(100));
  await noteNativeAccountUsage(NODE, unpriced(100, 'work'));
  const last = unpriced(150, 'work');
  const accounts = await noteNativeAccountUsage(NODE, last);
  const record = buildSessionAnalyticsRecord({ ...last, executionNodeId: NODE } as never, 'chat', {
    project: 'alpha',
    host: NODE,
    ts: '2026-12-18T11:00:00.000Z',
    accounts,
  });
  assert.ok(record);
  const { cost } = aggregateAnalytics([record], { include: ['cost'] }, NOW);
  assert.deepEqual(cost?.byAccount?.map((row) => [row.totalTokens, formatUsageValue(row)]).sort(), [
    [100, 'unpriced'],
    [50, 'unpriced'],
  ]);
  assert.deepEqual([cost?.totals.receipts, cost?.totals.unpricedReceipts], [1, 1]);
});

test('unknown seats and custom environments stay unattributed', async () => {
  for (const session of [
    chat('unknown-seat', 10, 'nobody'),
    { ...chat('custom', 10), customEnvironment: true as const },
  ]) {
    const segments = await noteNativeAccountUsage(NODE, session);
    assert.deepEqual(
      segments?.map(({ accountRef }) => accountRef),
      [null],
    );
  }
});

test('stored attribution holds references, not identities', async () => {
  await noteNativeAccountUsage(NODE, chat('stored', 10));
  await flushAccountAttribution();
  const text = await readFile(path.join(analyticsDir(), 'account-attribution.json'), 'utf8');
  assert.match(text, new RegExp(accountRefFor(ANN)));
  assert.doesNotMatch(text, /example\.test/);
});

function run(fields: Partial<Run> = {}): Run {
  return {
    id: 'attributed-run',
    familyId: 'fam',
    lane: 'production',
    flowType: 'dev',
    status: 'implementing',
    project: 'alpha',
    ticketOrPr: 'ALPHA-1',
    slotId: `${NODE}-alpha-1`,
    branch: 'feat/x',
    taskFile: '.task/TASK.md',
    steps: [],
    decisions: [],
    metrics: {
      nudgeCount: 0,
      runner: 'claude',
      model: 'claude-opus-5',
      providerAccountLabel: 'work',
    },
    createdAt: '2026-12-18T10:00:00.000Z',
    updatedAt: '2026-12-18T10:30:00.000Z',
    ...fields,
  } as Run;
}

test('a run records its account while it works, and older runs stay unattributed', () => {
  const ref = accountRefFor(BOB);
  const working = run();
  const { accountUsage } = accountUsageForLive(working, live(100));
  const segments = Object.values(accountUsage ?? {})[0];
  assert.deepEqual(
    segments?.map(({ accountRef }) => accountRef),
    [ref],
  );
  const done = {
    status: 'done' as const,
    completedAt: '2026-12-18T10:30:00.000Z',
    sessionUsage: [
      {
        measuredAt: '2026-12-18T10:30:00.000Z',
        source: 'runner-transcript' as const,
        scope: 'session-total' as const,
        runner: 'claude',
        runnerSessionId: 's1',
        model: 'claude-opus-5',
        inputTokens: 120,
        totalTokens: 120,
        costUsd: 1.2,
        costStatus: 'estimated' as const,
      },
    ],
  };
  const records: AnalyticsRecord[] = [
    buildAnalyticsRecord(run({ ...done, accountUsage })),
    buildAnalyticsRecord(run({ ...done, id: 'older-run', familyId: 'older' })),
  ];
  const { cost } = aggregateAnalytics(records, { include: ['cost'] }, NOW);
  assert.deepEqual(
    cost?.byAccount?.map(({ accountRef, totalTokens }) => [accountRef, totalTokens]),
    [
      [ref, 120],
      [null, 120],
    ],
  );
  // A receipt read long after the end cannot tell which account the run used.
  const late = accountUsageForLive(run(done), live(100)).accountUsage;
  assert.equal(Object.values(late ?? {})[0]?.[0]?.accountRef, null);
});
