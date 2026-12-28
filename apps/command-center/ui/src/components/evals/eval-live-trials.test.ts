import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { EvalDatasetCase, EvalDatasetGetResult, EvalPackageSource } from '@farmslot/protocol';
import { validViewRoute } from '@farmslot/protocol/surfaces/view-links';

import {
  EVAL_LIVE_SCOPE,
  evalDatasetTrials,
  type EvalTrialRow,
  evalTrialTarget,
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

test('a trial without a dataset matches a case by repository and PR, whatever its profile', () => {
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
    all: ['new', 'old', 'other-profile'],
    byCase: { one: ['new', 'old', 'other-profile'], two: [] },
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

test('two cases on a PR both show its history, and the dataset counts each trial once', () => {
  const data = dataset('suite', [
    ['Total', pr(1)],
    ['Tax', pr(1), { objectiveHash: 'other' }],
  ]);
  const run = trial({ id: 'named', repo: 'demo/app', pr: 1, caseId: 'total', suiteId: 'suite' });
  assert.deepEqual(count([run], data), {
    all: ['named'],
    byCase: { Total: ['named'], Tax: ['named'] },
  });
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

test('a trial that names an old wave, not a stored dataset, matches by its target', () => {
  const data = dataset('suite', [
    ['one', pr(1)],
    ['pinned', { kind: 'git-ref', ref: 'main', repository: 'demo/app', baseSha: A }],
  ]);
  const runs = [
    trial({ id: 'wave-pr', repo: 'demo/app', pr: 1, suiteId: 'dec-wave-1' }),
    trial({ id: 'wave-ref', repo: 'demo/app', base: A, suiteId: 'dec-wave-1' }),
  ];
  assert.deepEqual(count(runs, data), {
    all: ['wave-pr', 'wave-ref'],
    byCase: { one: ['wave-pr'], pinned: ['wave-ref'] },
  });
});

test('a trial whose dataset id is null matches by its target', () => {
  const run = trial({ id: 'x', repo: 'demo/app', pr: 1 });
  assert.equal(evalTrialTarget(run).datasetId, null);
  assert.deepEqual(count([run], dataset('suite', [['one', pr(1)]])).all, ['x']);
});

test('a trial of another stored dataset stays off this card and shows in the case history', () => {
  const data = dataset('suite', [['one', pr(1)]]);
  const runs = [
    trial({ id: 'mine', repo: 'demo/app', pr: 1, suiteId: 'suite' }),
    trial({ id: 'theirs', repo: 'demo/app', pr: 1, suiteId: 'other' }),
    trial({ id: 'removed-case', repo: 'demo/app', pr: 8, suiteId: 'suite' }),
  ];
  assert.deepEqual(count(runs, data, ['other']), {
    all: ['mine', 'removed-case'],
    byCase: { one: ['mine', 'theirs'] },
  });
  assert.deepEqual(count(runs, dataset('other', [['same', pr(1)]]), ['suite']).all, ['theirs']);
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
