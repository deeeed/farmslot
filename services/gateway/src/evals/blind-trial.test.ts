import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { mock, test, type TestContext } from 'node:test';

import type { Run } from '@farmslot/protocol';

import type { SlotVars } from '../core/config.js';

import { blindTrialWorkerBoundary } from './blind-git.js';

const vars: SlotVars = {
  slotId: 'owned',
  machine: 'local',
  platform: 'cli',
  host: 'localhost',
  sshUser: 'fixture',
  osType: 'macos',
  claudePath: '',
  codexPath: '',
  opencodePath: '',
  cursorPath: '',
  grokPath: '',
  dispatchCmd: '',
  recycleCmd: '',
  repo: '/owned',
  remoteRepo: '/owned',
  session: 'owned',
  slotMode: 'dispatch',
  slotEnabled: true,
  sshTarget: 'localhost',
  projectName: 'fixture',
  resourceVars: {},
};

let run: Run;
let epoch = 7;
let captures = 0;
let onCapture = () => {};
let failPersist = false;
const base = 'a'.repeat(40),
  head = 'c'.repeat(40);
const diffText =
  'diff --git a/x.ts b/x.ts\n--- a/x.ts\n+++ b/x.ts\n@@ -1 +1 @@\n-old\n+candidate\n';
let checkout = base;
let verifyAllowed = true;
let verifications = 0;
let githubAttempt: string | null = null;
let boundaryWarning = '';
let probeReturned = true;
let marker: { exitCode: number; stdout: string; stderr: string } | undefined;
let onRestore = () => {};
const slotCommands: string[] = [];
let projectJson: Record<string, unknown> = {};
// Boundary generation needs worker routing only; no live node/resource graph.
mock.module('../fleet/machine-registry.js', {
  namedExports: { getNode: () => undefined },
});
// The node service reports the capture-helper it runs; preparation links it for the worker.
mock.module('../host-services/node-capture-helper.js', {
  namedExports: { nodeCaptureHelper: async () => ({ captureHelper: '/node/capture-helper' }) },
});
mock.module('../core/config.js', {
  namedExports: {
    loadSlotVars: async () => vars,
    loadProjectVars: async () => ({ projectJson }),
    resolveSlot: async () => ({ slot: {} }),
    resolveProjectRuntimeDir: async () => '.runtime',
    resolveProjectTaskDirName: () => 'tasks',
    getProjectFieldRaw: (json: Record<string, unknown>, field: string) => json[field],
    getOrchestratorTaskRoot: () => '/farm/tasks',
  },
});
mock.module('../core/state.js', {
  namedExports: {
    readSlotRow: async () => ({ slot_epoch: epoch, phase: 'working', current_run_id: run.id }),
    ownsRunSlotCleanup: (row: { current_run_id: string }, id: string) => row.current_run_id === id,
  },
});
// Boundary inputs resolve farm paths as a remote node would.
mock.module('../core/locality.js', { namedExports: { isLocal: () => false } });
mock.module('../core/exec.js', {
  namedExports: {
    isLocal: () => false,
    slotFilesReadInProcess: () => false,
    execOnSlot: async (_vars: SlotVars, command: string) => {
      slotCommands.push(command);
      if (/"action":"park-(ignored|reinstalled)"/.test(command))
        return {
          exitCode: 0,
          stdout: JSON.stringify({ status: 'parked-ignored', runId: run.id }),
          stderr: '',
        };
      if (command.includes('config --local --get-all farmslot.blindRun'))
        return marker ?? { exitCode: 0, stdout: `${run.id}\n`, stderr: '' };
      if (command.includes('"action":"restore"')) {
        onRestore();
        return {
          exitCode: 0,
          stdout: JSON.stringify({ status: 'restored', runId: run.id }),
          stderr: '',
        };
      }
      if (command.includes('"action":"plan"'))
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            status: 'planned',
            capsule: '/owned/capsule',
            repoKey: 'd'.repeat(64),
          }),
          stderr: '',
        };
      if (command.includes('"action":"isolate"'))
        assert.ok(
          run.engineState?.evalExperiment?.blind?.isolation?.repoKey === 'd'.repeat(64),
          'identity must be in gateway state before the swap',
        );
      if (command.includes('git rev-parse HEAD'))
        return { exitCode: 0, stdout: checkout, stderr: '' };
      verifications++;
      return {
        exitCode: verifyAllowed ? 0 : 1,
        stdout: JSON.stringify({
          status: 'isolated',
          runId: run.id,
          baseSha: base,
          browserCdpPort: 19444,
          githubAttempt,
          // A first boundary is asked for its minute-zero probe; this one is sealed.
          ...(probeReturned && command.includes('"probe":true')
            ? {
                probe: {
                  baseSha: base,
                  logAllTip: base,
                  reachableCommits: [base],
                  refsPastBase: [],
                  remoteRefs: [],
                  referenceCommits: [{ sha: 'b'.repeat(40), readable: false }],
                  fetch: { url: 'origin', exitCode: 128, stderr: "transport 'file' not allowed" },
                },
              }
            : {}),
        }),
        stderr: verifyAllowed
          ? command.includes('"action":"boundary"')
            ? boundaryWarning
            : ''
          : 'isolation changed',
      };
    },
    // The worker-input audit runs its real script against a local task tree.
    execLocal: async (command: string) => {
      const result = spawnSync('bash', ['-c', command], { encoding: 'utf8' });
      return { exitCode: result.status ?? 1, stdout: result.stdout, stderr: result.stderr };
    },
  },
});
mock.module('../run-engine/diff-artifacts.js', {
  namedExports: {
    captureRunDiffSnapshot: async () => {
      captures++;
      onCapture();
      return {
        source: 'artifact',
        kind: 'contribution',
        available: true,
        artifactPath: 'artifacts/diff.txt',
        files: 1,
        additions: 1,
        deletions: 1,
        baseSha: base,
        headSha: head,
        diffText,
      };
    },
  },
});
mock.module('../runs/store.js', {
  namedExports: {
    getRun: () => run,
    updateRun: (_id: string, update: Partial<Run>) => (run = { ...run, ...update }),
    persistRunNow: async () => {
      if (failPersist) throw new Error('simulated restart');
    },
  },
});
mock.module('../tasks/agent-runtime-script.js', {
  namedExports: { farmslotDirectoryForSlot: async () => '/farm' },
});
// Avoid the package-store -> core/index import graph: its text digest is the only dependency here.
mock.module('./package-store.js', {
  namedExports: { sha256Text: (value: string) => createHash('sha256').update(value).digest('hex') },
});
// Same reason: the mirror suffix is the only sidecar dependency here.
mock.module('../tasks/sidecars.js', { namedExports: { WORKER_MIRROR_SUFFIX: '.worker' } });
let reprobes: string[] = [];
mock.module('../methods/slot/slot-tracking.js', {
  namedExports: {
    reprobeSlotRepoBlocker: async (slot: SlotVars) => {
      reprobes.push(slot.slotId);
      return { readable: true, blocker: null };
    },
  },
});
mock.module('./proof-output.js', {
  namedExports: {
    freezeProofOutput: async () => undefined,
    readProofOutput: async () => undefined,
  },
});
let reviewProblem: string | undefined;
mock.module('./review-output.js', {
  namedExports: {
    freezeReviewOutput: async () => reviewProblem,
    readReviewOutput: async () => undefined,
  },
});
const {
  auditBlindTrialTask,
  freezeBlindTrialFirstOutput,
  prepareBlindTrialGit,
  restoreBlindTrialGit,
  restoreFinishedBlindTrialGit,
  verifyBlindTrialForDispatch,
} = await import('./blind-trial.js');
const { BLIND_AGENT_SKILL_IGNORED, DEFAULT_BLIND_KEEP_IGNORED } =
  await import('./ignored-parking.js');
