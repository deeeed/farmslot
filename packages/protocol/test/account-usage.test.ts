import assert from 'node:assert/strict';
import test from 'node:test';

import {
  type AccountUsageCounters,
  type AccountUsageSegment,
  extendAccountUsage,
  splitUsageByAccount,
} from '../src/runs/account-usage.js';

const A = 'acct_aaaaaaaaaaaaaaaaaaaaaaaa';
const B = 'acct_bbbbbbbbbbbbbbbbbbbbbbbb';

function used(tokens: number): AccountUsageCounters {
  return {
    inputTokens: tokens,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    reasoningTokens: 0,
    totalTokens: tokens,
    costUsd: tokens / 100,
  };
}

function readings(...steps: [string | null, number][]): AccountUsageSegment[] {
  return steps.reduce<AccountUsageSegment[]>(
    (segments, [ref, tokens]) => extendAccountUsage(segments, ref, used(tokens), true),
    [],
  );
}

const split = (total: number, segments: AccountUsageSegment[] | undefined) =>
  splitUsageByAccount(used(total), segments).map(({ accountRef, usage }) => [
    accountRef,
    usage.totalTokens,
    usage.costUsd === null ? null : Number(usage.costUsd.toFixed(6)),
  ]);

test('a switch with a reading on both sides charges each account its own turns', () => {
  // Settled on A at 100, switched, re-read at 100 on B, then 50 more.
  assert.deepEqual(split(150, readings([A, 100], [B, 100], [B, 150])), [
    [A, 100, 1],
    [B, 50, 0.5],
  ]);
});

test('growth across an unobserved change belongs to nobody', () => {
  assert.deepEqual(split(200, readings([A, 100], [B, 180], [B, 200])), [
    [A, 100, 1],
    [null, 80, 0.8],
    [B, 20, 0.2],
  ]);
});

test('a session first seen midway is not charged for what came before', () => {
  const segments = extendAccountUsage(undefined, A, used(70), false);
  assert.deepEqual(split(100, extendAccountUsage(segments, A, used(100), false)), [
    [null, 70, 0.7],
    [A, 30, 0.3],
  ]);
});

test('without segments, or with ones the total contradicts, nothing is guessed', () => {
  assert.deepEqual(split(100, undefined), [[null, 100, 1]]);
  assert.deepEqual(split(120, readings([A, 100], [B, 100], [B, 150])), [[null, 120, 1.2]]);
});

test('a late partial reading takes nothing back', () => {
  assert.deepEqual(readings([A, 100], [A, 40]), readings([A, 100]));
});
