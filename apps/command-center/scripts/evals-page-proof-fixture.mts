// Seeds the private gateway of prove-evals-page.mjs before it boots: two saved datasets and one
// experiment with a trial in its second fix round, one that passed after a round and one failed.
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { buildEvalRunDisplay, type EvalCaseDefinition, type Run } from '@farmslot/protocol';

import { evalDatasetStore } from '../../../services/gateway/src/evals/dataset-store.js';
import { proofInputFixture } from '../../../services/gateway/src/evals/first-output.test-support.js';
import { outputManifestDigest } from '../../../services/gateway/src/run-completion/output.js';
import { retainRunArtifacts } from '../../../services/gateway/src/run-completion/retained-artifacts.js';
import {
  createRun,
  getRun,
  persistRunNow,
  updateRun,
} from '../../../services/gateway/src/runs/store.js';

const output = process.argv[2]!;
const store = evalDatasetStore();
const dataset = await store.create({
  project: 'demo',
  label: 'Checkout regressions',
  description: 'Bugs and small features from the checkout flow.',
});
const cases = [
  [40348, 'fix-bug', 'Cart total after removing a coupon', 'dev'],
  [40412, 'fix-bug', 'Saved address lost on back navigation', 'dev'],
  [41020, 'dev', 'Show delivery estimate on the summary', 'holdout'],
] as const;
for (const [prNumber, taskProfile, label, split] of cases)
  await store.upsertCase({
    datasetId: dataset.datasetId,
    case: {
      taskProfile,
      label,
      source: {
        kind: 'merged-pr',
        repo: 'example/shop',
        prNumber,
        ...(split === 'dev' ? { baseSha: String(prNumber % 9).repeat(40) } : {}),
      },
      problemStatement: `${label}. Reproduce it on the checkout screen, then make the flow behave as the ticket asks.`,
      metadata: { split },
    },
  });
await store.create({ project: 'demo', label: 'Accessibility pass', description: 'Empty so far.' });

// Refs pinned to commits need no GitHub, so this dataset launches for real on the private gateway.
const pinned = await store.create({
  project: 'demo',
  label: 'Pinned refs',
  description: 'One case of each profile, pinned to commits.',
});
for (const [taskProfile, digit] of [
  ['fix-bug', '1'],
  ['dev', '2'],
] as const)
  await store.upsertCase({
    datasetId: pinned.datasetId,
    case: {
      taskProfile,
      label: `Pinned ${taskProfile}`,
      source: {
        kind: 'git-ref',
        ref: 'main',
        repository: 'example/shop',
        baseSha: digit.repeat(40),
      },
      problemStatement: `Do the ${taskProfile} work the ticket asks for.`,
    },
  });
// A proof case, which rules out the no-recipe baseline.
const proof = await store.create({ project: 'demo', label: 'Proof of a change' });
await store.upsertCase({
  datasetId: proof.datasetId,
  case: {
    taskProfile: 'proof',
    label: 'Prove the badge count',
    source: {
      kind: 'git-ref',
      ref: 'main',
      repository: 'example/shop',
      baseSha: '4'.repeat(40),
      headSha: '5'.repeat(40),
    },
    problemStatement: 'Observe the badge count after signing in.',
    proof: proofInputFixture(),
  },
});
// Review cases are added by hand in the proof, which starts from an empty dataset.
const reviews = await store.create({ project: 'demo', label: 'Reviewer comparison' });
// A project directory of its own, where a launch writes its experiments.
const project = path.join(process.env.FARMSLOT_PROJECTS_DIR!, 'demo');
mkdirSync(project, { recursive: true });
writeFileSync(path.join(project, 'project.json'), JSON.stringify({ name: 'demo' }));

const definition = {
  caseId: 'shop-40348',
  source: {
    kind: 'merged-pr',
    repo: 'example/shop',
    prNumber: 40348,
    title: 'fix: recompute the cart total when a coupon is removed',
    url: 'https://example.org/example/shop/pull/40348',
  },
  taskProfile: 'fix-bug',
  objectiveHash: 'objective',
  problemStatement: 'The total keeps the discount after its coupon is removed.',
  referencePackageId: 'package',
  referencePackageHash: 'hash',
  referencePackagePath: '/evals/reference.json',
} satisfies EvalCaseDefinition;

type Experiment = NonNullable<NonNullable<Run['engineState']>['evalExperiment']>;
type Blind = NonNullable<Experiment['blind']>;
const blind: Blind = {
  version: 1,
  baseSha: 'a'.repeat(40),
  problemDigest: 'problem',
  referenceCommits: [],
  referencePatchId: 'patch',
  forbiddenInputs: ['https://example.org/example/shop/pull/40348'],
};
const at = new Date().toISOString();

let familyId: string | undefined;
async function trial(
  label: string,
  arms: string[],
  status: Run['status'],
  runner: string,
  model: string,
  progress: Partial<Blind>,
) {
  const libraries = { requested: arms, resolved: [], harnessLibraries: '' };
  const { id } = createRun({
    flowType: 'fix-bug',
    project: 'demo',
    ticketOrPr: 'EVAL-40A1B2C3D4E5',
    mode: 'interactive',
    ...(familyId ? { familyId } : {}),
  });
  familyId ??= getRun(id)!.familyId;
  const run = getRun(id)!;
  updateRun(id, {
    status,
    lane: 'comparison',
    completionPolicy: 'artifact-only',
    metrics: { ...run.metrics, runner, model, sessionTurns: 41, durationMs: 1_260_000 },
    engineState: {
      evalExperiment: {
        experimentId: 'experiment-proof',
        experimentKey: 'proof',
        experimentManifestPath: '/evals/experiment-manifest.json',
        packagePath: '/evals/candidate.json',
        candidateStrategyFingerprint: label,
        trialId: label,
        recipeLibraries: libraries,
        reviewMaxRetries: 3,
        display: buildEvalRunDisplay(definition, { label, recipeLibraries: libraries, blind }),
        blind: { ...blind, ...progress },
      },
    },
  });
  await persistRunNow(getRun(id)!, 'evals page proof seed');
  return id;
}

