import assert from 'node:assert/strict';
import test from 'node:test';

import type {
  EvalExperimentCreateResult,
  EvalExperimentManifest,
  EvalTrialStartResult,
  QueueItem,
  ResultPackageManifest,
  Run,
} from '@farmslot/protocol';
import { evalCellTrialId } from '@farmslot/protocol';

import { setObservedVisibleModels } from '../../utils/runner-visible-models.js';

import {
  applyCandidateRunner,
  axesForCandidateRow,
  candidateLabel,
  candidateModelOptions,
  candidateTemplateChoices,
  candidateVariant,
  defaultRows,
  planCandidateLabel,
  sanitizeCandidateRows,
  unusedCandidateId,
} from './eval-candidate-model.js';
import {
  activeEvalRunCount,
  buildEvalCellQueueRequest,
  datasetIdForSelectedCases,
  evalPackageHarnessModel,
  filterPackageRowsByHarness,
  groupPackageRowsByHarnessModel,
  manualEvalProjectOptions,
  manualEvalProjectValue,
  packageProjectionFromManifest,
  packageRowsForEvalCockpit,
  queuedEvalItemsForCapGroup,
  sanitizeSelectedCases,
} from './eval-cockpit-model.js';
import type { CandidateRow } from './eval-cockpit-url-state.js';
import type { EvalSelectedCase } from './eval-suite-helpers.js';

function makeCase(overrides: Partial<EvalSelectedCase> = {}): EvalSelectedCase {
  return {
    selectionId: 'selection-1',
    datasetItemId: 'case-1',
    sourceKey: 'merged-pr:owner/repo#1',
    kind: 'merged-pr',
    source: { kind: 'merged-pr', ref: 'owner/repo#1' },
    label: 'Reference PR',
    project: 'farm',
    taskProfile: 'fix-bug',
    objective: 'Fix checkout crash',
    objectiveHash: 'objective-hash',
    statusLabel: 'ready',
    sourceStatusLabel: 'merged',
    suitabilityLabel: 'ready',
    warnings: [],
    ...overrides,
  };
}

function makeRow(overrides: Partial<CandidateRow> = {}): CandidateRow {
  return {
    ...defaultRows()[0],
    id: 'candidate-a',
    runner: 'codex',
    model: 'gpt-5.5',
    ...overrides,
  };
}

function makeRun(overrides: Partial<Run> = {}): Run {
  return {
    id: 'run-1',
    familyId: 'family-1',
    parentRunId: null,
    lane: 'production',
    flowType: 'fix-bug',
    status: 'monitoring',
    project: 'farm',
    ticketOrPr: 'owner/repo#1',
    slotId: null,
    branch: null,
    taskFile: null,
    steps: [],
    decisions: [],
    metrics: { nudgeCount: 0, model: 'gpt-5.5', runner: 'codex' },
    createdAt: '2026-05-09T00:00:00.000Z',
    updatedAt: '2026-05-09T00:00:00.000Z',
    ...overrides,
  } as Run;
}

function evalExperiment(capGroupId: string): NonNullable<Run['engineState']>['evalExperiment'] {
  return {
    capGroupId,
    experimentId: 'experiment-1',
    experimentKey: 'experiment-key-1',
    experimentManifestPath: '/tmp/experiment.json',
    packagePath: '/tmp/package.json',
    candidateStrategyFingerprint: 'fingerprint-1',
    trialId: 'trial-1',
  };
}

function makePackage(overrides: Partial<ResultPackageManifest> = {}): ResultPackageManifest {
  return {
    version: 1,
    kind: 'result-package',
    packageId: 'pkg-reference',
    packageHash: 'hash-reference',
    status: 'final',
    createdAt: '2026-05-14T00:00:00.000Z',
    project: 'farm',
    familyId: 'family-1',
    objectiveHash: 'objective-hash',
    taskProfile: 'fix-bug',
    source: { kind: 'merged-pr', repo: 'owner/repo', prNumber: 1 },
    role: 'reference',
    diff: {
      source: 'unavailable',
      available: false,
      files: 0,
      additions: 0,
      deletions: 0,
      kind: 'contribution',
      missingReason: 'not-loaded',
    },
    axes: {},
    visualEvidence: [],
    validationEvidence: [],
    reviewEvidence: [],
    outcomeClaims: [],
    missingData: [],
    ...overrides,
  };
}