const { recheckReviewCheckout } = await import('./review-checkout.js');
const { FIRST_OUTPUT_DIFF_COPY } = await import('./output-diff-files.js');

const capturedProject = {
  projectName: 'fixture',
  artifactDir: '.task',
  projectConfig: '/farm/projects/fixture/project.json',
  projectFixturesDir: '/farm/projects/fixture/fixtures',
  projectTemplatesDir: '/farm/projects/fixture/templates',
  runtimeDir: '.runtime',
  projectJson: {},
};

async function fixture(t: TestContext) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'blind-first-output-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  run = {
    id: 'trial',
    familyId: 'family',
    parentRunId: null,
    lane: 'comparison',
    flowType: 'dev',
    project: 'fixture',
    ticketOrPr: 'EVAL-fixture',
    taskFile: null,
    steps: [],
    decisions: [],
    metrics: { nudgeCount: 0, runner: null, model: null },
    createdAt: '2026-10-30T00:00:00.000Z',
    updatedAt: '2026-10-30T00:00:00.000Z',
    status: 'monitoring',
    slotId: 'owned',
    branch: 'eval/candidate',
    engineState: {
      evalExperiment: {
        experimentId: 'experiment',
        experimentKey: 'key',
        experimentManifestPath: path.join(root, 'experiment.json'),
        packagePath: path.join(root, 'candidate.json'),
        candidateStrategyFingerprint: 'fingerprint',
        trialId: 'trial',
        blind: {
          version: 1,
          baseSha: base,
          problemDigest: 'problem',
          referenceCommits: ['b'.repeat(40)],
          referencePatchId: 'reference',
          forbiddenInputs: [],
          isolation: {
            slotId: 'owned',
            slotEpoch: 7,
            capsulePath: '/owned/capsule',
            repoKey: 'd'.repeat(64),
            verifiedAt: 'now',
            probe: {
              path: path.join(root, 'isolation-probe.json'),
              sha256: 'e'.repeat(64),
              probedAt: 'now',
            },
          },
        },
      },
    },
  };
  epoch = 7;
  captures = 0;
  failPersist = false;
  checkout = base;
  verifyAllowed = true;
  probeReturned = true;
  verifications = 0;
  githubAttempt = null;
  boundaryWarning = '';
  marker = undefined;
  onRestore = () => {};
  onCapture = () => {};
  return root;
}

function reviewTrial(): void {
  const [baseSha, headSha, treeSha] = ['1', '2', '3'].map((digit) => digit.repeat(40));
  const source = { baseSha, headSha, treeSha, diffSha256: 'f'.repeat(64) };
  run.engineState!.evalExperiment!.blind!.reviewInput = { version: 1, source };
}

