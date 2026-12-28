// Seeds the private gateway of prove-evals-compare.mjs: live trials of one case with real patches,
// checked recipe packages, screenshots, a recording and review rounds; a trial of another case; and
// an archived comparison, one of whose trials this gateway still holds the run of.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';

import {
  buildEvalRunDisplay,
  type EvalBlindTrial,
  type EvalPackageSource,
  readBenchPatch,
  type ReviewAttempt,
  type Run,
  type RunnerSessionUsage,
} from '@farmslot/protocol';

import { evalDatasetStore } from '../../../services/gateway/src/evals/dataset-store.js';
import { writeEvalExperimentManifest } from '../../../services/gateway/src/evals/experiment-manifest.js';
import { writeResultPackageManifest } from '../../../services/gateway/src/evals/package-store.js';
import { makeEvalResultPackage } from '../../../services/gateway/src/run-engine/test-fixtures.js';
import {
  createRun,
  getRun,
  persistRunNow,
  updateRun,
} from '../../../services/gateway/src/runs/store.js';

import {
  ATTEMPT,
  type Criterion,
  newTask,
  outputReviewRun,
  type Shot,
  writePackage,
} from './lib/evidence-run-fixture.mjs';
import { png } from './lib/proof-png.mjs';

const output = process.argv[2]!;
const root = path.dirname(output);
const project = 'demo';
const directory = path.join(process.env.FARMSLOT_PROJECTS_DIR!, project);
mkdirSync(directory, { recursive: true });
writeFileSync(path.join(directory, 'project.json'), JSON.stringify({ name: project }));

const sha = (letter: string) => letter.repeat(40);
const BASE = sha('a');
const createdAt = '2026-01-02T03:04:05.000Z';
const minutes = (value: number) => value * 60_000;
const pull = (prNumber: number): EvalPackageSource => ({
  kind: 'merged-pr',
  repo: 'example/shop',
  prNumber,
  baseSha: BASE,
});
const file = (name: string, removed: string[], added: string[]) =>
  [
    `diff --git a/${name} b/${name}`,
    `--- a/${name}`,
    `+++ b/${name}`,
    `@@ -1,${removed.length + 2} +1,${added.length + 2} @@`,
    ' export function total(cart: Cart) {',
    ...removed.map((line) => `-${line}`),
    ...added.map((line) => `+${line}`),
    ' }',
    '',
  ].join('\n');
const PATCHES = {
  original:
    file('src/cart.ts', ['  return cart.price;'], ['  return cart.price - cart.discount;']) +
    file('test/cart.test.ts', [], ['  expect(total(cart)).toBe(90);']),
  skills: file(
    'src/cart.ts',
    ['  return cart.price;'],
    ['  const { price, discount } = cart;', '  return price - discount;'],
  ),
  recipes:
    file(
      'src/cart.ts',
      ['  return cart.price;'],
      ['  return Math.max(0, cart.price - cart.discount);'],
    ) + file('test/cart.test.ts', [], ['  expect(total(cart)).toBe(90);']),
};
const CRITERIA: readonly Criterion[] = [
  { text: 'The cart shows the discounted total.', proofMode: 'visual' },
  { text: 'The stored total equals the shown one.', proofMode: 'state' },
  { text: 'The rounding rule lives in one file.', proofMode: 'review' },
];

const { datasetId } = await evalDatasetStore().create({ project, label: 'Checkout regressions' });
for (const [caseId, prNumber] of [
  ['cart-total', 101],
  ['receipt', 102],
] as const)
  await evalDatasetStore().upsertCase({
    datasetId,
    case: {
      caseId,
      label: caseId,
      taskProfile: 'fix-bug',
      source: pull(prNumber),
      problemStatement: `Fix ${caseId}.`,
    },
  });

const diffOf = (text: string, name: string, headSha: string) => {
  const { files, totals } = readBenchPatch(text, null);
  return {
    source: 'artifact' as const,
    available: true,
    files: files.length,
    additions: totals!.additions,
    deletions: totals!.deletions,
    kind: 'contribution' as const,
    artifactPath: `artifacts/${name}`,
    baseSha: BASE,
    headSha,
  };
};
const digest = (text: string) => createHash('sha256').update(text).digest('hex');

