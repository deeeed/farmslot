import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, mock, test, type TestContext } from 'node:test';

import {
  digestRecipeDocument,
  Events,
  type Run,
  sanitizeLatestValidRecipeRunPointer,
} from '@farmslot/protocol';

import { retainFixtureTask } from '../../../../packages/run-bundle/src/retained.test-support.js';
import type { SlotVars } from '../core/config.js';

const isolatedHome = mkdtempSync(path.join(os.tmpdir(), 'recipe-rerun-e2e-home-'));
process.env.FARMSLOT_HOME = isolatedHome;
after(() => rm(isolatedHome, { recursive: true, force: true }));

await import('../runtime/mock-pty.test-support.js');

let repo = '';
let runnerScript = '';
let storedRuns: Run[] = [];
let slotRow: Record<string, unknown> = { current_run_id: null, slot_epoch: 1 };

const store = await import('../runs/store.js');
mock.module('../runs/store.js', {
  namedExports: {
    ...store,
    getRun: (id: string) => storedRuns.find((run) => run.id === id),
    getRunWithArchived: async (id: string) => storedRuns.find((run) => run.id === id),
    getAllRunsWithArchived: async () => [...storedRuns],
    updateRun: (id: string, patch: Partial<Run>) => {
      const idx = storedRuns.findIndex((run) => run.id === id);
      if (idx < 0) throw new Error(`Run not found: ${id}`);
      storedRuns[idx] = { ...storedRuns[idx]!, ...patch };
      return storedRuns[idx]!;
    },
    persistRunNow: async () => undefined,
  },
});

const config = await import('../core/config.js');
mock.module('../core/config.js', {
  namedExports: {
    ...config,
    loadSlotVars: async (): Promise<SlotVars> => ({
      slotId: 'slot-e2e',
      machine: 'local-e2e',
      host: 'localhost',
      repo,
      remoteRepo: repo,
      platform: 'web',
      sshUser: 'test',
      osType: 'darwin',
      claudePath: '',
      codexPath: '',
      opencodePath: '',
      cursorPath: '',
      grokPath: '',
      dispatchCmd: '',
      recycleCmd: '',
      session: 'e2e-session',
      slotMode: 'dispatch',
      slotEnabled: true,
      sshTarget: '',
      projectName: 'example',
      resourceVars: {},
      machineEnv: {},
    }),
    loadProjectVars: async () => ({
      projectName: 'example',
      projectConfig: path.join(repo, 'projects', 'example', 'project.json'),
      runtimeDir: '.agent',
      artifactDir: '.agent/artifacts',
      projectJson: {
        paths: { runtime_dir: '.agent', artifact_dir: '.agent/artifacts' },
        hooks: {
          recipe_run: `${runnerScript} {{recipe_path}} {{artifacts_dir}}`,
        },
      },
    }),
  },
});

const state = await import('../core/state.js');
mock.module('../core/state.js', {
  namedExports: {
    ...state,
    onSlotReset: () => undefined,
    readSlotRow: async () => ({ ...slotRow }),
    claimSlotStatusIf: async () => ({ claimed: true, epoch: 1 }),
    updateSlotStatusIf: async () => true,
  },
});

const fleetState = await import('../fleet/state.js');
mock.module('../fleet/state.js', {
  namedExports: {
    ...fleetState,
    loadFleetStatus: async () => ({
      slots: [
        {
          slot: 'slot-e2e',
          currentRunId: slotRow.current_run_id,
          phase: 'review-gate',
          lifecycle: 'ready',
          agent: 'idle',
        },
      ],
    }),
  },
});

const posture = await import('../run-engine/resource-posture.js');
mock.module('../run-engine/resource-posture.js', {
  namedExports: {
    ...posture,
    prepareRunPostureForValidation: async () => ({ ok: true }),
  },
});

const tmux = await import('../core/tmux.js');
mock.module('../core/tmux.js', {
  namedExports: {
    ...tmux,
    resolveTmuxSession: async () => 'e2e-session',
  },
});