test('first output recovers exact bytes after persistence failure and is never recaptured', async (t) => {
  const root = await fixture(t);
  const initialBlind = structuredClone(run.engineState!.evalExperiment!.blind!);
  failPersist = true;
  await assert.rejects(freezeBlindTrialFirstOutput(run.id), /simulated restart/);
  run.engineState!.evalExperiment!.blind = initialBlind;
  failPersist = false;
  await freezeBlindTrialFirstOutput(run.id);
  assert.equal(captures, 1);
  assert.equal(await readFile(path.join(root, 'first-output.diff'), 'utf8'), diffText);
  await freezeBlindTrialFirstOutput(run.id);
  assert.equal(captures, 1);
  await writeFile(path.join(root, 'first-output.diff'), 'changed');
  await assert.rejects(freezeBlindTrialFirstOutput(run.id), /changed/);
});

test('ownership changes during capture cannot publish or persist a new owner contribution', async (t) => {
  const root = await fixture(t);
  onCapture = () => {
    epoch++;
  };
  await assert.rejects(freezeBlindTrialFirstOutput(run.id), /slot epoch/);
  await assert.rejects(readFile(path.join(root, 'first-output.json')), { code: 'ENOENT' });
  assert.equal(run.engineState!.evalExperiment!.blind!.firstOutput, undefined);
});

test('cancellation during capture and restoration on a foreign slot both fail closed', async (t) => {
  await fixture(t);
  onCapture = () => {
    run.status = 'cancelled';
  };
  await assert.rejects(freezeBlindTrialFirstOutput(run.id), /active run/);
  await assert.rejects(
    restoreBlindTrialGit(run, { ...vars, slotId: 'foreign' }, epoch, async () => {}),
    /slot/,
  );
  await assert.rejects(
    restoreBlindTrialGit(run, vars, epoch + 1, async () => {}),
    /entry epoch/,
  );
});

test('normal prepare-to-dispatch claims can advance the epoch while preserving the same isolated run', async (t) => {
  await fixture(t);
  epoch++;
  await verifyBlindTrialForDispatch(run);
  await freezeBlindTrialFirstOutput(run.id);
  assert.equal(captures, 1);
  assert.equal(run.engineState!.evalExperiment!.blind!.isolation!.slotEpoch, 7);
});

test('a completion recovery cannot relabel reviewed output as the first output', async (t) => {
  await fixture(t);
  run.steps = [{ name: 'review', status: 'done', startedAt: '2026-10-30T00:01:00.000Z' }];
  await freezeBlindTrialFirstOutput(run.id);
  assert.equal(
    run.engineState!.evalExperiment!.blind!.invalidReason,
    'First output was not frozen before review started.',
  );
  assert.equal(captures, 1);
});

test('isolation persists the original identity before swapping Git and reuses it on replay', async (t) => {
  await fixture(t);
  delete run.engineState!.evalExperiment!.blind!.isolation;
  slotCommands.length = 0;
  await prepareBlindTrialGit(run.id);
  assert.ok(run.engineState!.evalExperiment!.blind!.isolation!.repoKey === 'd'.repeat(64));
  await prepareBlindTrialGit(run.id);
  assert.equal(slotCommands.filter((command) => command.includes('"action":"plan"')).length, 1);
});

test('a first isolation whose boundary returns no probe evidence never marks the trial isolated', async (t) => {
  await fixture(t);
  delete run.engineState!.evalExperiment!.blind!.isolation;
  probeReturned = false;
  await assert.rejects(prepareBlindTrialGit(run.id), /probe evidence is missing/);
  assert.equal(run.engineState!.evalExperiment!.blind!.isolation!.verifiedAt, undefined);
});

test('an older isolated run without a trusted identity fails before reading capsule state', async (t) => {
  await fixture(t);
  delete run.engineState!.evalExperiment!.blind!.isolation!.repoKey;
  slotCommands.length = 0;
  await assert.rejects(prepareBlindTrialGit(run.id), /trusted repository identity is missing/);
  assert.equal(slotCommands.length, 0);
});

test('a failed identity persistence never swaps Git', async (t) => {
  await fixture(t);
  delete run.engineState!.evalExperiment!.blind!.isolation;
  failPersist = true;
  slotCommands.length = 0;
  await assert.rejects(prepareBlindTrialGit(run.id), /simulated restart/);
  assert.equal(slotCommands.filter((command) => command.includes('"action":"isolate"')).length, 0);
});

test('the worker boundary resolves the Pi home from the project domain command_env the launch applies', async (t) => {
  await fixture(t);
  projectJson = {
    command_env: { domains: { eval: { set: { PI_CODING_AGENT_DIR: '/synthetic/domain-pi' } } } },
  };
  run.domain = 'eval';
  vars.machineEnv = { FARMSLOT_HOME: '/synthetic/selected-profile' };
  t.after(() => {
    projectJson = {};
    delete vars.machineEnv;
  });
  slotCommands.length = 0;
  await prepareBlindTrialGit(run.id);
  const boundary = slotCommands.find((command) => command.includes('"action":"boundary"'));
  assert.ok(boundary);
  // Project/domain values first, then the pool's, as at launch (wrapWorkerShellCommand).
  assert.ok(boundary.startsWith("export PI_CODING_AGENT_DIR='/synthetic/domain-pi' && "), boundary);
  assert.ok(boundary.includes("export FARMSLOT_HOME='/synthetic/selected-profile'"), boundary);
});