function makeManifest(overrides: Partial<EvalExperimentManifest> = {}): EvalExperimentManifest {
  return {
    version: 1,
    kind: 'eval-experiment',
    experimentId: 'experiment-1',
    experimentKey: 'experiment-key-1',
    createdAt: '2026-05-14T00:00:00.000Z',
    updatedAt: '2026-05-14T00:00:00.000Z',
    project: 'farm',
    familyId: 'family-1',
    datasetId: 'dataset-1',
    datasetItemId: 'case-1',
    case: {
      caseId: 'case-1',
      source: { kind: 'merged-pr', repo: 'owner/repo', prNumber: 1 },
      taskProfile: 'fix-bug',
      objectiveHash: 'objective-hash',
      referencePackageId: 'pkg-reference',
      referencePackageHash: 'hash-reference',
      referencePackagePath: '/tmp/reference.json',
      label: 'Reference PR',
    },
    rubric: {
      taskProfile: 'fix-bug',
      rubricId: 'default',
      rubricVersion: '1',
      requiredEvidence: [],
    },
    candidateStrategies: [
      {
        strategyId: 'strategy-1',
        label: 'Candidate A',
        axes: { runner: { name: 'codex' }, model: { name: 'gpt-5.5' } },
        candidateStrategyFingerprint: 'fingerprint-1',
      },
    ],
    trials: [
      {
        trialId: 'trial-1',
        strategyId: 'strategy-1',
        caseId: 'case-1',
        status: 'final',
        runId: 'run-1',
        packageId: 'pkg-manifest',
        packageHash: 'hash-manifest',
        packagePath: '/tmp/manifest-package.json',
        missingData: [],
      },
    ],
    missingData: [],
    ...overrides,
  };
}

function makeEvalResult(
  overrides: Partial<EvalExperimentCreateResult> = {},
): EvalExperimentCreateResult {
  const referencePackage = makePackage();
  return {
    experimentId: 'experiment-1',
    experimentKey: 'experiment-key-1',
    familyId: 'family-1',
    experimentManifestPath: '/tmp/experiment.json',
    experimentManifest: makeManifest(),
    referencePackage,
    referencePackagePath: '/tmp/reference.json',
    ...overrides,
  };
}

function makeTrialResult(overrides: Partial<EvalTrialStartResult> = {}): EvalTrialStartResult {
  const experimentManifest = makeManifest();
  return {
    experimentId: 'experiment-1',
    experimentKey: 'experiment-key-1',
    deduped: false,
    strategyId: 'strategy-1',
    trialId: 'trial-append',
    candidateStrategyFingerprint: 'fingerprint-1',
    experimentManifestPath: '/tmp/experiment.json',
    experimentManifest,
    candidatePackage: makePackage({
      packageId: 'pkg-append',
      packageHash: 'hash-append',
      role: 'candidate',
      runId: 'run-append',
    }),
    candidatePackagePath: '/tmp/append.json',
    ...overrides,
  };
}

test('dataset and cap group helpers keep suite identity independent from candidate axes', () => {
  const first = makeCase({ datasetItemId: 'case-b' });
  const second = makeCase({ selectionId: 'selection-2', datasetItemId: 'case-a' });

  assert.equal(
    datasetIdForSelectedCases([first, second], 'fallback'),
    datasetIdForSelectedCases([second, first], 'fallback'),
  );
  const stored = { ...first, datasetId: 'saved' };
  assert.equal(datasetIdForSelectedCases([stored], 'fallback'), 'saved');
  assert.notEqual(datasetIdForSelectedCases([stored, second], 'fallback'), 'saved');
});