const execution = await import('../core/exec.js');
mock.module('../core/exec.js', {
  namedExports: {
    ...execution,
    execOnSlot: async (
      vars: SlotVars,
      command: string,
      opts?: Parameters<typeof execution.execOnSlot>[2],
    ) => {
      if (command.startsWith('tmux has-session')) {
        return { exitCode: 0, stdout: 'ok\n', stderr: '' };
      }
      if (command.includes('rev-parse --abbrev-ref HEAD')) {
        return { exitCode: 0, stdout: 'feat/test\n', stderr: '' };
      }
      return execution.execOnSlot(vars, command, opts);
    },
  },
});

const { makeRun } = await import('../run-engine/test-fixtures.js');
const { runBundleStore } = await import('../run-completion/retained-artifacts.js');
const { recipeRerun } = await import('./recipe.js');

async function setupFollowUpFixture(t: TestContext, runnerMode: 'pass' | 'invalid') {
  repo = await mkdtemp(path.join(os.tmpdir(), 'recipe-rerun-e2e-'));
  const ancestorRoot = await mkdtemp(path.join(os.tmpdir(), 'recipe-rerun-e2e-ancestor-'));
  const orchTaskRoot = config.getOrchestratorTaskRoot('example', {
    paths: { runtime_dir: '.agent', artifact_dir: '.agent/artifacts' },
  });
  const taskRel = `e2e-${randomUUID().slice(0, 8)}`;
  const localTaskDir = path.join(orchTaskRoot, taskRel);
  t.after(async () => {
    await rm(repo, { recursive: true, force: true });
    await rm(ancestorRoot, { recursive: true, force: true });
    await rm(localTaskDir, { recursive: true, force: true });
  });

  // Retained ancestor with canonical Recipe v1 recipe.json
  const ancestorTaskDir = path.join(ancestorRoot, 'task');
  await mkdir(path.join(ancestorTaskDir, 'artifacts'), { recursive: true });
  const recipeDocument = {
    $schema: 'https://farmslot.io/schemas/recipe-v1.schema.json',
    description: 'Zero-LLM follow-up recipe replay.',
    workflow: {
      entry: 'done',
      nodes: { done: { action: 'end', status: 'pass' } },
    },
  };
  const recipeDigest = digestRecipeDocument(recipeDocument);
  await writeFile(
    path.join(ancestorTaskDir, 'artifacts', 'recipe.json'),
    JSON.stringify(recipeDocument),
  );
  const ancestor = makeRun({
    id: randomUUID(),
    flowType: 'dev',
    status: 'done',
    project: 'example',
    familyId: 'fam-e2e',
    ticketOrPr: 'owner/repo#500',
    prNumber: 500,
    taskFile: path.join(ancestorTaskDir, 'TASK.md'),
  });
  await retainFixtureTask(ancestorRoot, ancestor, await runBundleStore(true));

  // Follow-up run with no local recipe.json yet
  await mkdir(path.join(localTaskDir, 'artifacts'), { recursive: true });
  await writeFile(path.join(localTaskDir, 'TASK.md'), '# Follow-up task\n');
  const workerTaskDir = path.join(
    repo,
    config.resolveProjectTaskDirName({
      paths: { runtime_dir: '.agent', artifact_dir: '.agent/artifacts' },
    }),
    taskRel,
  );
  await mkdir(path.join(workerTaskDir, 'artifacts'), { recursive: true });

  const followUp = makeRun({
    id: randomUUID(),
    flowType: 'pr-complete',
    status: 'done',
    parentRunId: ancestor.id,
    project: 'example',
    familyId: 'fam-e2e',
    ticketOrPr: 'owner/repo#500',
    prNumber: 500,
    branch: 'feat/test',
    slotId: 'slot-e2e',
    taskFile: path.join(localTaskDir, 'TASK.md'),
  });
  storedRuns = [ancestor, followUp];
  slotRow = { current_run_id: followUp.id, slot_epoch: 1 };

  runnerScript = path.join(repo, 'run-recipe.mjs');
  const scriptBody =
    runnerMode === 'pass'
      ? `#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
const [recipePath, artifactsDir] = process.argv.slice(2);
fs.mkdirSync(artifactsDir, { recursive: true });
fs.copyFileSync(recipePath, path.join(artifactsDir, 'recipe.json'));
fs.writeFileSync(path.join(artifactsDir, 'summary.json'), JSON.stringify({
  status: 'pass',
  passed: 1,
  failed: 0,
  total: 1,
  cause_counts: { subject: 0, harness: 0, environment: 0, unknown: 0 },
}));
fs.writeFileSync(path.join(artifactsDir, 'trace.json'), JSON.stringify([
  { nodeId: 'done', action: 'end', ok: true, artifacts: [] },
]));
fs.writeFileSync(path.join(artifactsDir, 'recipe-resolution.json'), JSON.stringify({
  schema_version: 1,
  root: { ref: '$root', digest: ${JSON.stringify(recipeDigest)} },
  dependencies: [],
  edges: [],
}));
fs.writeFileSync(path.join(artifactsDir, 'artifact-manifest.json'), JSON.stringify({
  version: 1,
  runStatus: 'pass',
  artifacts: [
    { path: 'recipe.json', type: 'recipe' },
    { path: 'summary.json', type: 'summary' },
    { path: 'trace.json', type: 'trace' },
  ],
}));
`
      : `#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
const [, artifactsDir] = process.argv.slice(2);
fs.mkdirSync(artifactsDir, { recursive: true });
// Intentionally omit trace.json and artifact-manifest.json so Recipe v1 validation fails.
fs.writeFileSync(path.join(artifactsDir, 'summary.json'), JSON.stringify({ status: 'pass' }));
`;
  await writeFile(runnerScript, scriptBody);
  await chmod(runnerScript, 0o755);

  return { ancestor, followUp, workerTaskDir, localTaskDir };
}