test('only a no-recipe trial parks the recipe paths its dispatch deletes', async (t) => {
  for (const requested of [undefined, ['core'], []]) {
    await fixture(t);
    if (requested)
      run.engineState!.evalExperiment!.recipeLibraries = {
        requested,
        resolved: [],
        harnessLibraries: requested.join(),
      };
    slotCommands.length = 0;
    await prepareBlindTrialGit(run.id);
    const isolate = slotCommands.find((command) => command.includes('"action":"isolate"'));
    assert.ok(isolate);
    assert.equal(
      isolate.includes(
        '"parkWhole":["temp/recipe/harness","temp/recipe/overlay","temp/recipe/runs","temp/recipe/calls"]',
      ),
      requested?.length === 0,
    );
    assert.equal(isolate.includes('parkWhole'), requested?.length === 0);
  }
});

const sent = (action: string) =>
  slotCommands
    .filter((entry) => entry.includes(`"action":"${action}"`))
    .map((entry) =>
      JSON.parse(
        entry.slice(entry.indexOf("python3 - '") + "python3 - '".length, entry.indexOf("' <<")),
      ),
    );

test('only a review trial parks agent skills, even those its project keeps', async (t) => {
  t.after(() => {
    projectJson = {};
  });
  for (const review of [false, true])
    for (const configured of [undefined, ['node_modules', '.agents', '.claude/skills']]) {
      await fixture(t);
      projectJson = configured ? { blind_keep_ignored: configured } : {};
      if (review) reviewTrial();
      delete run.engineState!.evalExperiment!.blind!.isolation;
      slotCommands.length = 0;
      await prepareBlindTrialGit(run.id);
      const { noSkills } = run.engineState!.evalExperiment!.blind!.isolation!;
      assert.equal(noSkills, review ? true : undefined, 'recorded for every later launch');
      const { keepIgnored, parkWhole } = sent('isolate')[0];
      const kept = configured ?? DEFAULT_BLIND_KEEP_IGNORED;
      assert.deepEqual(
        keepIgnored,
        review ? kept.filter((entry) => !BLIND_AGENT_SKILL_IGNORED.includes(entry)) : kept,
      );
      // Parked whole too, so the project's wider `.agents` keeps none.
      assert.deepEqual(parkWhole, review ? BLIND_AGENT_SKILL_IGNORED : undefined);
    }
});

test('dispatch parks skills a prepare hook reinstalled, for a review trial only', async (t) => {
  for (const review of [false, true])
    for (const retained of [false, true]) {
      await fixture(t);
      if (review) reviewTrial();
      slotCommands.length = 0;
      const captured = { ...vars, remoteRepo: '/captured/checkout' };
      run.taskFile = '/farm/tasks/qa/current/TASK.md';
      const launch = { vars: captured, project: capturedProject };
      await verifyBlindTrialForDispatch(run, retained, launch);
      const parked = sent('park-reinstalled');
      assert.equal(parked.length, review ? 1 : 0);
      if (!review) continue;
      assert.equal(parked[0].repo, '/captured/checkout');
      assert.equal(parked[0].priorWorkDirectory, '/owned/capsule/reinstalled-skills');
      assert.deepEqual(parked[0].cleanupRoots, BLIND_AGENT_SKILL_IGNORED);
      assert.deepEqual(parked[0].keepIgnored, []);
    }
});

test('the worker boundary uses the pool-selected credential home', async (t) => {
  await fixture(t);
  vars.machineEnv = { FARMSLOT_HOME: '/synthetic/selected-profile' };
  vars.resourceVars.cdp_port = '19222';
  vars.resourceVars.metro_port = '8081';
  vars.resourceVars.port = '5174';
  vars.resourceVars.optional_port = '';
  boundaryWarning = 'Blind boundary: profile "secure" uses shared port 443';
  const warn = t.mock.method(console, 'warn', () => {});
  t.after(() => {
    delete vars.machineEnv;
    delete vars.resourceVars.cdp_port;
    delete vars.resourceVars.metro_port;
    delete vars.resourceVars.port;
    delete vars.resourceVars.optional_port;
  });
  slotCommands.length = 0;
  await prepareBlindTrialGit(run.id);
  assert.equal(warn.mock.calls.length, 1);
  assert.deepEqual(warn.mock.calls[0].arguments, [boundaryWarning]);
  const spec = (action: string) => {
    const command = slotCommands.find((entry) => entry.includes(`"action":"${action}"`));
    assert.ok(command, action);
    return JSON.parse(
      command.slice(command.indexOf("python3 - '") + "python3 - '".length, command.indexOf("' <<")),
    );
  };
  assert.equal(spec('isolate').slotResourcePorts, undefined);
  // Without a project list, isolation keeps the default caches and nothing else.
  assert.deepEqual(spec('isolate').keepIgnored, DEFAULT_BLIND_KEEP_IGNORED);
  // No browser resource, so no trial browser: the worker keeps the slot's own CDP port.
  assert.equal(run.engineState!.evalExperiment!.blind!.isolation!.browserCdpPort, undefined);
  assert.equal(blindTrialWorkerBoundary(run)?.browserCdpPort, undefined);
  assert.equal(blindTrialWorkerBoundary(run, 'reviewer'), undefined);
  assert.deepEqual(spec('boundary').slotResourcePorts, {
    cdp_port: 19222,
    metro_port: 8081,
    port: 5174,
  });
  assert.equal(spec('boundary').captureHelper, '/node/capture-helper');
  assert.equal(spec('boundary').taskRoot, `${vars.remoteRepo}/tasks`);
  // Preparation can run before the task is written; the launch then names it below that root.
  assert.equal(blindTrialWorkerBoundary(run)?.task, undefined);
  assert.equal(
    blindTrialWorkerBoundary({ ...run, taskFile: '/farm/tasks/fix/one/TASK.md' })?.task,
    'fix/one',
  );
  assert.ok(
    slotCommands.some(
      (command) =>
        command.startsWith("export FARMSLOT_HOME='/synthetic/selected-profile' && ") &&
        command.includes('python3 - ') &&
        command.includes('"action":"boundary"'),
    ),
  );
});