interface Trial {
  label: string;
  caseId?: string;
  status: Run['status'];
  metrics: Partial<Run['metrics']>;
  libraries: string[];
  effort?: string;
  sessionUsage?: RunnerSessionUsage[];
  blind?: Partial<EvalBlindTrial>;
  maxRetries?: number;
  steps?: Run['steps'];
  firstMinutes?: number;
}

/** Links a run to its trial as the launch does, with a real package and experiment manifest. */
async function link(id: string, trial: Trial): Promise<string> {
  const run = getRun(id)!;
  const caseId = trial.caseId ?? 'cart-total';
  const source = pull(caseId === 'receipt' ? 102 : 101);
  const home = path.join(directory, 'trials', id);
  const packagePath = path.join(home, 'package.json');
  const manifestPath = path.join(home, 'experiment.json');
  const manifest = await writeResultPackageManifest(
    packagePath,
    makeEvalResultPackage({
      project,
      runId: id,
      source,
      metrics: { durationMs: minutes(trial.firstMinutes ?? 0) },
      comparisonEligibility: { status: 'eligible' },
    }),
  );
  await writeEvalExperimentManifest(manifestPath, {
    version: 1,
    kind: 'eval-experiment',
    experimentId: `experiment-${id}`,
    experimentKey: id,
    createdAt,
    updatedAt: createdAt,
    project,
    familyId: run.familyId,
    case: {
      caseId,
      source,
      taskProfile: 'fix-bug',
      objectiveHash: 'objective-1',
      referencePackageId: manifest.packageId,
      referencePackageHash: manifest.packageHash,
      referencePackagePath: packagePath,
    },
    rubric: {
      taskProfile: 'fix-bug',
      rubricId: 'fix-bug',
      rubricVersion: '1',
      requiredEvidence: [],
    },
    candidateStrategies: [],
    trials: [],
    missingData: [],
  });
  const recipeLibraries = {
    requested: trial.libraries,
    resolved: trial.libraries.map((name) => ({
      name,
      kind: 'library' as const,
      declarationSha256: digest(name),
    })),
    harnessLibraries: trial.libraries.join(','),
    ...(trial.libraries.length
      ? {
          pinned: trial.libraries.map((name) => ({
            name,
            head: sha('e'),
            sourceFingerprint: digest(name),
          })),
        }
      : {}),
  };
  updateRun(id, {
    status: trial.status,
    flowType: 'fix-bug',
    lane: 'comparison',
    completionPolicy: 'artifact-only',
    effort: trial.effort,
    decisions: [],
    ...(trial.steps ? { steps: trial.steps } : {}),
    ...(trial.sessionUsage ? { sessionUsage: trial.sessionUsage } : {}),
    metrics: { ...run.metrics, ...trial.metrics },
    engineState: {
      evalExperiment: {
        experimentId: `experiment-${id}`,
        experimentKey: id,
        experimentManifestPath: manifestPath,
        packagePath,
        candidateStrategyFingerprint: trial.label,
        trialId: trial.label,
        suiteId: datasetId,
        recipeLibraries,
        ...(trial.maxRetries ? { reviewMaxRetries: trial.maxRetries } : {}),
        display: buildEvalRunDisplay(
          { caseId, source, problemStatement: `Fix ${caseId}.` },
          { label: trial.label, blind: {}, recipeLibraries },
        ),
        blind: {
          version: 1,
          baseSha: BASE,
          problemDigest: digest('problem'),
          referenceCommits: [],
          referencePatchId: 'reference',
          forbiddenInputs: [],
          ...trial.blind,
        },
      },
    },
  });
  await persistRunNow(getRun(id)!, 'evals compare proof seed');
  return id;
}

const usage = (
  role: string,
  runner: string,
  fields: Partial<RunnerSessionUsage>,
): RunnerSessionUsage => ({
  role,
  roles: [role],
  runner,
  runnerSessionId: `${role}-${runner}-${JSON.stringify(fields).length}`,
  identityKind: 'conversation',
  kind: 'agent',
  measuredAt: createdAt,
  source: 'runner-transcript',
  ...fields,
});
const tools = (toolCalls: number, compactions: number): RunnerSessionUsage['toolUsage'] => ({
  attribution: 'issuedAt',
  toolCalls,
  toolCallsByName: { shell: toolCalls },
  toolCallsBeforeFirstMark: null,
  untimedToolCalls: 0,
  steps: [],
  compactions,
});

