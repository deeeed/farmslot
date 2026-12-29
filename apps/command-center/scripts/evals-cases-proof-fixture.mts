// Seeds the private gateway of prove-evals-cases.mjs: datasets that share cases, a dataset and the
// version that replaced it, and live trials of one case launched from two datasets.
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { buildEvalRunDisplay, type EvalPackageSource } from '@farmslot/protocol';

import { evalDatasetStore } from '../../../services/gateway/src/evals/dataset-store.js';
import {
  createRun,
  getRun,
  persistRunNow,
  updateRun,
} from '../../../services/gateway/src/runs/store.js';

const output = process.argv[2]!;
const project = 'demo';
const directory = path.join(process.env.FARMSLOT_PROJECTS_DIR!, project);
mkdirSync(directory, { recursive: true });
writeFileSync(path.join(directory, 'project.json'), JSON.stringify({ name: project }));

const pull = (prNumber: number): EvalPackageSource => ({
  kind: 'merged-pr',
  repo: 'example/shop',
  prNumber,
});
const pinned = (digit: string): EvalPackageSource => ({
  kind: 'git-ref',
  ref: 'main',
  repository: 'example/shop',
  baseSha: digit.repeat(40),
});
const store = evalDatasetStore();
const dataset = async (label: string) => (await store.create({ project, label })).datasetId;
const checkout = await dataset('Checkout regressions');
const team = await dataset('Team library');
const smoke = await dataset('Smoke set');
const smokeV2 = await dataset('Smoke set v2');
await dataset('Empty so far');

const cart = {
  caseId: 'cart-total',
  taskProfile: 'fix-bug' as const,
  label: 'Cart total ignores the discount',
  source: pull(101),
  problemStatement: 'The cart total ignores the discount.',
};
for (const datasetId of [checkout, team]) await store.upsertCase({ datasetId, case: cart });
await store.upsertCase({
  datasetId: team,
  case: {
    caseId: 'delivery',
    taskProfile: 'dev',
    label: 'Show the delivery estimate',
    source: pinned('2'),
    problemStatement: 'Show the delivery estimate on the summary.',
  },
});
// The same objective, stored again for the second version from another commit.
for (const [datasetId, caseId, digit] of [
  [smoke, 'smoke-01', '3'],
  [smokeV2, 'smoke-v2-01', '4'],
] as const)
  await store.upsertCase({
    datasetId,
    case: {
      caseId,
      taskProfile: 'fix-bug',
      label: 'Badge count is stale',
      source: pinned(digit),
      problemStatement: 'The badge count is stale after signing in.',
    },
  });

async function trial(label: string, suiteId: string, runner: string, model: string) {
  const { id } = createRun({
    flowType: 'fix-bug',
    project,
    ticketOrPr: 'EVAL-40A1B2C3D4E5',
    mode: 'interactive',
  });
  updateRun(id, {
    status: 'done',
    lane: 'comparison',
    completionPolicy: 'artifact-only',
    metrics: { ...getRun(id)!.metrics, runner, model, sessionTurns: 20, durationMs: 600_000 },
    engineState: {
      evalExperiment: {
        experimentId: `experiment-${id}`,
        experimentKey: id,
        experimentManifestPath: path.join(directory, 'experiment.json'),
        packagePath: path.join(directory, 'package.json'),
        candidateStrategyFingerprint: label,
        trialId: label,
        suiteId,
        display: buildEvalRunDisplay(cart, { label, blind: {} }),
      },
    },
  });
  await persistRunNow(getRun(id)!, 'evals cases proof seed');
  return id;
}
const first = await trial('Codex arm', checkout, 'codex', 'gpt-5.5');
const second = await trial('Claude arm', team, 'claude', 'claude-opus');
writeFileSync(output, JSON.stringify({ checkout, team, smoke, smokeV2, first, second }));