test('candidate label and variant helpers derive stable strategy display data', () => {
  const selected = makeCase({ taskProfile: 'dev' });
  const row = makeRow({ templatePath: '', promptName: 'dev', repeat: true });
  const choices = candidateTemplateChoices('dev', []);

  assert.match(candidateLabel(row, selected, choices), /^Dev replay · Codex \/ gpt-5\.5$/);
  assert.match(candidateVariant(row, selected), /^dev-codex-gpt-5-5-repeat$/);
});

test('buildEvalCellQueueRequest keeps trial params and queue metadata in sync', () => {
  const selectedCase = makeCase();
  const row = makeRow({ label: 'Custom candidate', model: 'gpt-5.4 mini' });
  const evalResult = makeEvalResult({ experimentKey: 'experiment-fixture-key' });
  const trialId = evalCellTrialId({
    datasetId: 'dataset-1',
    cellId: 'selection-1:candidate-a',
    arm: { variant: 'fix-bug-codex' },
    repeat: false,
    nonce: 'ignored-for-stable-trials',
  });

  const request = buildEvalCellQueueRequest({
    selectedCase,
    row,
    choices: candidateTemplateChoices('fix-bug', []),
    projectFallback: 'fallback-project',
    evalResult,
    datasetId: 'dataset-1',
    capGroupId: 'suite-dataset-1',
    cellId: 'selection-1:candidate-a',
    trialId,
  });

  assert.equal(request.queueKind, 'eval-cell');
  assert.equal(request.label, 'Reference PR / Custom candidate');
  assert.equal(request.ticketOrPr, 'EVAL-EXPERIMENT-F');
  assert.equal(request.variant, request.evalCell.trialStartParams.variant);
  assert.equal(request.evalCell.candidateLabel, 'Custom candidate');
  assert.equal(request.evalCell.trialStartParams.trialId, trialId);
  assert.deepEqual(request.evalCell.trialStartParams.axes.model, { name: 'gpt-5.4 mini' });
  assert.deepEqual(request.evalCell.trialStartParams.axes.review, {
    name: 'none',
    version: 'first-pass',
  });
});

test('a suite without a judge sends review:false, no reviewer and no fix rounds', () => {
  const arm = { variant: 'fix-bug-codex' };
  const id = (review?: false) =>
    evalCellTrialId({ datasetId: 'd', cellId: 'c', arm, repeat: false, nonce: '', review });
  assert.notEqual(id(false), id(), 'a retained judged trial is never reused');
  for (const taskProfile of ['fix-bug', 'dev', 'proof', 'review'] as const) {
    const request = buildEvalCellQueueRequest({
      selectedCase: makeCase({ taskProfile }),
      row: makeRow({ reviewMode: 'custom', reviewName: 'mine' }),
      choices: [],
      projectFallback: '',
      evalResult: makeEvalResult(),
      datasetId: 'd',
      capGroupId: 'suite-d',
      cellId: 'c',
      trialId: id(false),
      // Stale rounds are dropped, as the gateway refuses them without a judge.
      reviewMaxRetries: 3,
      review: false,
    });
    const params = request.evalCell.trialStartParams;
    assert.equal(params.review, false);
    assert.ok(!('reviewRunner' in params) && !('reviewModel' in params));
    assert.equal(params.reviewMaxRetries ?? 0, 0);
    assert.deepEqual(params.axes.review, { name: 'unjudged', version: 'no-llm-judge' });
    assert.match(request.evalCell.candidateLabel ?? '', /Unjudged \(no LLM judge\)$/);
  }
});