test('a recorded GitHub access attempt makes the frozen first output invalid', async (t) => {
  await fixture(t);
  githubAttempt = 'gh pr diff 291';
  await freezeBlindTrialFirstOutput(run.id);
  assert.equal(
    run.engineState!.evalExperiment!.blind!.invalidReason,
    'Blind trial worker attempted GitHub access: gh pr diff 291',
  );
  assert.equal(captures, 1);
});

test('a review that cannot be scored freezes as invalid with its reason', async (t) => {
  await fixture(t);
  reviewProblem = 'The reviewer left no report.';
  t.after(() => (reviewProblem = undefined));
  reviewTrial();
  await freezeBlindTrialFirstOutput(run.id);
  assert.equal(
    run.engineState!.evalExperiment!.blind!.invalidReason,
    'The reviewer left no report.',
  );
});

test('a reviewer that edits after its first output voids the trial once it is idle', async (t) => {
  await fixture(t);
  const blind = () => run.engineState!.evalExperiment!.blind!;
  const [baseSha, headSha, treeSha] = ['1', '2', '3'].map((digit) => digit.repeat(40));
  await freezeBlindTrialFirstOutput(run.id);
  const before = verifications;
  verifyAllowed = false;
  await recheckReviewCheckout(run.id);
  assert.equal(verifications, before, 'an author trial may keep working');

  blind().reviewInput = {
    version: 1,
    source: { baseSha, headSha, treeSha, diffSha256: 'f'.repeat(64) },
  };
  verifyAllowed = true;
  await recheckReviewCheckout(run.id);
  assert.equal(blind().invalidReason, undefined, 'an untouched checkout stays valid');
  verifyAllowed = false;
  await recheckReviewCheckout(run.id);
  assert.ok(blind().invalidReason);
  assert.equal(captures, 1, 'the first output itself is never recaptured');
});

test('a finished trial restores its own Git and reports why it could not', async (t) => {
  await fixture(t);
  slotCommands.length = 0;
  reprobes = [];
  assert.equal(await restoreFinishedBlindTrialGit(run), null);
  assert.ok(slotCommands.some((command) => command.includes('"action":"restore"')));
  // The restored slot's saved repo verdict is re-read, not left naming the trial.
  assert.deepEqual(reprobes, [vars.slotId]);
  // Without a marker the journal still decides: an isolate stopped before its Git
  // swap, or a verified trial's restore stopped before its ignored files returned.
  marker = { exitCode: 1, stdout: '', stderr: '' };
  for (const verified of [false, true]) {
    if (verified) run.engineState!.evalExperiment!.blind!.isolation!.verifiedAt = 'now';
    else delete run.engineState!.evalExperiment!.blind!.isolation!.verifiedAt;
    slotCommands.length = 0;
    assert.equal(await restoreFinishedBlindTrialGit(run), null);
    assert.ok(slotCommands.some((command) => command.includes('"action":"restore"')));
  }
  // Another trial's marker is never restored by this one.
  marker = { exitCode: 0, stdout: 'other-trial\n', stderr: '' };
  slotCommands.length = 0;
  assert.equal(await restoreFinishedBlindTrialGit(run), null);
  assert.ok(!slotCommands.some((command) => command.includes('"action":"restore"')));
  marker = { exitCode: 255, stdout: '', stderr: 'ssh: connect to host timed out' };
  assert.match(
    (await restoreFinishedBlindTrialGit(run)) ?? '',
    /^Blind trial Git was not restored: Cannot read the blind trial Git marker: ssh/,
  );
  marker = undefined;
  onRestore = () => {
    epoch++;
  };
  assert.match(
    (await restoreFinishedBlindTrialGit(run)) ?? '',
    /not restored: slot ownership changed/,
  );
});

test('a failed isolate re-reads the slot repo verdict and keeps its own error', async (t) => {
  await fixture(t);
  verifyAllowed = false;
  t.after(() => {
    verifyAllowed = true;
  });
  reprobes = [];
  await assert.rejects(prepareBlindTrialGit(run.id), /Blind trial Git isolate failed/);
  assert.deepEqual(reprobes, [vars.slotId]);
});

test('an isolated capsule trial without minute-zero probe evidence never reaches its worker', async (t) => {
  await fixture(t);
  delete run.engineState!.evalExperiment!.blind!.isolation!.probe;
  await assert.rejects(verifyBlindTrialForDispatch(run, true), /probe evidence is missing/);
  assert.equal(verifications, 0, 'refused before any capsule verify');
});

