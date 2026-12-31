// Seeds the private gateway of prove-run-recipe-evidence.mjs before it boots: a run at a gate on its
// idle slot, with a retained recipe package and failed attempt, and a project whose `recipe_run`
// hook really runs a script. A second run has no attempt yet: only its review decision has a recipe.
// Run in the gateway's environment.
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { digestRecipeDocument, type LiveRecipeContext, type Run } from '@farmslot/protocol';
import { currentFarmPaths } from '@farmslot/protocol/node/farm-paths';

import { getOrchestratorTaskRoot } from '../../../services/gateway/src/core/config.js';
import { retainRunFixture } from '../../../services/gateway/src/run-engine/test-fixtures.js';
import {
  createRun,
  getRun,
  persistRunNow,
  updateRun,
} from '../../../services/gateway/src/runs/store.js';

import { png } from './lib/proof-png.mjs';

const SLOT = 'recipe-slot';
const DECIDED_SLOT = 'decided-slot';
const PROJECT = 'recipe-proof';
const TASK = 'dev/proof';
const output = process.argv[2]!;
const root = path.dirname(output);
const { statusFile } = currentFarmPaths('gateway').state;
if (!statusFile.startsWith(`${root}${path.sep}`))
  throw new Error(`Refusing to seed slot status outside the proof: ${statusFile}`);

const taskDirOf = (slot: string) => path.join(root, slot, '.task', TASK);
const artifacts = path.join(taskDirOf(SLOT), 'artifacts');
const write = (file: string, content: string | Buffer | object) => {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(
    file,
    typeof content === 'string' || Buffer.isBuffer(content)
      ? content
      : JSON.stringify(content, null, 2),
  );
};

const included = {
  $schema: 'https://farmslot.io/schemas/recipe-v1.schema.json',
  description: 'Signs in.',
  workflow: { entry: 'sign-in', nodes: { 'sign-in': { action: 'end', status: 'pass' } } },
};
const includedFile = `resolved-recipes/${digestRecipeDocument(included).replace('sha256:', '')}.recipe.json`;
const intent = 'Proves the recipe evidence.';
const recipe = {
  $schema: 'https://farmslot.io/schemas/recipe-v1.schema.json',
  description: intent,
  workflow: {
    entry: 'open',
    nodes: {
      open: { action: 'ui.screenshot', path: 'screenshots/open.png', next: 'check', intent },
      check: { action: 'ui.screenshot', path: 'screenshots/check.png', next: 'done', intent },
      done: { action: 'end', status: 'pass' },
    },
  },
};
type Color = Parameters<typeof png>[0];

/** One attempt's files, as a recipe runner writes them. */
function writeAttempt(directory: string, name: string, color: Color, status: 'pass' | 'fail') {
  const shots = ['open', 'check'].map((step) => ({ step, file: `screenshots/${step}.png` }));
  write(path.join(directory, 'recipe.json'), recipe);
  for (const { step, file } of shots)
    write(path.join(directory, file), png(color, step === 'open' ? 0.3 : 1));
  write(path.join(directory, 'notes.md'), `# Notes of ${name}\n\n![open](screenshots/open.png)\n`);
  write(path.join(directory, includedFile), included);
  write(path.join(directory, 'summary.json'), { status, passed: 2, failed: 0, total: 2 });
  write(
    path.join(directory, 'trace.json'),
    shots.map(({ step, file }) => ({
      nodeId: step,
      action: 'ui.screenshot',
      intent,
      ok: true,
      artifacts: [file],
    })),
  );
  write(path.join(directory, 'artifact-manifest.json'), {
    version: 1,
    runStatus: status,
    artifacts: [
      ...shots.map(({ step, file }, traceIndex) => ({
        path: file,
        type: 'screenshot',
        label: step,
        nodeId: step,
        hud: {
          traceIndex,
          stepIndex: traceIndex + 1,
          stepTotal: shots.length,
          nodeId: step,
          intent: `${step} in ${name}`,
          ok: true,
          durationMs: 500,
        },
      })),
      { path: 'recipe.json', type: 'recipe' },
      { path: includedFile, type: 'recipe', label: 'Sign in' },
      { path: 'notes.md', type: 'report', label: 'Notes' },
      { path: 'summary.json', type: 'summary' },
      { path: 'trace.json', type: 'trace' },
    ],
  });
}