test('each case of a mixed plan is recorded under its own profile', () => {
  const plan = [makeCase(), makeCase({ selectionId: 'dev', taskProfile: 'dev' })];
  const request = (row: CandidateRow) =>
    buildEvalCellQueueRequest({
      selectedCase: plan[1],
      row,
      choices: candidateTemplateChoices('dev', []),
      projectFallback: '',
      evalResult: makeEvalResult(),
      datasetId: 'dataset-1',
      capGroupId: 'suite-dataset-1',
      cellId: 'dev:candidate-a',
      trialId: 'trial',
    }).evalCell.trialStartParams;
  const own = request(makeRow());
  assert.equal(own.label, 'Dev replay · Codex / gpt-5.5');
  assert.equal(own.variant, 'dev-codex-gpt-5-5');
  assert.deepEqual(own.axes?.prompt, { name: 'dev' });
  const explicit = request(makeRow({ label: 'Mine', promptName: 'house-style' }));
  assert.equal(explicit.label, 'Mine');
  assert.deepEqual(explicit.axes?.prompt, { name: 'house-style' });
  // Another recipe or template says nothing about the prompt, and a typed profile name does.
  const recipe = request(makeRow({ baseRecipePath: 'recipes/beta.md' }));
  assert.deepEqual([recipe.variant, recipe.axes?.prompt], [own.variant, { name: 'dev' }]);
  assert.deepEqual(request(makeRow({ promptName: 'proof' })).axes?.prompt, { name: 'proof' });
  const [linked] = sanitizeCandidateRows(JSON.parse(JSON.stringify([makeRow()])));
  assert.equal(linked.promptName, '', 'a link keeps an unnamed prompt unnamed');
  assert.match(planCandidateLabel(makeRow(), plan, []), /^Mixed profiles/);
  assert.match(planCandidateLabel(makeRow(), [plan[0]], []), /^Bugfix replay/);
});

test('restored arms keep one id each, and a new arm takes a free one', () => {
  const rows = sanitizeCandidateRows([
    makeRow({ id: 'replay-candidate' }),
    makeRow({ id: 'candidate-3' }),
    makeRow({ id: 'candidate-3' }),
  ]);
  const ids = new Set(rows.map((row) => row.id));
  assert.deepEqual([...ids], ['replay-candidate', 'candidate-3', 'candidate-2']);
  assert.equal(unusedCandidateId(ids), 'candidate-4');
});

test('default launch omits the template axis and explicit templates retain their digest', () => {
  const row = makeRow();
  const choices = candidateTemplateChoices('fix-bug', []);
  assert.equal(choices[0].path, '');
  const selectedCase = makeCase();
  const request = buildEvalCellQueueRequest({
    selectedCase,
    row,
    choices,
    projectFallback: '',
    evalResult: makeEvalResult(),
    datasetId: 'dataset-1',
    capGroupId: 'suite-dataset-1',
    cellId: 'selection-1:candidate-a',
    trialId: 'trial-default',
  });
  const axes = JSON.parse(JSON.stringify(request.evalCell.trialStartParams.axes));
  assert.deepEqual(axes, {
    prompt: { name: 'fix-bug' },
    harness: { name: 'recipe-harness' },
    review: { name: 'none', version: 'first-pass' },
    runner: { name: 'codex' },
    model: { name: 'gpt-5.5' },
  });
  assert.deepEqual(
    axesForCandidateRow(
      makeRow({
        templatePath: 'fix-bug/mobile.md',
        templateHash: 'recorded-digest',
      }),
    ).template,
    { path: 'fix-bug/mobile.md', hash: 'recorded-digest' },
  );
});

test('candidate review mode maps to replay review axes', () => {
  assert.deepEqual(axesForCandidateRow(makeRow()).harness, { name: 'recipe-harness' });
  assert.deepEqual(axesForCandidateRow(makeRow({ harnessRef: 'abc123' })).harness, {
    name: 'recipe-harness',
    ref: 'abc123',
  });
  assert.deepEqual(axesForCandidateRow(makeRow()).review, {
    name: 'none',
    version: 'first-pass',
  });
  assert.equal(axesForCandidateRow(makeRow({ reviewMode: 'default' })).review, undefined);
  assert.deepEqual(
    axesForCandidateRow(
      makeRow({
        reviewMode: 'custom',
        reviewName: 'external-review',
        reviewVersion: 'r2',
      }),
    ).review,
    { name: 'external-review', version: 'r2' },
  );
});

