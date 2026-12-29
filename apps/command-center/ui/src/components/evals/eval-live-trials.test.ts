import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  type EvalBenchTrial,
  type EvalDatasetCase,
  type EvalDatasetGetResult,
  type EvalPackageSource,
  type EvalTrialRow,
  evalTrialTarget,
} from '@farmslot/protocol';
import { validViewRoute } from '@farmslot/protocol/surfaces/view-links';

import {
  EVAL_LIVE_SCOPE,
  evalDatasetTrials,
  evalLiveBaseline,
  evalUsageLines,
  indexEvalTrials,
} from './eval-live-trials.js';

const A = 'a'.repeat(40);
const B = 'b'.repeat(40);

interface TrialInput {
  id: string;
  repo?: string;
  pr?: number;
  base?: string;
  flow?: EvalTrialRow['flowType'];
  caseId?: string;
  suiteId?: string;
  createdAt?: string;
  range?: { baseCommit: string; headCommit: string };
}
function trial(input: TrialInput): EvalTrialRow {
  return {
    id: input.id,
    project: 'demo',
    familyId: input.id,
    ticketOrPr: 'EVAL-40A1B2C3D4E5',
    flowType: input.flow ?? 'fix-bug',
    completionPolicy: 'artifact-only',
    status: 'done',
    createdAt: input.createdAt ?? '2026-12-01T00:00:00.000Z',
    startRef: {
      requestedRef: input.base ?? 'main',
      resolvedSha: input.base,
      source: { kind: 'manual' },
    },
    engineState: {
      evalExperiment: {
        ...(input.suiteId ? { suiteId: input.suiteId } : {}),
        display: {
          caseId: input.caseId ?? `experiment-case-${input.id}`,
          caseLabel: 'case',
          sourceKind: input.pr ? 'merged-pr' : 'git-ref',
          ...(input.repo ? { sourceRepo: input.repo } : {}),
          ...(input.pr ? { sourcePrNumber: input.pr } : {}),
          ...(input.range ? { reviewRange: input.range } : {}),
          armLibraries: [],
          blind: true,
          taskSummary: '',
        },
      },
    },
  };
}

function dataset(
  datasetId: string,
  cases: [string, EvalPackageSource, Partial<EvalDatasetCase>?][],
): EvalDatasetGetResult {
  const record = {
    version: 1,
    project: 'demo',
    createdAt: '2026-01-01',
    updatedAt: '2026-01-02',
  } as const;
  return {
    dataset: { ...record, kind: 'eval-dataset', datasetId, label: datasetId, items: [] },
    cases: cases.map(([caseId, source, extra]) => ({
      ...record,
      kind: 'eval-case',
      caseId,
      source,
      taskProfile: 'fix-bug',
      objectiveHash: 'digest',
      candidateStrategies: [],
      ...extra,
    })),
  };
}
const pr = (prNumber: number, baseSha?: string): EvalPackageSource => ({
  kind: 'merged-pr',
  repo: 'Demo/App',
  prNumber,
  ...(baseSha ? { baseSha } : {}),
});
const count = (runs: EvalTrialRow[], data: EvalDatasetGetResult, stored: string[] = []) => {
  const found = evalDatasetTrials(indexEvalTrials(runs, [data.dataset.datasetId, ...stored]), data);
  return {
    all: found.all.map((run) => run.id),
    byCase: Object.fromEntries(
      [...found.byCase].map(([caseId, trials]) => [caseId, trials.map((run) => run.id)]),
    ),
  };
};

test('a trial without a dataset matches a case by repository, PR and profile', () => {
  const data = dataset('suite', [
    ['one', pr(1)],
    ['two', pr(2)],
  ]);
  const runs = [
    trial({ id: 'old', repo: 'demo/app', pr: 1, base: A }),
    trial({ id: 'new', repo: 'DEMO/app', pr: 1, base: B, createdAt: '2026-12-02T00:00:00.000Z' }),
    trial({ id: 'other-pr', repo: 'demo/app', pr: 3 }),
    trial({ id: 'other-repo', repo: 'demo/other', pr: 1 }),
    trial({ id: 'other-profile', repo: 'demo/app', pr: 1, flow: 'qa' }),
  ];
  assert.deepEqual(count(runs, data), {
    all: ['new', 'old'],
    byCase: { one: ['new', 'old'], two: [] },
  });
});

test('a merged PR is one case whatever base its trials started from', () => {
  const data = dataset('suite', [['one', pr(1, A)]]);
  assert.deepEqual(count([trial({ id: 'x', repo: 'demo/app', pr: 1, base: B })], data).all, ['x']);
});

test('a trial of another project is never counted', () => {
  const data = dataset('suite', [['one', pr(1)]]);
  const run = { ...trial({ id: 'x', repo: 'demo/app', pr: 1 }), project: 'web' };
  assert.deepEqual(count([run], data).all, []);
});

test('a trial that names one of two cases on a PR counts only for that one', () => {
  const data = dataset('suite', [
    ['Total', pr(1)],
    ['Tax', pr(1), { objectiveHash: 'other' }],
  ]);
  const runs = [
    trial({ id: 'named', repo: 'demo/app', pr: 1, caseId: 'total', suiteId: 'suite' }),
    trial({ id: 'unnamed', repo: 'demo/app', pr: 1 }),
  ];
  const { byCase } = count(runs, data);
  assert.deepEqual([...byCase.Total].sort(), ['named', 'unnamed']);
  assert.deepEqual(byCase.Tax, ['unnamed']);
});

