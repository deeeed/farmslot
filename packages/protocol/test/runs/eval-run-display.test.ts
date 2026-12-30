import assert from 'node:assert/strict';
import test from 'node:test';

import {
  buildEvalRunDisplay,
  evalFamilyIdentityView,
  type EvalPackageSource,
  type EvalReviewInput,
  evalRunIdentityView,
  evalRunSearchTerms,
  evalTaskSummary,
  evalTrialKind,
  isEvalRecipeLibrarySelection,
  matchesRunList,
  type Run,
  runDisplayTitle,
  runListProjection,
  runListRow,
  runListSummaryRow,
  runOwnTitle,
  selectRunList,
} from '../../src/index.js';

const PREAMBLE =
  'This run is an isolated blind eval task.\nWork only in the assigned checkout at its prepared base. Never read sibling *-ref/ checkouts.\n\n';
const TASK = 'Add Tron and Stellar to Ecosystems under Explore > Sites on iOS.';

const source: EvalPackageSource = {
  kind: 'merged-pr',
  repo: 'acme/app',
  prNumber: 40348,
  title: 'feat: add Tron and Stellar to Explore Sites Ecosystems carousel',
  headRef: 'feat/assets-4452-tron',
};

const display = buildEvalRunDisplay(
  { caseId: 'app-40348', source, problemStatement: `${PREAMBLE}${TASK}\n\nAC-1. Scroll.` },
  {
    label: 'unseen-v3',
    blind: {},
    recipeLibraries: {
      requested: ['core', 'social-ai'],
      resolved: [],
      harnessLibraries: 'core,social-ai',
    },
  },
);

test('an empty library selection is its own arm, and an omitted one is none', () => {
  const evalCase = { caseId: 'app-40348', source, problemStatement: TASK };
  const armOf = (requested?: string[]) => {
    const evalDisplay = buildEvalRunDisplay(evalCase, {
      ...(requested
        ? { recipeLibraries: { requested, resolved: [], harnessLibraries: requested.join() } }
        : {}),
    });
    const run = { evalDisplay, ticketOrPr: 'EVAL-1' };
    return [evalRunIdentityView(run)?.arm, evalRunSearchTerms(run).includes('No recipes')];
  };
  assert.deepEqual(armOf([]), ['No recipes', true]);
  assert.deepEqual(armOf(['core']), ['core', false]);
  assert.deepEqual(armOf(), [null, false]);
});

test('a review trial names the change it reads, and a search finds it by commit', () => {
  const [baseSha, headSha] = ['1a2b3c4', '5d6e7f8'].map((sha) => sha.padEnd(40, '0'));
  const change = { baseSha, headSha, treeSha: 'c'.repeat(40), diffSha256: 'd'.repeat(64) };
  const evalCase = { caseId: 'cart', source, problemStatement: TASK };
  const reviewed = {
    evalDisplay: buildEvalRunDisplay(
      { ...evalCase, reviewInput: { version: 1, source: change } },
      {},
    ),
    ticketOrPr: 'EVAL-1',
  };
  assert.equal(evalRunIdentityView(reviewed)?.reviewRange, 'Review 1a2b3c4..5d6e7f8');
  assert.ok(evalRunSearchTerms(reviewed).includes(headSha));
  const other = { evalDisplay: buildEvalRunDisplay(evalCase, {}), ticketOrPr: 'EVAL-1' };
  assert.equal(evalRunIdentityView(other)?.reviewRange, null);
});

test('a stored empty selection is valid only without libraries', () => {
  const none = { requested: [], resolved: [], harnessLibraries: '' };
  assert.equal(isEvalRecipeLibrarySelection(none), true);
  assert.equal(isEvalRecipeLibrarySelection({ ...none, harnessLibraries: 'core' }), false);
  assert.equal(isEvalRecipeLibrarySelection({ ...none, pinned: [] }), false);
  const resolved = [{ name: 'core', kind: 'bundled', declarationSha256: 'a'.repeat(64) }];
  assert.equal(isEvalRecipeLibrarySelection({ ...none, resolved }), false);
});