async function evidenceTrial(
  name: string,
  color: readonly [number, number, number],
  patches: Record<string, string>,
  video: boolean,
  headSha: string,
): Promise<string> {
  const task = await newTask(root, name);
  const artifacts = path.join(task, 'artifacts');
  const shot = (role: 'before' | 'after'): Shot => ({
    file: `screenshots/cart-${role}.png`,
    bytes: png(role === 'before' ? [150, 40, 40] : color, role === 'before' ? 0.2 : 0.8),
    capture: { ac: 'AC-1', role, sourceCommit: role === 'before' ? BASE : headSha },
  });
  const baseline = path.join(root, `${name}-baseline`);
  await writePackage(CRITERIA, baseline, 'before-fix', [shot('before')]);
  await writePackage(CRITERIA, path.join(artifacts, ATTEMPT), 'after-fix', [shot('after')], {
    baseline,
  });
  for (const [patch, text] of Object.entries(patches))
    await writeFile(path.join(artifacts, patch), text);
  if (video) {
    mkdirSync(path.join(artifacts, 'recordings'));
    execFileSync('ffmpeg', [
      ...['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=s=390x844:d=2:r=10'],
      ...['-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-movflags', '+faststart'],
      path.join(artifacts, 'recordings/flow.mp4'),
    ]);
  }
  return outputReviewRun(name, task, { project });
}

const firstOutput = (text: string, name: string, headSha: string) => ({
  headSha,
  capturedAt: createdAt,
  diffPath: name,
  diffSha256: digest(text),
  patchId: digest(text).slice(0, 40),
  diff: diffOf(text, name, headSha),
});
const attempt = (
  loopNumber: number,
  verdict: ReviewAttempt['verdict'],
  issues: ReviewAttempt['issues'],
): ReviewAttempt => ({
  mode: 'agent',
  loopNumber,
  verdict,
  unresolvedCount: issues!.length,
  issues,
});
const issue = (severity: 'blocker' | 'minor' | 'nit', description: string) => ({
  severity,
  description,
  file: 'src/cart.ts',
  line: 2,
});

const skills = await link(
  await evidenceTrial(
    'EVAL-SKILLS',
    [30, 70, 140],
    { 'first-output.diff': PATCHES.skills },
    false,
    sha('b'),
  ),
  {
    label: 'Skills only',
    status: 'done',
    libraries: [],
    effort: 'high',
    firstMinutes: 9,
    metrics: {
      runner: 'codex',
      model: 'gpt-5.5',
      sessionTurns: 20,
      durationMs: minutes(12),
      costEstimate: 0.5,
      sessionToolCalls: 40,
      sessionInputTokens: 90_000,
      sessionOutputTokens: 10_000,
      sessionCacheRead: 45_000,
      sessionTotalTokens: 100_000,
    },
    sessionUsage: [
      usage('primary', 'codex', {
        costUsd: 0.5,
        reasoningOutputTokens: 4_000,
        toolUsage: tools(40, 1),
      }),
      usage('review', 'claude', { costUsd: 0.2 }),
    ],
    blind: { firstOutput: firstOutput(PATCHES.skills, 'first-output.diff', sha('b')) },
    steps: [
      {
        name: 'review',
        status: 'completed',
        outputs: {
          verdict: 'issues',
          issues: [issue('blocker', 'A discount above the price goes negative.')],
        },
      },
    ],
  },
);
const recipes = await link(
  await evidenceTrial(
    'EVAL-RECIPES',
    [30, 120, 60],
    { 'first-output.diff': PATCHES.skills, 'final-output.diff': PATCHES.recipes },
    true,
    sha('d'),
  ),
  {
    label: 'Full recipes',
    status: 'done',
    libraries: ['core', 'checkout-team'],
    effort: 'high',
    firstMinutes: 6,
    maxRetries: 3,
    metrics: {
      runner: 'pi',
      model: 'litellm/deepseek-v4-flash',
      sessionTurns: 26,
      durationMs: minutes(10),
      costEstimate: 0.25,
      sessionToolCalls: 52,
      sessionInputTokens: 10_000,
      sessionOutputTokens: 20_000,
      sessionCacheRead: 80_000,
      sessionTotalTokens: 120_000,
    },
    sessionUsage: [
      usage('primary', 'pi', {
        costUsd: 0.25,
        providerReportedCostUsd: 0.25,
        reasoningOutputTokens: 2_000,
        toolUsage: tools(52, 0),
      }),
      usage('review', 'claude', { costUsd: 0.4 }),
    ],
    blind: {
      firstOutput: firstOutput(PATCHES.skills, 'first-output.diff', sha('c')),
      fixTurn: {
        completedAt: createdAt,
        verdict: 'pass',
        delivered: true,
        retryCount: 1,
        attempts: [
          attempt(1, 'issues', [
            issue('blocker', 'A discount above the price goes negative.'),
            issue('minor', 'No test covers the discount.'),
          ]),
          attempt(2, 'pass', [issue('nit', 'Name the constant.')]),
        ],
        finalOutput: {
          headSha: sha('d'),
          capturedAt: createdAt,
          diffSha256: digest(PATCHES.recipes),
          patchId: 'final',
          diff: diffOf(PATCHES.recipes, 'final-output.diff', sha('d')),
        },
      },
    },
  },
);
const plain = () =>
  createRun({ flowType: 'fix-bug', project, ticketOrPr: 'EVAL-PLAIN', mode: 'interactive' }).id;
