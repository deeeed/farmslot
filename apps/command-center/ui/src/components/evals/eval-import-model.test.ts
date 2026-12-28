import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { EvalCase, EvalDatasetGetResult } from '@farmslot/protocol';

import {
  evalImportCase,
  evalImportDestinationProblem,
  evalImportSources,
  evalImportStoredCase,
  evalImportTargets,
  evalStoredCaseFields,
  filterEvalImportTargets,
} from './eval-import-model.js';
import type { EvalTrialRow } from './eval-live-trials.js';

const A = 'a'.repeat(40);
const B = 'b'.repeat(40);

function trial(id: string, pr: number, extra: Partial<EvalTrialRow> = {}, base = A): EvalTrialRow {
  return {
    id,
    project: 'demo',
    familyId: `family-${id}`,
    ticketOrPr: 'EVAL-40A1B2C3D4E5',
    flowType: 'fix-bug',
    completionPolicy: 'artifact-only',
    status: 'done',
    createdAt: '2026-12-01T00:00:00.000Z',
    startRef: { requestedRef: base, resolvedSha: base, source: { kind: 'manual' } },
    engineState: {
      evalExperiment: {
        display: {
          caseId: `case-${id}`,
          caseLabel: `demo/app#${pr}`,
          sourceKind: 'merged-pr',
          sourceRepo: 'demo/app',
          sourcePrNumber: pr,
          sourceTitle: `Fix number ${pr}`,
          armLibraries: [],
          blind: true,
          taskSummary: '',
        },
      },
    },
    ...extra,
  };
}
const stored: EvalDatasetGetResult = {
  dataset: {
    version: 1,
    kind: 'eval-dataset',
    datasetId: 'suite',
    project: 'demo',
    label: 'Suite',
    createdAt: '2026-01-01',
    updatedAt: '2026-01-02',
    items: [],
  },
  cases: [
    {
      version: 1,
      kind: 'eval-case',
      caseId: 'one',
      project: 'demo',
      taskProfile: 'fix-bug',
      source: { kind: 'merged-pr', repo: 'demo/app', prNumber: 1 },
      objectiveHash: 'digest',
      createdAt: '2026-01-01',
      updatedAt: '2026-01-02',
      candidateStrategies: [],
    },
  ],
};
const all = { search: '', project: '', includeSaved: true };

test('trials group by repository, PR, base and profile, the newest target first', () => {
  const rows = evalImportTargets(
    [
      trial('a', 1),
      trial('b', 1, { createdAt: '2026-12-03T00:00:00.000Z', status: 'failed' }),
      trial('other-base', 1, {}, B),
      trial('proof', 1, { flowType: 'qa' }),
      trial('late', 2, { createdAt: '2026-12-09T00:00:00.000Z' }),
      { ...trial('ordinary', 3), engineState: {} },
    ],
    [],
  );
  assert.deepEqual(
    rows.map((row) => [row.reference, row.taskProfile, row.runs.map((run) => run.id).join()]),
    [
      ['demo/app#2', 'fix-bug', 'late'],
      ['demo/app#1', 'fix-bug', 'b,a'],
      ['demo/app#1', 'fix-bug', 'other-base'],
      ['demo/app#1', 'proof', 'proof'],
    ],
  );
});

test('a stored target names its datasets and hides until asked for', () => {
  const rows = evalImportTargets([trial('a', 1), trial('b', 2)], [stored]);
  assert.deepEqual(
    rows.map((row) => row.savedIn),
    [['Suite'], []],
  );
  const shown = (filter: Partial<typeof all>) =>
    filterEvalImportTargets(rows, { ...all, ...filter }).map((row) => row.reference);
  assert.deepEqual(shown({ includeSaved: false }), ['demo/app#2']);
  assert.deepEqual(shown({}), ['demo/app#1', 'demo/app#2']);
  assert.deepEqual(shown({ search: 'suite NUMBER' }), ['demo/app#1']);
  assert.deepEqual(shown({ project: 'elsewhere' }), []);
});

test('one source run per experiment is read, the newest first', () => {
  const [row] = evalImportTargets(
    [
      trial('a', 1, { familyId: 'x' }),
      trial('b', 1, { familyId: 'x', createdAt: '2026-12-02T00:00:00.000Z' }),
      trial('c', 1, { familyId: 'y' }),
    ],
    [],
  );
  assert.deepEqual(
    evalImportSources(row).map((run) => run.id),
    ['b', 'c'],
  );
});

const evalCase: EvalCase = {
  caseId: 'case',
  source: { kind: 'merged-pr', repo: 'demo/app', prNumber: 1 },
  taskProfile: 'fix-bug',
  objectiveHash: 'digest',
  problemStatement: 'Keep the total right.',
  referencePackageId: 'package',
  referencePackageHash: 'hash',
  referencePackagePath: '/reference.json',
};

test('an import keeps the recorded problem and digest, and nothing of the reference answer', () => {
  assert.deepEqual(evalImportCase(evalCase, 'Fix it', 'demo').fields, {
    source: evalCase.source,
    taskProfile: 'fix-bug',
    label: 'Fix it',
    problemStatement: 'Keep the total right.',
    objectiveHash: 'digest',
    metadata: { prUrl: 'https://github.com/demo/app/pull/1' },
  });
});