const evalRun: Run = {
  id: 'run-1',
  familyId: 'experiment-1',
  lane: 'comparison',
  flowType: 'dev',
  mode: 'autonomous',
  status: 'monitoring',
  project: 'demo',
  ticketOrPr: 'EVAL-0123456789AB',
  summary: 'This run is an isolated blind eval task.',
  slotId: null,
  branch: 'dev/eval-0123456789ab',
  taskFile: null,
  steps: [],
  decisions: [],
  metrics: { nudgeCount: 0, model: null, runner: null },
  engineState: {
    evalExperiment: {
      display,
      blind: {
        version: 1,
        baseSha: 'a'.repeat(40),
        problemDigest: 'digest',
        referenceCommits: ['b'.repeat(40)],
        referencePatchId: 'patch',
        forbiddenInputs: ['https://github.com/acme/app/pull/40348'],
      },
      experimentId: 'experiment-1',
      experimentKey: '1',
      experimentManifestPath: '/host/evals/experiment-manifest.json',
      packagePath: '/host/evals/candidate.json',
      candidateStrategyFingerprint: 'fingerprint',
      trialId: 'trial-1',
    },
  },
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z',
};
const productRun: Run = {
  ...evalRun,
  id: 'run-2',
  lane: 'production',
  ticketOrPr: 'TEAM-1',
  summary: 'Fix the cart',
  engineState: {},
};

test('the display names the source, the ticket in the branch, the arm and the task', () => {
  assert.deepEqual(display, {
    caseId: 'app-40348',
    caseLabel: 'acme/app#40348',
    sourceKind: 'merged-pr',
    sourceRepo: 'acme/app',
    sourcePrNumber: 40348,
    sourceTitle: 'feat: add Tron and Stellar to Explore Sites Ecosystems carousel',
    sourceUrl: 'https://github.com/acme/app/pull/40348',
    jiraKey: 'ASSETS-4452',
    trialLabel: 'unseen-v3',
    armLibraries: ['core', 'social-ai'],
    blind: true,
    taskSummary: TASK,
  });
});

test('a case without a PR keeps its label, and an exposed trial is not blind', () => {
  const prior = buildEvalRunDisplay(
    { caseId: 'c', label: 'run f3e57dbb', source: { kind: 'prior-run', runId: 'f3e57dbb-1' } },
    { blind: { exposed: true } },
  );
  assert.equal(prior.caseLabel, 'run f3e57dbb');
  assert.equal(prior.blind, false);
  assert.equal(
    evalRunIdentityView({ ticketOrPr: 'EVAL-1', evalDisplay: prior })?.title,
    'run f3e57dbb',
  );
});

test('a ticket key is found where authors write it, and look-alikes are not tickets', () => {
  const key = (title: string, headRef: string) =>
    buildEvalRunDisplay({ caseId: 'c-1', source: { ...source, title, headRef } }, {}).jiraKey;
  assert.equal(key('feat: autocomplete (PRED-1409)', 'x'), 'PRED-1409');
  assert.equal(key('feat: sort', 'feat/tsa-1899_recent-sort'), 'TSA-1899');
  assert.equal(key('fix: format', 'fix-tmcu-1908-social-formatting'), 'TMCU-1908');
  assert.equal(key('fix: decode UTF-8 for ERC-20', 'fix/issue-1234-bug'), undefined);
  assert.equal(key('fix: depth', 'cursor/jira-ticket-processing-68c0'), undefined);
});

test('the task summary skips isolation rules and section headings', () => {
  assert.equal(
    evalTaskSummary(`${PREAMBLE}Use MM_LIBRARIES=core on every command.\n${TASK}`),
    TASK,
  );
  assert.equal(
    evalTaskSummary('This run is an isolated blind eval task. Use only this.\nTicker activity'),
    'Ticker activity',
  );
  assert.equal(evalTaskSummary('## **Description**\n\nKeep totals.'), 'Keep totals.');
  assert.equal(evalTaskSummary(PREAMBLE), '');
  assert.equal(evalTaskSummary(undefined), '');
});

test('the identity leads with the PR title and does not repeat it as the task', () => {
  const view = evalRunIdentityView(evalRun);
  assert.equal(view?.title, source.title);
  assert.equal(view?.taskSummary, TASK);
  assert.equal(view?.arm, 'core + social-ai');
  assert.equal(view?.opaqueId, 'EVAL-0123456789AB');
  const repeated = {
    ...display,
    taskSummary: 'Add Tron and Stellar to Explore Sites Ecosystems carousel',
  };
  assert.equal(
    evalRunIdentityView({ ticketOrPr: 'EVAL-1', evalDisplay: repeated })?.taskSummary,
    null,
  );
  assert.equal(evalRunIdentityView(productRun), null);
});