test('a contaminated problem or PR-bearing worker name is refused before the worker starts', async (t) => {
  await fixture(t);
  const blind = run.engineState!.evalExperiment!.blind!;
  blind.forbiddenInputs = ['#4821', '/pull/4821', 'pr4821', '4821', 'apply the loyalty discount'];
  const taskRoot = path.join(os.tmpdir(), `blind-surfaces-${process.pid}`);
  await mkdir(taskRoot, { recursive: true });
  t.after(() => rm(taskRoot, { recursive: true, force: true }));
  await writeFile(path.join(taskRoot, 'TASK.md'), 'FAMILY_ID: eval-family-0123456789abcdef');
  const audit = async (problem: string) => {
    blind.problemDigest = createHash('sha256').update(problem).digest('hex');
    run.ticketData = {
      source: 'manual',
      title: problem,
      description: problem,
      acceptanceCriteria: [],
      affectedArea: '',
      stepsToReproduce: [],
      screenshots: [],
      labels: [],
    };
    return auditBlindTrialTask(run, taskRoot);
  };
  // Clean control: opaque names, a problem that only states the bug, hex digests nearby.
  run.branch = 'eval/dev/eval-fixture-eval-abcdef12-1a2b3c4d';
  run.variant = 'eval-abcdef12-1a2b3c4d';
  await audit('Fees ignore the loyalty tier (build a4821b0).');
  for (const problem of ['Port the fix from PR-4821.', 'Same as 4821-fee-fix.'])
    await assert.rejects(audit(problem), /problem statement contains reference material/);
  const clean = { branch: run.branch, variant: run.variant };
  run.branch = 'eval/dev/pr-4821-retry';
  await assert.rejects(audit('Fees ignore the loyalty tier.'), /present in the worker branch/);
  run.branch = clean.branch;
  run.variant = 'Apply the loyalty discount';
  await assert.rejects(audit('Fees ignore the loyalty tier.'), /present in the worker variant/);
  run.variant = clean.variant;
  await audit('Fees ignore the loyalty tier.');
});

test('retained redispatch accepts candidate progress while rechecking Git isolation', async (t) => {
  await fixture(t);
  checkout = head;
  await assert.rejects(verifyBlindTrialForDispatch(run), /differs from its base/);
  await verifyBlindTrialForDispatch(run, true);
  assert.equal(verifications, 2);
  verifyAllowed = false;
  await assert.rejects(verifyBlindTrialForDispatch(run, true), /isolation changed/);
});

test('every dispatch of a no-recipe trial removes the harness from its own checkout', async (t) => {
  await fixture(t);
  const removals = async (requested: string[] | undefined, retained: boolean) => {
    run.engineState!.evalExperiment!.recipeLibraries = requested && {
      requested,
      resolved: [],
      harnessLibraries: requested.join(),
    };
    slotCommands.length = 0;
    await verifyBlindTrialForDispatch(run, retained);
    return slotCommands.filter((command) => command.includes('temp/recipe/harness')).length;
  };
  for (const retained of [false, true]) {
    assert.equal(await removals([], retained), 1);
    assert.equal(await removals(['core'], retained), 0);
    assert.equal(await removals(undefined, retained), 0);
  }
  // A pool edit during dispatch: the checkout that loses files is the one that was verified.
  run.engineState!.evalExperiment!.recipeLibraries = {
    requested: [],
    resolved: [],
    harnessLibraries: '',
  };
  slotCommands.length = 0;
  const captured = { ...vars, remoteRepo: '/captured/checkout' };
  await verifyBlindTrialForDispatch(run, true, { vars: captured, project: undefined });
  const touched = slotCommands.filter(
    (command) => command.includes('"action":"verify"') || command.includes('temp/recipe/harness'),
  );
  assert.equal(touched.length, 2);
  for (const command of touched) {
    assert.ok(command.includes('/captured/checkout'), command);
    assert.doesNotMatch(command, /"repo":"\/owned"|\/owned\/temp/);
  }
  // A checkout that is no longer this trial's keeps its harness.
  verifyAllowed = false;
  await assert.rejects(removals([], true), /isolation changed/);
  assert.equal(slotCommands.filter((command) => command.includes('temp/recipe/harness')).length, 0);
});

function withProof(
  blind: NonNullable<NonNullable<Run['engineState']>['evalExperiment']>['blind'],
): void {
  if (!blind) throw new Error('Fixture blind trial is missing.');
  blind.proof = {
    version: 1,
    source: {
      baseSha: 'd'.repeat(40),
      headSha: base,
      treeSha: 'c'.repeat(40),
      diffSha256: 'f'.repeat(64),
    },
    acceptanceCriteria: ['Observe supplied behavior'],
    qa: { profile: { id: 'pr', title: 'QA', template_id: 'qa/default' }, inputs: {} },
    executionTemplate: {
      id: 'qa/default',
      sourceId: 'project:fixture',
      flow: 'qa',
      platforms: ['cli'],
      labels: [],
      relativePath: 'qa.md',
      sha256: 'e'.repeat(64),
    },
  };
}

