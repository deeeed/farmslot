// Seeds the private gateway of prove-evals-ux.mjs: past trials with their experiment records on
// disk, one of which recorded no problem text, a long saved dataset and a long benchmark archive.
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import {
  buildEvalRunDisplay,
  type EvalCase,
  type EvalPackageSource,
  type Run,
} from '@farmslot/protocol';

import { evalDatasetStore } from '../../../services/gateway/src/evals/dataset-store.js';
import {
  computeObjectiveHash,
  writeEvalExperimentManifest,
  writeResultPackageManifest,
} from '../../../services/gateway/src/evals/package-store.js';
import { makeEvalResultPackage } from '../../../services/gateway/src/run-engine/test-fixtures.js';
import {
  createRun,
  getRun,
  persistRunNow,
  updateRun,
} from '../../../services/gateway/src/runs/store.js';

const output = process.argv[2]!;
const projects = process.env.FARMSLOT_PROJECTS_DIR!;
for (const name of ['demo', 'web']) {
  mkdirSync(path.join(projects, name), { recursive: true });
  writeFileSync(path.join(projects, name, 'project.json'), JSON.stringify({ name }));
}

const store = evalDatasetStore();
const saved = await store.create({
  project: 'demo',
  label: 'Checkout regressions',
  description: 'Saved before any of its trials named a dataset.',
});
// PR 100 has several live trials and 101 has one; the rest only make the matrix long.
for (let prNumber = 100; prNumber < 124; prNumber++)
  await store.upsertCase({
    datasetId: saved.datasetId,
    case: {
      taskProfile: 'fix-bug',
      label: `Checkout case ${prNumber}`,
      source: {
        kind: 'merged-pr',
        repo: 'Example/Shop',
        prNumber: prNumber < 102 ? prNumber : prNumber + 900,
      },
      problemStatement: `Make checkout step ${prNumber} behave as the ticket asks.`,
      ...(prNumber === 101 ? { caseId: 'Checkout-101' } : {}),
    },
  });
// Asks something else of PR 101, so both cases show its only trial.
await store.upsertCase({
  datasetId: saved.datasetId,
  case: {
    taskProfile: 'fix-bug',
    label: 'Checkout sibling',
    source: { kind: 'merged-pr', repo: 'Example/Shop', prNumber: 101 },
    problemStatement: 'Keep the receipt of checkout step 101.',
  },
});
let older = '';
for (let index = 1; index <= 20; index++) {
  const { datasetId, project } = await store.create({
    project: index % 2 ? 'demo' : 'web',
    label: `Older dataset ${index}`,
  });
  if (project === 'demo') older = datasetId;
}

interface Seed {
  repo: string;
  project: string;
  prNumber: number;
  base: string;
  label: string;
  status: Run['status'];
  problem?: string;
  caseId?: string;
  /** The dataset its launch named. */
  suiteId?: string;
  /** Started from an earlier run instead of a pull request. */
  priorRun?: string;
}
async function trial(seed: Seed): Promise<string> {
  const { repo, project, prNumber, base, label, status, problem } = seed;
  const { id } = createRun({
    flowType: 'fix-bug',
    project,
    ticketOrPr: 'EVAL-40A1B2C3D4E5',
    mode: 'interactive',
  });
  const run = getRun(id)!;
  const directory = path.join(projects, project, 'evals', id);
  mkdirSync(directory, { recursive: true });
  const baseSha = base.repeat(40);
  const source: EvalPackageSource = seed.priorRun
    ? { kind: 'prior-run', runId: seed.priorRun }
    : {
        kind: 'merged-pr',
        repo,
        prNumber,
        title: `fix: ${repo.split('/')[1]} behavior ${prNumber}`,
        baseSha,
        headSha: 'e'.repeat(40),
      };
  const packagePath = path.join(directory, 'package.json');
  const pkg = await writeResultPackageManifest(
    packagePath,
    makeEvalResultPackage({ project, source }),
  );
  const evalCase: EvalCase = {
    caseId: seed.caseId ?? `case-${prNumber}-${base}`,
    ...(seed.priorRun ? { label: `Earlier run ${prNumber}` } : {}),
    source,
    taskProfile: 'fix-bug',
    objectiveHash: computeObjectiveHash({
      project,
      source,
      taskProfile: 'fix-bug',
      objective: problem,
    }),
    problemStatement: problem,
    referencePackageId: pkg.packageId,
    referencePackageHash: pkg.packageHash,
    referencePackagePath: packagePath,
  };
  const experimentManifestPath = path.join(directory, 'experiment.json');
  const experimentId = `experiment-${id}`;
  await writeEvalExperimentManifest(experimentManifestPath, {
    version: 1,
    kind: 'eval-experiment',
    experimentId,
    experimentKey: id,
    createdAt: run.createdAt,
    updatedAt: run.createdAt,
    project,
    familyId: run.familyId,
    case: evalCase,
    rubric: { taskProfile: 'fix-bug', rubricId: 'r', rubricVersion: '1', requiredEvidence: [] },
    candidateStrategies: [],
    trials: [],
    missingData: [],
  });
  updateRun(id, {
    status,
    lane: 'comparison',
    completionPolicy: 'artifact-only',
    metrics: { ...run.metrics, runner: 'codex', model: 'gpt-5.5', sessionTurns: 12 },
    engineState: {
      evalExperiment: {
        experimentId,
        experimentKey: id,
        experimentManifestPath,
        packagePath,
        candidateStrategyFingerprint: label,
        trialId: label,
        ...(seed.suiteId ? { suiteId: seed.suiteId } : {}),
        display: buildEvalRunDisplay(evalCase, { label, blind: {} }),
        blind: {
          version: 1,
          baseSha,
          problemDigest: 'problem',
          referenceCommits: [],
          referencePatchId: 'patch',
          forbiddenInputs: [],
        },
      },
    },
  });
  await persistRunNow(getRun(id)!, 'evals ux proof seed');
  return id;
}