const running = await link(plain(), {
  label: 'Still running',
  status: 'monitoring',
  libraries: ['core'],
  metrics: { runner: 'codex', model: 'gpt-5.5', sessionTurns: 3 },
});
const otherCase = await link(plain(), {
  label: 'Receipt trial',
  caseId: 'receipt',
  status: 'done',
  libraries: [],
  metrics: { runner: 'codex', model: 'gpt-5.5', sessionTurns: 8 },
});

const benchRoot = process.env.FARMSLOT_EVAL_DATASET_ROOT!;
const write = (name: string, value: unknown) => {
  const target = path.join(benchRoot, name);
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, typeof value === 'string' ? value : JSON.stringify(value));
};
write('refs/cart-total-prereview.diff', PATCHES.original);
const archived = [
  { runId: 'archive1-old', model: 'GPT-5.5', turns: 9, costUsd: 1.5, patch: PATCHES.skills },
  // This gateway still holds the run behind this record.
  { runId: skills, model: 'Opus', turns: 12, costUsd: null, patch: PATCHES.recipes },
];
for (const { runId, model, turns, costUsd, patch } of archived) {
  write(`trial-records/${runId}.json`, {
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
    arm: { runner: 'codex', model, modelId: model.toLowerCase(), effort: 'high', route: 'hosted' },
    reference: { prereview: { base: BASE, head: sha('f') } },
    outcome: {
      vsPrereview: { verdict: 'ACCEPTABLE-ALT', mergeable: 'yes', acsMet: '2/3' },
      findings: [
        { severity: 'minor', text: 'No test covers the discount.', evidence: 'src/cart.ts:2' },
      ],
    },
    usage: { costUsd, turns, wallMinutes: turns / 2, inputTokens: 5_000, cacheReadTokens: 20_000 },
  });
  const worker = `workers/worker-${runId.slice(0, 8)}`;
  write(`${worker}/metrics.json`, { runId, blindBase: BASE });
  write(`${worker}/diff-vs-base.patch`, patch);
  write(`${worker}/task/artifacts/acceptance-status.json`, {
    schemaVersion: 2,
    criteria: ['proven', 'weak', 'missing'].map((verdict, index) => ({
      id: `AC-${index + 1}`,
      text: CRITERIA[index]!.text,
      verdict,
      proofMode: CRITERIA[index]!.proofMode,
      evidence: [`artifacts/ac-${index + 1}.json`],
    })),
  });
}
write('trial-records/index.json', {
  schema: 'bench-trial-index/1',
  trials: archived.map(({ runId }) => ({ runId, file: `trial-records/${runId}.json` })),
});
writeFileSync(
  output,
  JSON.stringify({ datasetId, skills, recipes, running, otherCase, archived: 'archive1-old' }),
);
process.exit(0);