test('run titles use the source for an eval trial and stay as they are for other runs', () => {
  for (const from of ['task', 'summary'] as const)
    assert.deepEqual(runDisplayTitle(evalRun, 120, from), {
      title: source.title,
      subtitle: 'EVAL-0123456789AB',
    });
  assert.equal(runDisplayTitle(productRun, 120, 'summary').title, 'Fix the cart');
});

test('a summary row keeps the display and trial keys and sheds blind inputs and host paths', () => {
  const row = runListSummaryRow(evalRun);
  assert.deepEqual(row.engineState?.evalExperiment, {
    trialId: 'trial-1',
    blind: { baseSha: 'a'.repeat(40) },
    display,
  });
  assert.doesNotMatch(JSON.stringify(row), /forbiddenInputs|\/host\/|referenceCommits/);
  assert.equal(row.ticketOrPr, 'EVAL-0123456789AB');
  assert.equal(runListSummaryRow(productRun).engineState?.evalExperiment, undefined);
});

test('every run search finds an eval trial by PR, title, ticket and arm', () => {
  const runs = [evalRun, productRun];
  const rows = runs.map((run) => runListSummaryRow(run));
  const shapes = [runs, runs.map(runListRow), rows, rows.map(runListProjection)];
  for (const search of [
    '#40348',
    'tron',
    'ASSETS-4452',
    'social-ai',
    'core + social-ai',
    'unseen-v3',
  ])
    for (const shape of shapes) {
      const found = (list: readonly { id: string }[]) => list.map(({ id }) => id);
      assert.deepEqual(found(selectRunList(shape, { scope: 'all', search })), ['run-1'], search);
      assert.deepEqual(found(shape.filter(matchesRunList({ search }))), ['run-1'], search);
    }
  assert.deepEqual(evalRunSearchTerms(productRun), []);
});

test('a family of trials reads as its newest named trial, and its own words stay available', () => {
  const evalDisplay = (sourceTitle: string) => ({
    caseId: 'app-42',
    caseLabel: 'acme/app#42',
    sourceKind: 'merged-pr' as const,
    sourceTitle,
    armLibraries: [],
    blind: true,
    taskSummary: '',
  });
  const trial = {
    lane: 'comparison' as const,
    ticketOrPr: 'EVAL-0123456789AB',
    summary: 'Opaque task',
  };
  const named = {
    ...trial,
    createdAt: '2026-12-02T00:00:00.000Z',
    evalDisplay: evalDisplay('fix: render <Button> in toolbar'),
  };
  const runs = [
    { ...trial, createdAt: '2026-12-01T00:00:00.000Z', evalDisplay: evalDisplay('older') },
    named,
    { ...trial, createdAt: '2026-12-03T00:00:00.000Z' },
  ];
  assert.equal(evalFamilyIdentityView(runs)?.title, 'fix: render <Button> in toolbar');
  assert.equal(evalFamilyIdentityView([runs[2]]), null);
  const root = {
    ...trial,
    lane: 'production' as const,
    ticketOrPr: 'APP-7',
    createdAt: '2026-11-01',
  };
  assert.equal(evalFamilyIdentityView([root, ...runs]), null, 'a production family keeps its own');
  assert.equal(runDisplayTitle(named).title, 'fix: render <Button> in toolbar');
  assert.equal(runOwnTitle(named).title, 'Opaque task');
});

test('only a review trial is named apart from the flow that carries it', () => {
  const full = (blind: { reviewInput?: EvalReviewInput }) =>
    evalTrialKind({ engineState: { evalExperiment: { blind } } });
  const change = { baseSha: 'a', headSha: 'b', treeSha: 'c', diffSha256: 'd' };
  assert.equal(full({ reviewInput: { version: 1, source: change } }), 'review');
  assert.equal(full({}), undefined);
  const reviewRange = { baseCommit: 'a'.repeat(40), headCommit: 'b'.repeat(40) };
  assert.equal(evalTrialKind({ evalDisplay: { ...display, reviewRange } }), 'review');
  assert.equal(evalTrialKind({ evalDisplay: display }), undefined, 'a blind QA row stays QA');
});