test('packageRowsForEvalCockpit merges reference, manifest, append, and loaded snapshots', () => {
  const evalResult = makeEvalResult();
  const appendResult = makeTrialResult();
  const snapshotPackage = makePackage({
    packageId: 'pkg-snapshot',
    packageHash: 'hash-snapshot',
    role: 'candidate',
  });

  const rows = packageRowsForEvalCockpit({
    evalResult,
    evalResultsByCase: {},
    appendResults: [appendResult],
    appendResultsOverride: [],
    snapshots: [{ packagePath: '/tmp/snapshot.json', pkg: snapshotPackage }],
    suiteCells: [
      {
        cellId: 'selection-1:candidate-a',
        caseSelectionId: 'selection-1',
        candidateId: 'candidate-a',
        caseLabel: 'Reference PR',
        candidateLabel: 'Snapshot candidate',
        status: 'final',
        deduped: false,
        packagePath: '/tmp/snapshot.json',
        trialId: 'trial-snapshot',
        validationEvidenceCount: 0,
        visualEvidenceCount: 0,
        reviewEvidenceCount: 0,
        missingData: [],
      },
    ],
  });

  assert.deepEqual(
    rows.map((row) => [row.packageId, row.label, row.rowOrigin]),
    [
      ['pkg-reference', 'Reference PR · reference', 'result'],
      ['pkg-manifest', 'Candidate A', 'manifest'],
      ['pkg-append', 'Candidate A', 'result'],
      ['pkg-snapshot', 'Snapshot candidate', 'result'],
    ],
  );
});

test('operational eval helpers filter active runs and queued items by cap group', () => {
  const runs = [
    makeRun({
      id: 'active',
      status: 'monitoring',
      engineState: { evalExperiment: evalExperiment('cap-a') },
    }),
    makeRun({
      id: 'done',
      status: 'done',
      engineState: { evalExperiment: evalExperiment('cap-a') },
    }),
    makeRun({
      id: 'other',
      status: 'monitoring',
      engineState: { evalExperiment: evalExperiment('cap-b') },
    }),
    makeRun({ id: 'plain', status: 'monitoring' }),
  ];
  const queueItems = [
    { id: 'queue-a', evalCell: { capGroupId: 'cap-a' } },
    { id: 'queue-b', evalCell: { capGroupId: 'cap-b' } },
    { id: 'queue-plain' },
  ] as QueueItem[];

  assert.equal(activeEvalRunCount(runs, 'cap-a'), 1);
  assert.deepEqual(
    queuedEvalItemsForCapGroup(queueItems, 'cap-a').map((item) => item.id),
    ['queue-a'],
  );
});

test('manual eval project helpers preserve fallback order and option sorting', () => {
  assert.equal(
    manualEvalProjectValue({
      manualProject: ' manual-farm ',
      currentProject: 'current-farm',
      catalogProjects: ['catalog-farm'],
    }),
    'manual-farm',
  );
  assert.equal(
    manualEvalProjectValue({
      manualProject: '',
      currentProject: '',
      catalogProjects: ['catalog-farm'],
    }),
    'catalog-farm',
  );
  assert.equal(
    manualEvalProjectValue({
      manualProject: '',
      currentProject: '',
      catalogProjects: [],
    }),
    'project',
  );

  assert.deepEqual(
    manualEvalProjectOptions({
      manualProjectValue: 'manual-farm',
      currentProject: ' current-farm ',
      catalogProjects: ['z-catalog', 'a-catalog', 'current-farm'],
      selectedProjects: ['selected-farm', 'a-catalog', ''],
    }),
    ['a-catalog', 'current-farm', 'manual-farm', 'selected-farm', 'z-catalog'],
  );
});

test('sanitizeCandidateRows restores valid URL rows and drops invalid labels/models', () => {
  const rows = sanitizeCandidateRows([
    {
      id: 'candidate-a',
      enabled: false,
      label: 'Replay candidate',
      runner: 'not-a-runner',
      model: 'not-a-model',
      templatePath: 'templates/worker/custom.md',
      templateHash: 'template-hash',
      promptName: 'dev',
      promptHash: 'prompt-hash',
      harnessRef: 'harness-ref',
      baseRecipePath: 'recipes/base.json',
      baseRecipeHash: 'base-hash',
      reviewMode: 'custom',
      reviewName: 'review-loop',
      reviewVersion: 'v2',
      repeat: true,
    },
    null,
  ]);

  assert.equal(rows.length, 1);
  assert.equal(rows[0].id, 'candidate-a');
  assert.equal(rows[0].enabled, false);
  assert.equal(rows[0].label, '');
  assert.equal(rows[0].runner, defaultRows()[0].runner);
  assert.equal(rows[0].model, defaultRows()[0].model);
  assert.equal(rows[0].templatePath, 'templates/worker/custom.md');
  assert.equal(rows[0].templateHash, 'template-hash');
  assert.equal(rows[0].promptName, 'dev');
  assert.equal(rows[0].reviewMode, 'custom');
  assert.equal(rows[0].reviewName, 'review-loop');
  assert.equal(rows[0].reviewVersion, 'v2');
  assert.equal(rows[0].repeat, true);
});