test('an import keeps the commits and ticket its run recorded, and metadata set by hand', () => {
  const source = {
    kind: 'merged-pr',
    repo: 'demo/app',
    prNumber: 1,
    baseSha: A,
    mergeCommitSha: B,
    mergedAt: '2026-02-03T00:00:00Z',
  } as const;
  const run = {
    ticketOrPr: 'EVAL-40A1B2C3D4E5',
    linkedTicketRefs: ['SHOP-42'],
    links: [{ label: 'Jira', url: 'https://jira.example.com/browse/SHOP-42' }],
  };
  const byHand = { ...evalCase, source, metadata: { split: 'dev', jiraKey: 'SHOP-7' } };
  const metadata = (stored: EvalCase) => evalImportCase(stored, 'Fix it', 'demo', run).fields;
  assert.deepEqual(metadata({ ...evalCase, source })?.metadata, {
    prUrl: 'https://github.com/demo/app/pull/1',
    jiraKey: 'SHOP-42',
    jiraUrl: 'https://jira.example.com/browse/SHOP-42',
    baseSha: A,
    mergeCommitSha: B,
    mergedAt: '2026-02-03T00:00:00Z',
  });
  assert.equal(metadata(byHand)?.metadata?.jiraKey, 'SHOP-7');
  assert.equal(metadata(byHand)?.metadata?.jiraUrl, undefined, 'not the address of SHOP-42');
  const sameTicket = { ...byHand, metadata: { jiraKey: 'SHOP-42' } };
  assert.match(String(metadata(sameTicket)?.metadata?.jiraUrl), /SHOP-42$/);
  const otherUrl = { ...byHand, metadata: { jiraUrl: 'https://jira.example.com/browse/SHOP-7' } };
  assert.equal(metadata(otherUrl)?.metadata?.jiraKey, undefined, 'nor its key beside another URL');
  assert.equal(metadata(byHand)?.metadata?.split, 'dev');
  assert.equal(metadata(byHand)?.objectiveHash, evalCase.objectiveHash);
  assert.equal(metadata(byHand)?.problemStatement, evalCase.problemStatement);
});

test('an import without a repository keeps the id its trials recorded', () => {
  const source = { kind: 'prior-run', runId: 'run-1' } as const;
  const { fields } = evalImportCase({ ...evalCase, source }, 'Fix it', 'demo');
  assert.equal(fields?.caseId, 'case');
});

test('a stored case is reused only for the same project, target and problem', () => {
  const [entry] = stored.cases;
  const { fields } = evalImportCase(evalCase, 'Fix it', 'demo');
  assert.ok(fields);
  const find = (extra: Partial<typeof fields>, project = 'demo') =>
    evalImportStoredCase({ ...fields, ...extra }, project, [entry])?.caseId;
  const source = { kind: 'merged-pr', repo: 'Demo/App', prNumber: 1, baseSha: B } as const;
  assert.equal(find({}), 'one');
  assert.equal(find({ source }), 'one', 'another base of a merged PR is the same case');
  assert.equal(find({ objectiveHash: 'other' }), undefined);
  assert.equal(find({}, 'web'), undefined);
  assert.deepEqual(evalStoredCaseFields({ ...entry, label: 'By hand' }), {
    caseId: 'one',
    taskProfile: 'fix-bug',
    source: entry.source,
    objectiveHash: 'digest',
  });
});

test('the same pull request in another project is not saved', () => {
  const [row] = evalImportTargets([trial('a', 1, { project: 'web' })], [stored]);
  assert.deepEqual(row.savedIn, []);
});

test('a target that lacks what a case needs says which field', () => {
  const problem = (extra: Partial<EvalCase>) =>
    evalImportCase({ ...evalCase, ...extra }, 'Fix it', 'demo').problem ?? '';
  assert.match(problem({ problemStatement: undefined }), /problemStatement/);
  assert.match(problem({ problemStatement: '  ' }), /problemStatement/);
  assert.match(problem({ source: { kind: 'package', packageId: 'p' } }), /packagePath/);
  assert.match(problem({ source: { kind: 'git-ref', ref: 'main' } }), /base commit/);
  assert.match(problem({ taskProfile: 'review' }), /baseCommit/);
  assert.match(problem({ taskProfile: 'proof' }), /acceptance criterion/);
  assert.match(evalImportCase(undefined, 'Fix it', 'demo').problem ?? '', /record is gone/);
});

test('a new dataset needs a name and targets of one project', () => {
  const fresh = { datasetId: '', label: 'New', project: '' };
  const demo = { project: 'demo' };
  assert.match(evalImportDestinationProblem(fresh, []) ?? '', /Select/);
  assert.match(evalImportDestinationProblem({ ...fresh, label: ' ' }, [demo]) ?? '', /Name/);
  assert.match(
    evalImportDestinationProblem(fresh, [demo, { project: 'other' }]) ?? '',
    /demo, other/,
  );
  assert.equal(evalImportDestinationProblem(fresh, [demo, demo]), null);
  const existing = { datasetId: 'suite', label: '', project: 'demo' };
  assert.equal(evalImportDestinationProblem(existing, [demo]), null);
});