test('recipeRerun stages ancestor recipe, validates passing artifacts, promotes latest-valid-recipe-run.json, and refreshes artifactBundle', async (t) => {
  const { ancestor, followUp, workerTaskDir } = await setupFollowUpFixture(t, 'pass');
  let completion: { requestId: string; exitCode: number; error?: string } | undefined;
  let resolveDone!: () => void;
  const done = new Promise<void>((resolve) => {
    resolveDone = resolve;
  });

  const { requestId } = await recipeRerun(
    { runId: followUp.id, slotId: 'slot-e2e', sourceRunId: ancestor.id },
    (event, payload) => {
      if (event === Events.SCRIPT_COMPLETE) {
        completion = payload as { requestId: string; exitCode: number; error?: string };
        resolveDone();
      }
    },
  );
  await done;

  assert.equal(completion?.requestId, requestId);
  assert.equal(completion?.exitCode, 0);
  assert.equal(completion?.error, undefined);

  const pointerPath = path.join(workerTaskDir, 'artifacts', 'latest-valid-recipe-run.json');
  assert.equal(existsSync(pointerPath), true);
  const pointer = sanitizeLatestValidRecipeRunPointer(
    JSON.parse(await readFile(pointerPath, 'utf8')),
  );
  assert.ok(pointer);
  assert.equal(pointer.runId, requestId);
  assert.equal(pointer.relativeArtifactRoot, `recipe-runs/${requestId}`);
  const refreshed = storedRuns.find((run) => run.id === followUp.id);
  assert.ok(refreshed?.artifactBundle?.bundleDigest, 'expected refreshed retained artifactBundle');
});

test('recipeRerun does not promote latest-valid-recipe-run.json when Recipe v1 artifact validation fails', async (t) => {
  const { ancestor, followUp, workerTaskDir } = await setupFollowUpFixture(t, 'invalid');
  let completion: { requestId: string; exitCode: number; error?: string } | undefined;
  let resolveDone!: () => void;
  const done = new Promise<void>((resolve) => {
    resolveDone = resolve;
  });

  const { requestId } = await recipeRerun(
    { runId: followUp.id, slotId: 'slot-e2e', sourceRunId: ancestor.id },
    (event, payload) => {
      if (event === Events.SCRIPT_COMPLETE) {
        completion = payload as { requestId: string; exitCode: number; error?: string };
        resolveDone();
      }
    },
  );
  await done;

  assert.equal(completion?.requestId, requestId);
  assert.equal(completion?.exitCode, 1);
  assert.match(completion?.error ?? '', /invalid Recipe v1 artifacts/);
  assert.equal(
    existsSync(path.join(workerTaskDir, 'artifacts', 'latest-valid-recipe-run.json')),
    false,
  );
});