test('proof dispatch rewrites the boundary under the worker launch environment', async (t) => {
  await fixture(t);
  withProof(run.engineState!.evalExperiment!.blind!);
  run.taskFile = '/farm/tasks/qa/current/TASK.md';
  projectJson = {
    command_env: { domains: { eval: { set: { PI_CODING_AGENT_DIR: '/synthetic/domain-pi' } } } },
  };
  run.domain = 'eval';
  vars.machineEnv = { PI_CODING_AGENT_DIR: '/synthetic/pool-pi' };
  t.after(() => {
    projectJson = {};
    delete vars.machineEnv;
  });
  slotCommands.length = 0;
  await prepareBlindTrialGit(run.id);
  await verifyBlindTrialForDispatch(run);
  const boundaries = slotCommands.filter((command) => command.includes('"action":"boundary"'));
  assert.equal(boundaries.length, 2);
  // The dispatch rewrite keeps the Pi home the worker launches with, as preparation did.
  for (const boundary of boundaries)
    assert.ok(
      boundary.startsWith(
        "export PI_CODING_AGENT_DIR='/synthetic/domain-pi' && export PI_CODING_AGENT_DIR='/synthetic/pool-pi'",
      ),
      boundary,
    );
});

test('proof dispatch protects the Pi home captured by dispatch, not a later pool edit', async (t) => {
  await fixture(t);
  withProof(run.engineState!.evalExperiment!.blind!);
  run.taskFile = '/farm/tasks/qa/current/TASK.md';
  const launch = {
    vars: { ...vars, machineEnv: { PI_CODING_AGENT_DIR: '/synthetic/captured-pi' } },
    project: capturedProject,
  };
  // The hot-reloaded pool changes after dispatch captured its configuration.
  vars.machineEnv = { PI_CODING_AGENT_DIR: '/synthetic/reloaded-pi' };
  t.after(() => delete vars.machineEnv);
  await prepareBlindTrialGit(run.id);
  slotCommands.length = 0;
  await verifyBlindTrialForDispatch(run, false, launch);
  const [boundary] = slotCommands.filter((command) => command.includes('"action":"boundary"'));
  assert.ok(boundary?.startsWith("export PI_CODING_AGENT_DIR='/synthetic/captured-pi'"), boundary);
  assert.ok(!boundary.includes('/synthetic/reloaded-pi'), boundary);
  await assert.rejects(
    verifyBlindTrialForDispatch(run, false, { ...launch, project: undefined }),
    /does not match its isolated slot/,
  );
});

test('blind isolation keeps farm tooling and toolchain state, never generated sources', () => {
  for (const entry of [
    '.agents/skills',
    '.claude/skills',
    '.skills-cache',
    '.cursor/rules',
    '.skills.local',
    '.tool-versions',
    'temp/farmslot/deps-setup.stamp',
    'ios/.xcode.env.local',
    '.yalc',
    'yalc.lock',
    '.metamask/cache',
  ])
    assert.ok(DEFAULT_BLIND_KEEP_IGNORED.includes(entry), entry);
  // An earlier run can build these from its own fix; they move and are regenerated.
  for (const entry of [
    'temp/farmslot',
    'app/core/InpageBridgeWeb3.js',
    'scripts/inpage-bridge/dist',
    'development/**/*.js',
    'development/.webpack',
    'shared/lib/manifestFlags.*',
  ])
    assert.ok(!DEFAULT_BLIND_KEEP_IGNORED.includes(entry), entry);
});

async function normalSlotFixture(t: TestContext) {
  const root = await fixture(t);
  const blind = run.engineState!.evalExperiment!.blind!;
  blind.executionPolicy = 'normal-slot';
  delete blind.isolation;
  slotCommands.length = 0;
  return root;
}

test('normal-slot prepare parks prior inputs once and launches without any capsule boundary', async (t) => {
  await normalSlotFixture(t);
  await assert.rejects(verifyBlindTrialForDispatch(run), /prior workspace cleanup is missing/);
  await prepareBlindTrialGit(run.id);
  const blind = run.engineState!.evalExperiment!.blind!;
  assert.equal(blind.workspace?.slotId, run.slotId);
  assert.equal(blind.workspace?.slotEpoch, epoch);
  assert.equal(blind.isolation, undefined);
  assert.equal(blindTrialWorkerBoundary(run), undefined);
  checkout = head;
  await assert.rejects(verifyBlindTrialForDispatch(run), /differs from its base/);
  checkout = base;
  await verifyBlindTrialForDispatch(run);
  assert.ok(run.engineState!.evalExperiment!.blind!.workspace!.baseVerifiedAt);
  checkout = head;
  await verifyBlindTrialForDispatch(run);
  epoch++;
  await prepareBlindTrialGit(run.id);
  await verifyBlindTrialForDispatch(run, true);
  assert.equal(
    slotCommands.filter((command) => command.includes('"action":"park-ignored"')).length,
    1,
  );
  assert.equal(verifications, 0, 'no isolate, boundary or capsule verify command');
  slotCommands.length = 0;
  assert.equal(await restoreFinishedBlindTrialGit(run), null);
  await restoreBlindTrialGit(run, vars, epoch, async () => {});
  assert.deepEqual(slotCommands, []);
});

test('normal-slot first output is frozen without isolation or a benchmark ref-check', async (t) => {
  const root = await normalSlotFixture(t);
  await prepareBlindTrialGit(run.id);
  // Answer access is assessed by benchmark collection. Farm retains the output.
  githubAttempt = 'gh pr diff 291';
  await freezeBlindTrialFirstOutput(run.id);
  const blind = run.engineState!.evalExperiment!.blind!;
  assert.equal(blind.invalidReason, undefined);
  assert.equal(blind.firstOutput?.headSha, head);
  assert.equal(blind.firstOutput?.diff.baseSha, base);
  assert.equal(await readFile(path.join(root, 'first-output.diff'), 'utf8'), diffText);
  assert.equal(captures, 1);
  assert.equal(verifications, 0);
  await freezeBlindTrialFirstOutput(run.id);
  assert.equal(captures, 1);
});