test('a pinned ref is told by its base commit, and never by one shared with a PR', () => {
  const data = dataset('suite', [
    ['pinned', { kind: 'git-ref', ref: 'main', repository: 'demo/app', baseSha: A }],
  ]);
  const runs = [
    trial({ id: 'same', repo: 'demo/app', base: A.toUpperCase() }),
    trial({ id: 'other-base', repo: 'demo/app', base: B }),
    trial({ id: 'pr', repo: 'demo/app', pr: 9, base: A }),
  ];
  assert.deepEqual(count(runs, data).all, ['same']);
});

test('an explicit stored dataset owns its trials, and an unknown id falls back to the target', () => {
  const data = dataset('suite', [['one', pr(1)]]);
  const runs = [
    trial({ id: 'mine', repo: 'demo/app', pr: 1, suiteId: 'suite' }),
    trial({ id: 'theirs', repo: 'demo/app', pr: 1, suiteId: 'other' }),
    trial({ id: 'unstored', repo: 'demo/app', pr: 1, suiteId: 'long-gone' }),
    trial({ id: 'removed-case', repo: 'demo/app', pr: 8, suiteId: 'suite' }),
  ];
  const found = count(runs, data, ['other']);
  assert.deepEqual([...found.all].sort(), ['mine', 'removed-case', 'unstored']);
  assert.deepEqual([...found.byCase.one].sort(), ['mine', 'unstored']);
});

test('review trials of one PR are told apart by their range', () => {
  const range = { baseCommit: A, headCommit: B };
  const data = dataset('suite', [['review', pr(1), { taskProfile: 'review', ...range }]]);
  const runs = [
    trial({ id: 'same', repo: 'demo/app', pr: 1, flow: 'dev', range }),
    trial({
      id: 'other',
      repo: 'demo/app',
      pr: 1,
      flow: 'dev',
      range: { baseCommit: B, headCommit: A },
    }),
  ];
  assert.deepEqual(count(runs, data).all, ['same']);
});

test('a case without a repository matches by its id, and archived runs never count', () => {
  const data = dataset('suite', [['kept', { kind: 'prior-run', runId: 'run-1' }]]);
  const runs = [
    trial({ id: 'same', caseId: 'kept' }),
    { ...trial({ id: 'archived', caseId: 'kept' }), archivedAt: '2026-12-03' },
  ];
  assert.deepEqual(count(runs, data).all, ['same']);
});

test('a target without a full commit records no base', () => {
  assert.equal(evalTrialTarget(trial({ id: 'x', repo: 'demo/app' })).baseSha, null);
});

test('the scoped live matrix is a valid link', () => {
  assert.ok(
    validViewRoute(
      `#evals?view=results&evalMode=live&dataset=suite&evalCase=one&${EVAL_LIVE_SCOPE.key}=dataset`,
    ),
  );
});

test('live trials compare with the pinned trial, else the archived baseline, else the first done', () => {
  const run = (id: string, day: number, status: 'done' | 'monitoring' | 'failed' = 'done') => ({
    id,
    status,
    createdAt: `2026-12-0${day}T00:00:00.000Z`,
    metrics: { durationMs: day * 60_000, sessionTurns: day, costEstimate: day },
  });
  const trials = [run('late', 4), run('running', 3, 'monitoring'), run('first', 2)];
  trials.push(run('broken', 1, 'failed'));
  const usage = { wallMinutes: 9, turns: 9, costUsd: null };
  const archive = (count: number) => ({
    label: 'Wave 1',
    trials: Array.from({ length: count }, () => ({ usage }) as Pick<EvalBenchTrial, 'usage'>),
  });
  const base = (pinned: string, archived?: ReturnType<typeof archive>) =>
    evalLiveBaseline(trials, pinned, archived, (entry) => entry.id);
  assert.equal(base('late', archive(1))?.runId, 'late');
  assert.deepEqual(base('', archive(1)), {
    label: 'Wave 1 (archived)',
    usage: { minutes: 9, turns: 9, costUsd: null },
  });
  // Several archived trials are no single baseline, and a failed trial is never a default one.
  assert.equal(base('', archive(2))?.runId, 'first');
  assert.equal(base('another arm')?.runId, 'first');
  assert.equal(base('running')?.usage, undefined, 'a running trial has only partial totals');
  assert.equal(
    evalLiveBaseline([trials[1]], '', undefined, () => ''),
    null,
  );
});

test('usage shows signed differences, and none for what was not recorded', () => {
  const base = { minutes: 10, turns: 20, costUsd: 0.5 };
  const seen = (...args: Parameters<typeof evalUsageLines>) =>
    evalUsageLines(...args).map(({ text, delta, better }) => [text, delta, better]);
  assert.deepEqual(seen({ minutes: 7.5, turns: 26, costUsd: 0.50001 }, base), [
    ['7.5 min', '−2.5 min', true],
    ['26 turns', '+6 turns', false],
    ['Est. $0.5000', 'same', null],
  ]);
  assert.deepEqual(seen({ minutes: null, turns: 0, costUsd: null }, { ...base, turns: null }), [
    ['Duration not recorded', '', null],
    ['0 turns', '', null],
    ['Unmetered', '', null],
  ]);
});