// The project's runner: some output, then a valid attempt. It is slow enough to be watched.
const runner = path.join(root, 'run-recipe.mjs');
write(
  runner,
  `import { cpSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
const [recipePath, directory] = process.argv.slice(2);
for (const step of ['open', 'check']) {
  console.log('proof runner: ' + step);
  await new Promise((resolve) => setTimeout(resolve, 700));
}
mkdirSync(path.join(directory, 'screenshots'), { recursive: true });
cpSync(${JSON.stringify(path.join(root, 'replayed'))}, directory, { recursive: true });
cpSync(recipePath, path.join(directory, 'recipe.json'));
writeFileSync(path.join(directory, 'recipe-resolution.json'), JSON.stringify({
  schema_version: 1,
  root: { ref: '$root', digest: ${JSON.stringify(digestRecipeDocument(recipe))} },
  dependencies: [],
  edges: [],
}));
writeFileSync(path.join(directory, 'summary.json'), JSON.stringify({
  status: 'pass', passed: 2, failed: 0, total: 2,
  cause_counts: { subject: 0, harness: 0, environment: 0, unknown: 0 },
}));
console.log('proof runner: done ' + readFileSync(recipePath).length);
`,
);
writeAttempt(path.join(root, 'replayed'), 'replay', [40, 110, 60], 'pass');

const projectJson = {
  name: PROJECT,
  task_dir: '.task',
  hooks: { recipe_run: `node ${runner} {{recipe_path}} {{artifacts_dir}}` },
};
write(path.join(process.env.FARMSLOT_ROOT!, 'projects', PROJECT, 'project.json'), projectJson);
const taskRoot = getOrchestratorTaskRoot(PROJECT, projectJson);

/** A run on its own slot. The slot has the task's files, and the gateway its copy, which is retained. */
async function seed(slot: string, files: (artifacts: string) => void, change: Partial<Run>) {
  const taskFile = path.join(taskRoot, slot, 'TASK.md');
  for (const directory of [path.dirname(taskFile), taskDirOf(slot)]) {
    write(path.join(directory, 'TASK.md'), '# Recipe evidence proof\n\n- [ ] Inspect\n');
    files(path.join(directory, 'artifacts'));
  }
  const repo = path.join(root, slot);
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, stdio: 'pipe' });
  write(path.join(repo, 'README.md'), '# Recipe evidence proof\n');
  git('init', '-q', '-b', 'main');
  write(path.join(repo, '.git/info/exclude'), '.task/\n');
  git('add', 'README.md');
  git(
    ...['-c', 'user.name=p', '-c', 'user.email=p@example.org', '-c', 'commit.gpgsign=false'],
    ...['commit', '-q', '-m', 'first'],
  );
  const { id } = createRun({
    flowType: 'dev',
    project: PROJECT,
    ticketOrPr: `Recipe evidence proof ${slot}`,
    mode: 'interactive',
  });
  updateRun(id, { slotId: slot, status: 'human-gating', branch: 'main', taskFile, ...change });
  await retainRunFixture(getRun(id)!);
  await persistRunNow(getRun(id)!, 'run recipe evidence proof seed');
  return {
    id,
    status: {
      slot,
      machine: process.env.RECIPE_PROOF_MACHINE,
      project: PROJECT,
      repo,
      session: slot,
      current_run_id: id,
      task_file: `${TASK}/TASK.md`,
      current_flow_type: 'dev',
      lifecycle: 'held',
      phase: 'review-gate',
      agent: 'idle',
    },
  };
}

const liveRecipeContext: LiveRecipeContext = {
  source: 'recipe-run-live',
  recipeRunId: 'first',
  artifactRoot: path.join(artifacts, 'recipe-runs/first'),
  artifactManifest: null,
  recipeJson: null,
  recipeQualityArtifact: null,
  qualityReport: null,
  workerLearnings: null,
  isStale: false,
  selectionReason: 'latest-run',
};
const run = await seed(
  SLOT,
  (files) => {
    writeAttempt(files, 'package', [50, 50, 90], 'pass');
    writeAttempt(path.join(files, 'recipe-runs/first'), 'first', [120, 50, 50], 'fail');
    write(path.join(files, 'learnings.md'), '# Worker learnings\n\nWait for the list to settle.\n');
  },
  { liveRecipeContext },
);
const decided = await seed(
  DECIDED_SLOT,
  (files) => write(path.join(files, 'recipe.json'), recipe),
  {
    decisions: [
      {
        id: 'proof-review',
        type: 'engine_review_gate',
        title: 'Review ready',
        description: '',
        actions: [{ id: 'dismiss', label: 'Dismiss', style: 'secondary' }],
        createdAt: new Date().toISOString(),
        payload: {
          kind: 'review',
          prNumber: null,
          repo: null,
          recommendation: 'COMMENT',
          reviewMd: 'Recipe evidence proof review',
          lineComments: [],
          recipeJson: JSON.stringify(recipe),
        },
      },
    ],
  },
);
write(statusFile, { slots: [run.status, decided.status] });
writeFileSync(output, JSON.stringify({ run: run.id, decided: decided.id }));
process.exit(0);