const shop = { repo: 'example/shop', project: 'demo', status: 'done' } as const;
const text = (prNumber: number) => `Correct behavior ${prNumber} as the ticket asks.`;
// PR 100 under an old wave name, under no dataset, and under another saved dataset.
for (const [label, base, suiteId] of [
  ['First arm', 'a', 'dec-wave-1'],
  ['Second arm', 'a', undefined],
  ['Other base', 'b', undefined],
  ['Other dataset', 'a', older],
] as const)
  await trial({ ...shop, prNumber: 100, base, label, suiteId, problem: text(100) });
const single = await trial({
  ...shop,
  prNumber: 101,
  base: 'a',
  label: 'Only arm',
  caseId: 'checkout-101',
  problem: text(101),
});
for (let prNumber = 200; prNumber < 218; prNumber++)
  await trial({ ...shop, prNumber, base: 'c', label: `Arm ${prNumber}`, problem: text(prNumber) });
// The same merged PR and text from a second base: two targets, one case.
await trial({ ...shop, prNumber: 201, base: 'd', label: 'Later base', problem: text(201) });
await trial({
  ...shop,
  prNumber: 400,
  base: 'd',
  label: 'Rerun',
  problem: text(400),
  priorRun: 'run-400',
});
// PR 101 again, for a project whose trials are not those of the saved dataset.
await trial({
  ...shop,
  project: 'web',
  prNumber: 101,
  base: 'a',
  label: 'Other project',
  problem: text(101),
});
await trial({ ...shop, prNumber: 300, base: 'd', label: 'No text', status: 'failed' });
await trial({
  repo: 'example/web',
  project: 'web',
  prNumber: 7,
  base: 'f',
  label: 'Web arm',
  status: 'done',
  problem: text(7),
});

const bench = path.join(process.env.FARMSLOT_EVAL_DATASET_ROOT!, 'trial-records');
mkdirSync(bench, { recursive: true });
const ids = Array.from({ length: 24 }, (_, index) => `bench-${index}`);
for (const [index, runId] of ids.entries())
  writeFileSync(
    path.join(bench, `${runId}.json`),
    JSON.stringify({
      schema: 'bench-trial/1',
      runId,
      dataset: 'archive',
      task: {
        item: `Archived case ${index}`,
        profile: 'fix-bug',
        area: 'Checkout',
        sizeClass: 'small',
        refRepo: 'example/shop',
        refPr: 100 + index,
      },
      arm: {
        runner: 'codex',
        model: 'GPT-5.5',
        modelId: 'gpt-5.5',
        effort: 'high',
        route: 'hosted',
      },
      reference: { prereview: { base: 'base', head: 'head' } },
      outcome: { vsPrereview: { verdict: 'MATCHES-REF', mergeable: 'yes' } },
      usage: { costUsd: 1, turns: 9, wallMinutes: 4 },
    }),
  );
writeFileSync(
  path.join(bench, 'index.json'),
  JSON.stringify({
    schema: 'bench-trial-index/1',
    trials: ids.map((runId) => ({ runId, file: `trial-records/${runId}.json` })),
  }),
);
writeFileSync(output, JSON.stringify({ dataset: saved.datasetId, single }));
process.exit(0);