for (const opted of [false, true])
  test(`the first output names a diff path a fix turn cannot rewrite; opted in: ${opted}`, async (t) => {
    const root = await normalSlotFixture(t);
    if (opted) run.engineState!.evalExperiment!.reviewMaxRetries = 1;
    run.taskFile = path.join(root, 'task/TASK.md');
    await prepareBlindTrialGit(run.id);
    const before = structuredClone(run.engineState!.evalExperiment!.blind!);
    failPersist = true;
    await assert.rejects(freezeBlindTrialFirstOutput(run.id), /simulated restart/);
    const copy = path.join(root, 'task', FIRST_OUTPUT_DIFF_COPY);
    await rm(copy, { force: true });
    run.engineState!.evalExperiment!.blind = before;
    failPersist = false;
    await freezeBlindTrialFirstOutput(run.id);
    const { firstOutput } = run.engineState!.evalExperiment!.blind!;
    assert.equal(
      firstOutput?.diff.artifactPath,
      opted ? FIRST_OUTPUT_DIFF_COPY : 'artifacts/diff.txt',
    );
    if (opted) assert.equal(await readFile(copy, 'utf8'), diffText);
    else await assert.rejects(readFile(copy), { code: 'ENOENT' });
  });

test('normal-slot capture recovers its checkpoint and refuses ownership changes', async (t) => {
  const root = await normalSlotFixture(t);
  await prepareBlindTrialGit(run.id);
  const before = structuredClone(run.engineState!.evalExperiment!.blind!);
  failPersist = true;
  await assert.rejects(freezeBlindTrialFirstOutput(run.id), /simulated restart/);
  run.engineState!.evalExperiment!.blind = before;
  failPersist = false;
  epoch++;
  await freezeBlindTrialFirstOutput(run.id);
  assert.equal(captures, 1);
  assert.equal(await readFile(path.join(root, 'first-output.diff'), 'utf8'), diffText);
  delete run.engineState!.evalExperiment!.blind!.firstOutput;
  run.slotId = 'foreign';
  await assert.rejects(freezeBlindTrialFirstOutput(run.id), /prior workspace cleanup/);
});

test('review-time task sync skips worker output once the first output is frozen; dispatch stays whole', async (t) => {
  const root = await fixture(t);
  const problem = 'Fix the order form validation.';
  const blind = run.engineState!.evalExperiment!.blind!;
  blind.problemDigest = createHash('sha256').update(problem).digest('hex');
  blind.forbiddenInputs = ['#12252', '/pull/12252'];
  run.ticketData = {
    source: 'manual',
    title: 'Order form',
    description: problem,
    acceptanceCriteria: [],
    affectedArea: '',
    stepsToReproduce: [],
    screenshots: [],
    labels: [],
  };
  const taskRoot = path.join(root, 'task');
  for (const directory of ['inputs', 'artifacts', 'subtasks'])
    await mkdir(path.join(taskRoot, directory), { recursive: true });
  await writeFile(path.join(taskRoot, 'TASK.md'), 'FAMILY_ID: era2-qa-canary');
  await writeFile(path.join(taskRoot, 'CHECKLIST.md'), '- [ ] Check the order form');
  await writeFile(path.join(taskRoot, 'artifacts', 'pr-verdicts.json'), '{"pr":"#12252"}');
  await writeFile(path.join(taskRoot, 'subtasks', 'qa-cases.md.worker'), '/pull/12252');
  // Run 790218de: review re-synced worker outputs that cite the inspected proof commit.
  await assert.rejects(
    auditBlindTrialTask(run, taskRoot),
    /Reference material is present in worker inputs: (artifacts|subtasks)\//,
  );
  blind.firstOutput = {
    headSha: head,
    capturedAt: 'now',
    diffPath: 'first.diff',
    diffSha256: 'hash',
    patchId: 'candidate',
    diff: {
      kind: 'contribution',
      source: 'artifact',
      available: true,
      files: 1,
      additions: 1,
      deletions: 1,
    },
  };
  await auditBlindTrialTask(run, taskRoot);
  // A slot checkout cannot tell worker output from dispatched input, so its audit stays whole.
  slotCommands.length = 0;
  await auditBlindTrialTask(run, taskRoot, vars);
  const dispatched = spawnSync('bash', ['-c', slotCommands.at(-1)!], { encoding: 'utf8' });
  assert.notEqual(dispatched.status, 0);
  assert.match(dispatched.stderr, /present in worker inputs: (artifacts|subtasks)\//);
  for (const file of ['inputs/secret.md', 'CHECKLIST.md']) {
    await writeFile(path.join(taskRoot, file), 'see #12252');
    await assert.rejects(auditBlindTrialTask(run, taskRoot), new RegExp(`worker inputs: ${file}`));
    await rm(path.join(taskRoot, file));
  }
  await auditBlindTrialTask(run, taskRoot);
  blind.problemDigest = 'tampered';
  await assert.rejects(auditBlindTrialTask(run, taskRoot), /problem statement changed/);
});
