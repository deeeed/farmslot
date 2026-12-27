import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  buildEvalRunDisplay,
  type EvalExperimentManifest,
  type EvalRunDisplay,
  type Run,
  type RunListRow,
} from '@farmslot/protocol';

import { generateFamilyReport } from '../family-observability/report.js';
import { buildFamilyObservabilitySnapshotFromRuns } from '../family-observability/snapshot.js';
import { runListVersion, servedRunListRow } from '../runs/list-version.js';
import { runTransition } from '../runs/store/run-observers.js';

import { writeEvalExperimentManifest } from './experiment-manifest.js';
import { hydratedEvalRun, withEvalRunDisplay } from './run-display.js';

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

function displayOf(run: Pick<Run, 'engineState'> | RunListRow): EvalRunDisplay | undefined {
  return run.engineState?.evalExperiment?.display;
}

test('an earlier trial gets its display from its manifest, on reads only', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'eval-run-display-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'experiment-manifest.json');
  await writeEvalExperimentManifest(file, manifest);

  const run = trialRun('hydrated', file);
  const [first] = await Promise.all([hydratedEvalRun(run), hydratedEvalRun(run)]);
  const display = first.engineState?.evalExperiment?.display;
  assert.equal(display?.caseLabel, 'acme/app#42');
  assert.equal(display?.trialLabel, 'wave 1');
  assert.equal(display?.taskSummary, 'Totals reset on reload.');
  assert.deepEqual(display?.armLibraries, ['core', 'assets']);
  assert.equal(run.engineState?.evalExperiment?.display, undefined, 'the stored run is unchanged');

  // Runs that only share the file and trial id never take a display that is already cached.
  for (const change of [{ experimentId: 'x' }, { candidateStrategyFingerprint: 'x' }]) {
    const other = trialRun('other', file);
    Object.assign(other.engineState!.evalExperiment!, change);
    assert.equal(await hydratedEvalRun(other), other);
  }

  await rm(file);
  assert.deepEqual(withEvalRunDisplay(run), first, 'a manifest is read once');
});

test('a row served without its display is served again with it once the manifest is back', async (t) => {
  t.mock.timers.enable({ apis: ['Date'] });
  const dir = await mkdtemp(path.join(tmpdir(), 'eval-run-display-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'experiment-manifest.json');
  const run = trialRun('restored', file);

  await hydratedEvalRun(run);
  const before = runListVersion(run);
  assert.equal(displayOf(servedRunListRow(run, 'summary')), undefined);

  await writeEvalExperimentManifest(file, manifest);
  await hydratedEvalRun(run);
  assert.equal(runListVersion(run), before, 'a missing manifest is not read again at once');

  t.mock.timers.tick(60_000);
  await hydratedEvalRun(run);
  assert.notEqual(runListVersion(run), before, 'clients see that their copy is old');
  for (const view of ['full', 'summary'] as const)
    assert.equal(displayOf(servedRunListRow(run, view))?.sourcePrNumber, 42);
});

test('a missing, broken or foreign manifest leaves the run served as it is', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'eval-run-display-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const files = {
    missing: undefined,
    broken: '{"version":1',
    'not a manifest': '{"version":1}',
    'another experiment': JSON.stringify({ ...manifest, experimentId: 'experiment-2' }),
    'another key': JSON.stringify({ ...manifest, experimentKey: '2' }),
    'another strategy': JSON.stringify({
      ...manifest,
      candidateStrategies: [
        { ...manifest.candidateStrategies[0], candidateStrategyFingerprint: 'other' },
      ],
    }),
    'without the trial': JSON.stringify({ ...manifest, trials: [] }),
  };
  for (const [name, content] of Object.entries(files)) {
    const file = path.join(dir, `${name}.json`);
    if (content) await writeFile(file, content);
    const run = trialRun(name, file);
    assert.equal(await hydratedEvalRun(run), run, name);
    assert.equal(servedRunListRow(run, 'summary').ticketOrPr, 'EVAL-0123456789AB');
  }
});

test('a malformed library selection costs the arm, not the run', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'eval-run-display-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'experiment-manifest.json');
  await writeEvalExperimentManifest(file, manifest);
  const run: Run = JSON.parse(
    JSON.stringify(trialRun('malformed', file)).replace('["core","assets"]', '123'),
  );
  assert.deepEqual(displayOf(await hydratedEvalRun(run))?.armLibraries, []);
});

test('nothing an agent or model reads carries the display', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'eval-run-display-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'experiment-manifest.json');
  await writeEvalExperimentManifest(file, manifest);
  const run = trialRun('observed', file);
  run.summary = 'Opaque task';
  run.engineState!.evalExperiment!.display = buildEvalRunDisplay(manifest.case, {
    label: 'OPERATOR label',
  });
  assert.equal(runTransition(run).title, 'Opaque task', 'session watches');

  const snapshot = await buildFamilyObservabilitySnapshotFromRuns([run], [run]);
  assert.equal(snapshot.runs[0]?.evalDisplay?.sourcePrNumber, 42, 'the operator page has it');
  assert.equal(snapshot.experiments?.[0]?.case.caseId, 'app-42', 'and its experiment');
  let prompt = '';
  await generateFamilyReport(snapshot, true, {
    callLLM: async (params) => {
      prompt = params.userPrompt;
      throw new Error('captured');
    },
  });
  assert.match(prompt, /Opaque task/);
  assert.doesNotMatch(
    prompt,
    /evalDisplay|OPERATOR|keep totals|acme\/app|app-42|wave 1|"prNumber":42/,
  );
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
    'index.ts',
    'methods/eval.ts',
    'methods/run/context.ts',
    'runs/list-version.ts',
  ];
  const root = path.resolve(import.meta.dirname, '..');
  const files = (await readdir(root, { recursive: true })).filter(
    (file) => file.endsWith('.ts') && !/\.(?:test|live|test-support|fixtures?)\.ts$/.test(file),
  );
  const uses =
    /\b(?:\w*EvalRunDisplays?|evalRunDisplayRead|hydratedEvalRun|evalFamilyIdentityView|evalRunDisplay|evalRunIdentityView|evalSourceTitle|evalRunSearchTerms|runDisplayTitle|buildFamilySummary)\b|evalExperiment\??\.display\b/;
  const readers: string[] = [];
  for (const file of files)
    if (uses.test(await readFile(path.join(root, file), 'utf8'))) readers.push(file);
  assert.deepEqual(readers.sort(), operatorReads);
});
