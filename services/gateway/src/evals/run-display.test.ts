import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import type { EvalExperimentManifest, Run } from '@farmslot/protocol';

import { servedRunListRow } from '../runs/list-version.js';

import { writeEvalExperimentManifest } from './experiment-manifest.js';
import { withEvalRunDisplay } from './run-display.js';

const STARTED_AT = '2026-12-01T00:00:00.000Z';

const manifest: EvalExperimentManifest = {
  version: 1,
  kind: 'eval-experiment',
  experimentId: 'experiment-1',
  experimentKey: '1',
  createdAt: STARTED_AT,
  updatedAt: STARTED_AT,
  project: 'demo',
  familyId: 'experiment-1',
  case: {
    caseId: 'app-42',
    source: { kind: 'merged-pr', repo: 'acme/app', prNumber: 42, title: 'fix: keep totals' },
    taskProfile: 'dev',
    objectiveHash: 'objective',
    problemStatement: 'This run is an isolated blind eval task.\nTotals reset on reload.',
    referencePackageId: 'package-1',
    referencePackageHash: 'hash',
    referencePackagePath: '/evals/reference.json',
  },
  rubric: {
    taskProfile: 'dev',
    rubricId: 'rubric',
    rubricVersion: '1',
    requiredEvidence: [],
  },
  candidateStrategies: [
    { strategyId: 's-1', label: 'wave 1', candidateStrategyFingerprint: 'fingerprint' },
  ],
  trials: [
    { trialId: 'trial-1', strategyId: 's-1', caseId: 'app-42', status: 'running', missingData: [] },
  ],
  missingData: [],
};

function trialRun(id: string, experimentManifestPath: string): Run {
  return {
    id,
    familyId: 'experiment-1',
    lane: 'comparison',
    flowType: 'dev',
    mode: 'autonomous',
    status: 'monitoring',
    project: 'demo',
    ticketOrPr: 'EVAL-0123456789AB',
    slotId: null,
    branch: null,
    taskFile: null,
    steps: [],
    decisions: [],
    metrics: { nudgeCount: 0, model: null, runner: null },
    engineState: {
      evalExperiment: {
        recipeLibraries: { requested: ['core', 'assets'], resolved: [], harnessLibraries: '' },
        experimentId: 'experiment-1',
        experimentKey: '1',
        experimentManifestPath,
        packagePath: '/evals/candidate.json',
        candidateStrategyFingerprint: 'fingerprint',
        trialId: 'trial-1',
      },
    },
    createdAt: STARTED_AT,
    updatedAt: STARTED_AT,
  };
}

test('an earlier trial gets its display from its manifest, on reads only', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'eval-run-display-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'experiment-manifest.json');
  await writeEvalExperimentManifest(file, manifest);

  const run = trialRun('hydrated', file);
  const display = withEvalRunDisplay(run).engineState?.evalExperiment?.display;
  assert.equal(display?.caseLabel, 'acme/app#42');
  assert.equal(display?.trialLabel, 'wave 1');
  assert.equal(display?.taskSummary, 'Totals reset on reload.');
  assert.deepEqual(display?.armLibraries, ['core', 'assets']);
  assert.equal(run.engineState?.evalExperiment?.display, undefined, 'the stored run is unchanged');

  for (const view of ['full', 'summary'] as const)
    assert.deepEqual(servedRunListRow(run, view).engineState?.evalExperiment?.display, display);

  await rm(file);
  assert.deepEqual(
    withEvalRunDisplay(run).engineState?.evalExperiment?.display,
    display,
    'a manifest is read once',
  );
});

test('a missing, broken or foreign manifest leaves the run served as it is', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'eval-run-display-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const broken = path.join(dir, 'broken.json');
  const foreign = path.join(dir, 'foreign.json');
  await writeFile(broken, '{"version":1');
  await writeFile(foreign, '{"version":1}');
  for (const file of [path.join(dir, 'missing.json'), dir, broken, foreign]) {
    const run = trialRun(`unreadable-${path.basename(file)}`, file);
    assert.equal(withEvalRunDisplay(run), run);
    assert.equal(servedRunListRow(run, 'summary').ticketOrPr, 'EVAL-0123456789AB');
  }
  // A later read finds the manifest once it is back.
  await writeEvalExperimentManifest(broken, manifest);
  const recovered = withEvalRunDisplay(trialRun('recovered', broken));
  assert.equal(recovered.engineState?.evalExperiment?.display?.sourcePrNumber, 42);
});

test('a recorded display is kept, and other runs are untouched', () => {
  const plain = { ...trialRun('plain', '/none'), engineState: {} };
  assert.equal(withEvalRunDisplay(plain), plain);
});

test('only operator reads reach the display, never a task, capsule, launch or judge input', async () => {
  // Every gateway source that may build, hydrate or read it. A new entry must be an operator read.
  const operatorReads = [
    'evals/run-display.ts',
    'family-observability/served-runs.ts',
    'family-observability/snapshot.ts',
    'methods/eval.ts',
    'methods/run/context.ts',
    'runs/analytics-record.ts',
    'runs/list-version.ts',
    'runs/store/run-observers.ts',
  ];
  const root = path.resolve(import.meta.dirname, '..');
  const files = (await readdir(root, { recursive: true })).filter(
    (file) => file.endsWith('.ts') && !/\.(?:test|live|test-support|fixtures?)\.ts$/.test(file),
  );
  const uses =
    /\b(?:\w*EvalRunDisplay|evalRunDisplay|evalRunIdentityView|evalSourceTitle|evalRunSearchTerms|runDisplayTitle|buildFamilySummary)\b|evalExperiment\??\.display\b/;
  const readers: string[] = [];
  for (const file of files)
    if (uses.test(await readFile(path.join(root, file), 'utf8'))) readers.push(file);
  assert.deepEqual(readers.sort(), operatorReads);
});