const running = await trial(
  'Claude with recipes',
  ['core', 'social-ai'],
  'running',
  'claude',
  'opus',
  {
    fixTurnStartedAt: at,
    fixTurnRounds: { retryCount: 1 } as Blind['fixTurnRounds'],
  },
);
const passed = await trial(
  'Codex with recipes',
  ['core', 'social-ai'],
  'done',
  'codex',
  'gpt-5.5',
  {
    fixTurnStartedAt: at,
    fixTurn: { verdict: 'pass', retryCount: 1, delivered: true } as Blind['fixTurn'],
  },
);
// Enough files that run detail offers to filter them.
const files = Array.from({ length: 10 }, (_, index) => ({
  path: `artifacts/note-${index}.md`,
  purpose: 'report',
  type: 'markdown',
}));
const taskDir = path.join(project, 'eval-trial');
mkdirSync(path.join(taskDir, 'artifacts'), { recursive: true });
writeFileSync(path.join(taskDir, 'TASK.md'), 'Keep the cart total right.\n');
for (const file of files) writeFileSync(path.join(taskDir, file.path), 'A note.\n');
updateRun(passed, {
  taskFile: path.join(taskDir, 'TASK.md'),
  output: {
    capturedAt: at,
    workerFinished: true,
    artifactManifest: files,
    manifestDigest: outputManifestDigest(files),
  },
});
await persistRunNow(getRun(passed)!, 'evals page proof files');
await retainRunArtifacts(passed);
const failed = await trial('Codex, no recipes', [], 'failed', 'codex', 'gpt-5.5', {});
writeFileSync(
  output,
  JSON.stringify({
    running,
    passed,
    failed,
    dataset: dataset.datasetId,
    pinned: pinned.datasetId,
    proof: proof.datasetId,
    reviews: reviews.datasetId,
  }),
);
// Three benchmark records of one case, so Scorecards has rows to rank and compare.
const benchRoot = process.env.FARMSLOT_EVAL_DATASET_ROOT!;
mkdirSync(path.join(benchRoot, 'trial-records'), { recursive: true });
const bench = [
  ['bench-codex', 'codex', 'GPT-5.5', 'MATCHES-REF', 1.42],
  ['bench-claude', 'claude', 'Opus', 'ACCEPTABLE-ALT', 2.1],
  ['bench-claude-2', 'claude', 'Opus', 'WRONG', 1.8],
] as const;
for (const [runId, runner, model, verdict, costUsd] of bench)
  writeFileSync(
    path.join(benchRoot, `trial-records/${runId}.json`),
    JSON.stringify({
      schema: 'bench-trial/1',
      runId,
      dataset: 'shop-bench',
      task: {
        item: 'Cart total after removing a coupon',
        profile: 'fix-bug',
        area: 'Checkout',
        sizeClass: 'small',
        refRepo: 'example/shop',
        refPr: 40348,
      },
      arm: { runner, model, modelId: model.toLowerCase(), effort: 'high', route: 'hosted' },
      reference: { prereview: { base: 'base', head: 'head' } },
      outcome: {
        vsPrereview: { verdict, mergeable: verdict === 'WRONG' ? 'no' : 'yes' },
        vsMerged: { verdict },
      },
      usage: { costUsd, turns: 41, wallMinutes: 21 },
    }),
  );
// Two finished reviews of one pinned change by one model with two checklists, for the scorecards and their comparison.
const reviewBench = [
  ['bench-review-1', 'codex', 'strict.md', 3],
  ['bench-review-2', 'codex', 'quick.md', 1],
] as const;
for (const [runId, runner, template, major] of reviewBench)
  writeFileSync(
    path.join(benchRoot, `trial-records/${runId}.json`),
    JSON.stringify({
      schema: 'bench-trial/1',
      runId,
      dataset: 'shop-bench',
      task: {
        item: 'Review of the cart change',
        profile: 'review',
        area: 'Checkout',
        sizeClass: 'small',
        refRepo: 'example/shop',
        refPr: 77,
      },
      arm: {
        runner,
        template,
        model: 'GPT-6.3',
        modelId: 'gpt-6.3',
        effort: 'high',
        route: 'hosted',
      },
      reference: { prereview: { base: 'base', head: 'head' } },
      outcome: {
        vsPrereview: { verdict: 'ACCEPTABLE-ALT' },
        reviewOutput: { sha256: 'a'.repeat(64), findings: major, severities: { major } },
      },
      usage: { costUsd: 1, turns: 9, wallMinutes: 4 },
    }),
  );
writeFileSync(
  path.join(benchRoot, 'trial-records/index.json'),
  JSON.stringify({
    schema: 'bench-trial-index/1',
    trials: [...bench, ...reviewBench].map(([runId]) => ({
      runId,
      file: `trial-records/${runId}.json`,
    })),
  }),
);
process.exit(0);
