import assert from 'node:assert/strict';
import test from 'node:test';

import { isEvalDatasetCaseFields, type Run, type SkillOnlyOrigin } from '@farmslot/protocol';

import { addCaseParams } from './eval-dataset.js';

const BASE = 'a'.repeat(40);
const HEAD = 'b'.repeat(40);

function skillOnlyRun(origin: Partial<SkillOnlyOrigin> = {}, overrides: Partial<Run> = {}): Run {
  return {
    id: 'run-1',
    familyId: 'run-1',
    lane: 'production',
    flowType: 'dev',
    status: 'done',
    project: 'demo-farm',
    ticketOrPr: 'DEMO-1',
    slotId: null,
    branch: null,
    taskFile: null,
    steps: [],
    decisions: [],
    metrics: { nudgeCount: 0, runner: null, model: null },
    createdAt: '',
    updatedAt: '',
    ticketData: {
      source: 'manual',
      title: 'Demo work',
      description: 'Fix it.',
      acceptanceCriteria: ['It works'],
      affectedArea: '',
      stepsToReproduce: [],
      screenshots: [],
      labels: [],
    },
    importProvenance: {
      importedFromRunId: 'source',
      importedAt: '',
      mode: 'seed',
      origin: {
        kind: 'skill-only',
        attemptId: 'a',
        repo: 'owner/repo',
        baseSha: BASE,
        headSha: HEAD,
        ...origin,
      },
    },
    ...overrides,
  };
}

test('a run makes a git-ref case from its ticket and commits', () => {
  const params = addCaseParams({ dataset: 'wave', run: 'run-1', label: 'Demo' }, skillOnlyRun());
  assert.ok(isEvalDatasetCaseFields(params.case));
  assert.deepEqual(params.case, {
    source: {
      kind: 'git-ref',
      ref: HEAD,
      repository: 'owner/repo',
      baseSha: BASE,
      headSha: HEAD,
    },
    taskProfile: 'dev',
    problemStatement: 'Demo work\n\nFix it.\n\nAcceptance criteria:\n- It works',
    label: 'Demo',
  });
  const baseOnly = addCaseParams(
    { dataset: 'wave', run: 'run-1' },
    skillOnlyRun({ headSha: null }),
  );
  assert.equal('source' in baseOnly.case && baseOnly.case.source?.kind === 'git-ref', true);
});

test('a run without a repository, a base or a supported flow is refused, and so are mixed flags', () => {
  const options = { dataset: 'wave', run: 'run-1' };
  assert.throws(() => addCaseParams(options, skillOnlyRun({ repo: null })), /no repository/);
  assert.throws(() => addCaseParams(options, skillOnlyRun({ baseSha: null })), /full base commit/);
  assert.throws(
    () => addCaseParams(options, skillOnlyRun({}, { flowType: 'review-pr' })),
    /only dev and fix-bug/,
  );
  assert.throws(
    () => addCaseParams({ ...options, pr: 'owner/repo#1' }, skillOnlyRun()),
    /drop the other case flags/,
  );
  assert.throws(() => addCaseParams({ ...options, file: 'case.json' }), /--file holds the whole/);
});

test('an uppercase commit makes the same case as its lowercase form', () => {
  const upper = skillOnlyRun({ baseSha: BASE.toUpperCase(), headSha: HEAD.toUpperCase() });
  const options = { dataset: 'wave', run: 'run-1' };
  assert.deepEqual(addCaseParams(options, upper).case, addCaseParams(options, skillOnlyRun()).case);
});