test('sanitizeCandidateRows preserves saved model ids for launch validation', () => {
  for (const model of ['gpt-5.4', 'gpt-5.5']) {
    const [row] = sanitizeCandidateRows([{ id: `legacy-${model}`, runner: 'codex', model }]);
    assert.equal(row.model, model);
    assert.equal(candidateModelOptions('codex', model).at(-1), model);
    assert.equal(candidateModelOptions('codex').includes(model), false);
    assert.equal(applyCandidateRunner(row, 'codex').model, model);
  }
  assert.equal(sanitizeCandidateRows([{ runner: 'codex', model: 'unknown' }])[0].model, 'unknown');
});

test('missing restored model uses the saved default rather than the first visible shortcut', () => {
  try {
    setObservedVisibleModels([
      {
        runner: 'cursor',
        models: ['composer-2.5'],
        pickerModels: ['composer-2.5', 'claude-opus-5-5-high'],
        defaultModel: 'claude-opus-5-5-high',
        defaultConfigured: true,
        configured: true,
      },
    ]);
    const [row] = sanitizeCandidateRows([{ id: 'no-model', runner: 'cursor' }]);
    assert.equal(row.model, 'claude-opus-5-5-high');
  } finally {
    setObservedVisibleModels([]);
  }
});

test('switching runners uses the new default even when the prior model names the same engine', () => {
  const [row] = sanitizeCandidateRows([
    { id: 'shared-model', runner: 'pi', model: 'xai/grok-4.7' },
  ]);
  const changed = applyCandidateRunner(row, 'grok');
  assert.equal(changed.model, 'grok-4.7');
  assert.equal(applyCandidateRunner(row, 'pi').model, 'xai/grok-4.7');
});

test('sanitizeSelectedCases keeps restorable URL cases and omits malformed entries', () => {
  const rows = sanitizeSelectedCases([
    makeCase({
      selectionId: 'selection-url',
      datasetItemId: 'case-url',
      sourceKey: 'package:/tmp/pkg.json',
      kind: 'package',
      source: { kind: 'package', packagePath: '/tmp/pkg.json' },
      taskProfile: 'dev',
      warnings: ['missing review evidence', 42] as unknown as string[],
      statusLabel: 'manual',
      sourceStatusLabel: undefined,
      runStatusLabel: 'done',
      packagePath: '/tmp/pkg.json',
    }),
    { selectionId: 'bad', source: {} },
  ]);

  assert.equal(rows.length, 1);
  assert.equal(rows[0].selectionId, 'selection-url');
  assert.equal(rows[0].kind, 'package');
  assert.deepEqual(rows[0].source, { kind: 'package', packagePath: '/tmp/pkg.json' });
  assert.equal(rows[0].taskProfile, 'dev');
  assert.deepEqual(rows[0].warnings, ['missing review evidence']);
  assert.equal(rows[0].sourceStatusLabel, 'manual');
  assert.equal(rows[0].runStatusLabel, 'done');
  assert.equal(rows[0].packagePath, '/tmp/pkg.json');
});

test('sanitizeCandidateRows keeps a restored model for a valid runner before visibility loads', () => {
  const [row] = sanitizeCandidateRows([
    { id: 'candidate-a', runner: 'codex', model: 'gpt-6-luna' },
  ]);
  assert.equal(row.runner, 'codex');
  assert.equal(row.model, 'gpt-6-luna');
  const [unsafe] = sanitizeCandidateRows([{ id: 'candidate-b', runner: 'codex', model: '--yolo' }]);
  assert.equal(unsafe.model, defaultRows()[0].model);
});

