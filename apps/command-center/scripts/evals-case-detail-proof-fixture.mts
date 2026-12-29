// Seeds the private gateway of prove-evals-case-detail.mjs: a dataset of three cases, the live and
// archived trials of the first, and a reference package behind the second.
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { buildEvalRunDisplay, type EvalPackageSource, type Run } from '@farmslot/protocol';

import { evalDatasetStore } from '../../../services/gateway/src/evals/dataset-store.js';
import { writeResultPackageManifest } from '../../../services/gateway/src/evals/package-store.js';
import { makeEvalResultPackage } from '../../../services/gateway/src/run-engine/test-fixtures.js';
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

const sha = (letter: string) => letter.repeat(40);
const pull = (prNumber: number): EvalPackageSource => ({
  kind: 'merged-pr',
  repo: 'example/shop',
  prNumber,
  baseSha: sha('a'),
});
const prompt = [
  '# Totals are wrong',
  '',
  'The **cart total** ignores the discount.',
  '',
  '- Open the cart',
  '- Apply `SAVE10`',
  '',
  '```ts',
  'const total = price;',
  '```',
  '',
  '<img src=x onerror="window.__xss=1"><script>window.__xss=2</script>',
  '',
  '[bad link](javascript:window.__xss=3) and ![remote](https://tracker.example/pixel.png)',
].join('\n');

const store = evalDatasetStore();
const { datasetId } = await store.create({ project, label: 'Checkout regressions' });
const packagePath = path.join(directory, 'reference/package.json');
const reference = await writeResultPackageManifest(
  packagePath,
  makeEvalResultPackage({
    project,
    role: 'reference',
    source: {
      kind: 'merged-pr',
      repo: 'example/shop',
      prNumber: 102,
      url: 'https://github.com/example/shop/pull/102',
      baseSha: sha('a'),
      headRef: 'fix/receipt',
      mergeCommitSha: sha('c'),
      mergedAt: '2026-05-06T00:00:00Z',
    },
  }),
);
// Written to the store itself, where a record can predate the checks of the gateway method.
const add = async (caseId: string, label: string, fields: object) =>
  store.upsertCase({
    datasetId,
    case: { caseId, label, taskProfile: 'fix-bug', source: pull(1), ...fields },
  });
await add('cart-total', 'Cart total ignores the discount', {
  source: pull(101),
  problemStatement: prompt,
  metadata: {
    prUrl: 'https://github.com/example/shop/pull/101',
    jiraKey: 'SHOP-101',
    jiraUrl: 'https://jira.example.com/browse/SHOP-101',
    baseSha: sha('a'),
    mergeCommitSha: sha('b'),
    mergedAt: '2026-04-05T10:00:00Z',
    split: 'holdout',
    cohort: 'wave-3',
  },
});
// Another dataset, so a tag has something to filter out.
await store.create({ project, label: 'Search regressions' });
await add('receipt', 'Receipt shows the old price', {
  source: pull(102),
  problemStatement: 'The receipt shows the old price.',
  referencePackagePath: packagePath,
  referencePackageHash: reference.packageHash,
  metadata: { split: 'dev' },
});
await add('unsafe', 'Unsafe addresses are not links', {
  source: pull(103),
  problemStatement: 'Show the right currency.',
  metadata: {
    prUrl: 'javascript:window.__xss=4',
    jiraKey: 'SHOP-103',
    jiraUrl: 'javascript:window.__xss=5',
    originalText: 'Show the right currency, as PR 103 did.',
    beforeAfterDiff: '-Show the right currency, as PR 103 did.\n+Show the right currency.',
  },
});

async function trial(
  label: string,
  status: Run['status'],
  metrics: Partial<Run['metrics']>,
  slotId: string | null = null,
): Promise<string> {
  const { id } = createRun({
    flowType: 'fix-bug',
    project,
    ticketOrPr: 'EVAL-40A1B2C3D4E5',
    mode: 'interactive',
  });
  const run = getRun(id)!;
  updateRun(id, {
    status,
    slotId,
    lane: 'comparison',
    completionPolicy: 'artifact-only',
    metrics: { ...run.metrics, ...metrics },
    engineState: {
      evalExperiment: {
        experimentId: `experiment-${id}`,
        experimentKey: id,
        experimentManifestPath: path.join(directory, 'experiment.json'),
        packagePath,
        candidateStrategyFingerprint: label,
        trialId: label,
        suiteId: datasetId,
        display: buildEvalRunDisplay(
          { caseId: 'cart-total', source: pull(101), problemStatement: prompt },
          { label, blind: {} },
        ),
      },
    },
  });
  await persistRunNow(getRun(id)!, 'evals case detail proof seed');
  return id;
}
const minutes = (value: number) => value * 60_000;
const [first, second] = [
  await trial('Codex arm', 'done', {
    runner: 'codex',
    model: 'gpt-5.5',
    sessionTurns: 20,
    durationMs: minutes(10),
    costEstimate: 0.5,
  }),
  await trial('Claude arm', 'done', {
    runner: 'claude',
    model: 'claude-opus',
    sessionTurns: 26,
    durationMs: minutes(7.5),
    costEstimate: 0.75,
  }),
];
await trial('Unmetered arm', 'failed', { runner: 'pi', model: 'local', sessionTurns: 5 });
const running = await trial(
  'Running arm',
  'monitoring',
  { runner: 'codex', model: 'gpt-5.5', sessionTurns: 3 },
  'demo-1',
);

const bench = path.join(process.env.FARMSLOT_EVAL_DATASET_ROOT!, 'trial-records');
mkdirSync(bench, { recursive: true });
const archived = [
  { runId: 'bench-one', model: 'GPT-5.5', modelId: 'gpt-5.5', turns: 9, wallMinutes: 4 },
  { runId: 'bench-two', model: 'Opus', modelId: 'claude-opus', turns: 12, wallMinutes: 6 },
];
for (const { runId, model, modelId, ...usage } of archived)
  writeFileSync(
    path.join(bench, `${runId}.json`),
    JSON.stringify({
      schema: 'bench-trial/1',
      runId,
      dataset: datasetId,
      task: {
        item: 'cart-total',
        profile: 'fix-bug',
        area: 'Checkout',
        sizeClass: 'small',
        refRepo: 'example/shop',
        refPr: 101,
      },
      arm: { runner: 'codex', model, modelId, effort: 'high', route: 'hosted' },
      reference: { prereview: { base: 'base', head: 'head' } },
      outcome: { vsPrereview: { verdict: 'MATCHES-REF', mergeable: 'yes' } },
      usage: { costUsd: 1, ...usage },
    }),
  );
writeFileSync(
  path.join(bench, 'index.json'),
  JSON.stringify({
    schema: 'bench-trial-index/1',
    trials: archived.map(({ runId }) => ({ runId, file: `trial-records/${runId}.json` })),
  }),
);
writeFileSync(output, JSON.stringify({ datasetId, first, second, running, prompt }));
process.exit(0);