test('eval package helpers group and filter candidate packages by Harness × Model with legacy fallback', () => {
  const piStockPkg = makePackage({
    packageId: 'pkg-pi-stock',
    role: 'candidate',
    axes: { runner: { name: 'pi' }, model: { name: 'DeepSeek-V4.1-Flash' } },
    harnessProfile: {
      id: 'pi-stock',
      runner: 'pi',
      label: 'Pi (Stock)',
      capabilities: {
        subagents: false,
        planMode: false,
        compactionGuard: false,
        structuredTools: true,
        mcp: false,
        nativeChat: true,
      },
    },
  });
  const piExtPkg = makePackage({
    packageId: 'pkg-pi-ext',
    role: 'candidate',
    axes: { runner: { name: 'pi' }, model: { name: 'DeepSeek-V4.1-Flash' } },
    harnessProfile: {
      id: 'pi-farmslot-v1',
      runner: 'pi',
      label: 'Pi (Farmslot v1)',
      extensionVersion: '1.0.0',
      capabilities: {
        subagents: true,
        planMode: true,
        compactionGuard: true,
        structuredTools: true,
        mcp: false,
        nativeChat: true,
      },
    },
  });
  const piExtV2Pkg = makePackage({
    packageId: 'pkg-pi-ext-v2',
    role: 'candidate',
    axes: { runner: { name: 'pi' }, actualModel: { name: 'DeepSeek-V4.1-Flash' } },
    harnessProfile: {
      id: 'pi-farmslot-v1',
      runner: 'pi',
      label: 'Pi (Farmslot v1)',
      extensionVersion: '1.1.0',
      capabilities: {
        subagents: true,
        planMode: false,
        compactionGuard: true,
        structuredTools: true,
        mcp: false,
        nativeChat: true,
      },
    },
  });
  const legacyPkg = makePackage({
    packageId: 'pkg-legacy',
    role: 'candidate',
    axes: { runner: { name: 'claude' }, model: { name: 'sonnet' } },
  });

  const rows = [
    packageProjectionFromManifest(makePackage({ packageId: 'pkg-ref', role: 'reference' }), {
      label: 'reference',
    }),
    packageProjectionFromManifest(piStockPkg, { label: 'pi stock' }),
    packageProjectionFromManifest(piExtPkg, { label: 'pi farmslot' }),
    packageProjectionFromManifest(piExtV2Pkg, { label: 'pi farmslot v2' }),
    packageProjectionFromManifest(legacyPkg, { label: 'legacy claude' }),
  ];

  assert.equal(evalPackageHarnessModel(rows[1]).groupKey, 'pi-stock × DeepSeek-V4.1-Flash');
  assert.equal(
    evalPackageHarnessModel(rows[2]).groupKey,
    'pi-farmslot-v1 v1.0.0 × DeepSeek-V4.1-Flash',
  );
  assert.equal(
    evalPackageHarnessModel(rows[3]).groupKey,
    'pi-farmslot-v1 v1.1.0 × DeepSeek-V4.1-Flash',
  );
  assert.equal(evalPackageHarnessModel(rows[4]).harnessId, 'claude-official');
  assert.equal(evalPackageHarnessModel(rows[4]).inferred, true);

  const grouped = groupPackageRowsByHarnessModel(rows);
  assert.deepEqual(
    grouped.map((g) => g.groupKey),
    [
      'Reference',
      'pi-farmslot-v1 v1.0.0 × DeepSeek-V4.1-Flash',
      'pi-farmslot-v1 v1.1.0 × DeepSeek-V4.1-Flash',
      'pi-stock × DeepSeek-V4.1-Flash',
      'claude-official × sonnet',
    ],
  );

  const onlyExt = filterPackageRowsByHarness(rows, 'pi-farmslot-v1');
  assert.deepEqual(
    onlyExt.map((row) => row.packageId),
    ['pkg-ref', 'pkg-pi-ext', 'pkg-pi-ext-v2'],
  );
});
