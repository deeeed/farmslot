// A blind review's worker only reads code, so its prepare is the built-in one, Git and JS
// dependencies: the project's runtime phases, its slot's device and its host's browser permit stay
// out of it.
// Real slot.prepare over real checkouts; only the project's hook commands and fixture sync are stubbed.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test, type TestContext } from 'node:test';

import type { EvalBlindTrial, Run, SlotPrepareParams } from '@farmslot/protocol';

// The shared fixture calls mock.module(...) and needs the module-mock test lane.
import '../core/hermetic-git.test-support.js';
import '../core/private-pool.test-support.js';

import { loadProjectVars, poolDirectory } from '../core/config.js';

const root = mkdtempSync(path.join(os.tmpdir(), 'prepare-blind-review-'));
after(() => rmSync(root, { recursive: true, force: true }));
const runtimeTool = path.join(root, 'runtime-tool');
const project = 'blind-review-fixture';
mkdirSync(path.join(root, 'projects', project), { recursive: true });
writeFileSync(
  path.join(root, 'projects', project, 'project.json'),
  JSON.stringify({
    name: project,
    default_branch: 'main',
    hooks: {
      prerequisites: `[ -f '${runtimeTool}' ] || { echo runtime-tool-missing >&2; exit 1; }; echo runtime-tool-found`,
      post_merge_install: 'install-hook',
      preflight: 'preflight-hook',
      health_check: 'exit 1',
    },
    prepare: {
      default: 'runtime',
      profiles: {
        runtime: { phases: ['git', 'fixtures', 'deps', 'preflight', 'health'] },
        install: { phases: ['git', 'deps'] },
        'blind-review': { phases: ['git', 'deps'] },
      },
    },
  }),
);
process.env.FARMSLOT_PROJECTS_DIR = path.join(root, 'projects');
// A machine shell may export the farm's own FARMSLOT_RUNS_DIR.
process.env.FARMSLOT_RUNS_DIR = path.join(root, 'runs');

const { mockFixtureSync, mockPrepareCommand, needsTmuxSandbox, slotPrepare, stackFixture, git } =
  await import('./stack-base-prepare.test-support.js');
const { createRun, deleteRun, persistRunNow, updateRun } = await import('../runs/store.js');
const { claimSlotStatusIf } = await import('../core/state.js');
const { acquireBrowserPreparePermit } = await import('../methods/slot/browser-prepare-gate.js');

const sha = 'a'.repeat(40);
const reviewInput: EvalBlindTrial['reviewInput'] = {
  version: 1,
  source: { baseSha: sha, headSha: sha, treeSha: sha, diffSha256: 'b'.repeat(64) },
};

interface Trial {
  review: boolean;
  slot?: Record<string, unknown>;
  params?: Partial<SlotPrepareParams>;
  /** Shell body of the project's install hook, run for real in the slot. Default: it fails. */
  install?: string;
}

async function trialFixture(t: TestContext, label: string, trial: Trial) {
  const { slotId, slotRepo, mainHead } = await stackFixture(t, `blind-${label}`, 48848);
  const poolPath = path.join(poolDirectory(), `${slotId}.json`);
  const pool = JSON.parse(readFileSync(poolPath, 'utf8'));
  pool.project = project;
  Object.assign(pool.slots[0], trial.slot);
  writeFileSync(poolPath, JSON.stringify(pool));

  // An earlier run's record of its install, ignored as in a real checkout.
  const { runtimeDir } = await loadProjectVars(project);
  const sentinel = path.join(slotRepo, runtimeDir, 'deps.lock-hash');
  mkdirSync(path.dirname(sentinel), { recursive: true });
  writeFileSync(path.join(slotRepo, '.git/info/exclude'), `${runtimeDir}/\nhook-env\n`);
  writeFileSync(sentinel, 'stale\n');

  // Every project hook says that it ran, and fails unless the trial gives it a body.
  const ran: string[] = [];
  mockPrepareCommand(t, async (_vars, _log, command, options) => {
    // Signing and the runtime context are the farm's own commands, not the project's.
    if (options?.phase === 'signing' || options?.phase === 'fixtures')
      return { stdout: '', stderr: '', exitCode: 0 };
    ran.push(options?.phase ?? command);
    if (options?.phase !== 'deps' || !trial.install) return { stdout: '', stderr: '', exitCode: 1 };
    const hook = spawnSync('bash', ['-c', `install-hook() { ${trial.install}\n}\n${command}`], {
      encoding: 'utf8',
      env: { ...process.env, SENTINEL: sentinel },
    });
    return { stdout: hook.stdout, stderr: hook.stderr, exitCode: hook.status ?? 1 };
  });
  mockFixtureSync(t, async () => {
    ran.push('fixtures');
  });

  const blind: EvalBlindTrial = {
    version: 1,
    baseSha: mainHead,
    problemDigest: 'digest',
    referenceCommits: [],
    referencePatchId: 'patch',
    forbiddenInputs: [],
    ...(trial.review ? { reviewInput } : {}),
  };
  const engineState: Run['engineState'] = {
    evalExperiment: {
      experimentId: 'fixture',
      experimentKey: 'fixture',
      experimentManifestPath: '/fixture/experiment.json',
      packagePath: '/fixture/package.json',
      candidateStrategyFingerprint: 'fixture',
      trialId: 'fixture',
      blind,
    },
  };
  const created = createRun({
    project,
    flowType: 'dev',
    ticketOrPr: 'EVAL-fixture',
    slotId,
    mode: 'autonomous',
  });
  updateRun(created.id, { status: 'preparing', engineState });
  t.after(async () => {
    await persistRunNow(updateRun(created.id, { status: 'done' }));
    await deleteRun(created.id);
  });
  await claimSlotStatusIf(slotId, () => true, { current_run_id: created.id });

  const steps: string[] = [];
  const queued = new AbortController();
  let isolated = 0;
  let sentinelAtIsolation: boolean | undefined;
  const prepare = () =>
    slotPrepare(
      { slotId, runId: created.id, branch: 'eval/fixture', forceNewBranch: true, ...trial.params },
      (event, payload) => {
        if (event !== 'slot.prepare.step') return;
        steps.push(JSON.stringify(payload));
        // Queued behind a permit nobody releases: fail now instead of hanging.
        if (steps.at(-1)!.includes('browser-permit')) queued.abort();
      },
      queued.signal,
      {
        requireRunOwnership: true,
        startRef: { requestedRef: mainHead },
        beforeBranchSetup: async () => {
          isolated++;
          sentinelAtIsolation = existsSync(sentinel);
        },
      },
    );
  return {
    slotId,
    slotRepo,
    mainHead,
    ran,
    steps,
    sentinel,
    prepare,
    isolated: () => isolated,
    sentinelAtIsolation: () => sentinelAtIsolation,
  };
}

test(
  'a blind review prepares with git and JS deps only, whatever its project and device need',
  needsTmuxSandbox,
  async (t) => {
    const slot = await trialFixture(t, 'ios', {
      review: true,
      // It also records its own install, as a project's hook may.
      install: `printf '%s %s %s' "$FARMSLOT_PREPARE_PROFILE" "$FARMSLOT_BLIND_NO_SKILLS" "$SKILLS_SKIP_POSTINSTALL" > hook-env
        echo fresh > "$SENTINEL"`,
      slot: {
        platform: 'ios',
        resources: {
          device: { simulator: 'farmslot-absent-simulator' },
          'dev-server': { port: 48848, vite_port: 48849 },
        },
      },
    });
    const result = await slot.prepare();
    assert.equal(result.prepared, true);
    assert.deepEqual(result.profile, { selected: 'blind-review', fallbacks: [] });
    assert.equal(slot.isolated(), 1);
    assert.deepEqual(slot.ran, ['deps'], 'no fixtures, preflight or health');
    assert.equal(readFileSync(path.join(slot.slotRepo, 'hook-env'), 'utf8'), 'blind-review 1 1');
    assert.equal(slot.sentinelAtIsolation(), false, 'isolation has no stale record to restore');
    assert.equal(existsSync(slot.sentinel), false, 'the install does not count as deps_current');
    const log = slot.steps.join('\n');
    assert.match(log, /Prepare profile 'blind-review' — phases: git, deps"/);
    assert.match(log, /Index lock/, 'the slot is still checked for a Git command in progress');
    assert.doesNotMatch(log, /farmslot-absent-simulator|runtime-tool/);
    assert.equal(existsSync(path.join(slot.slotRepo, '.env.ports')), false);
    assert.equal(await git(slot.slotRepo, 'branch', '--show-current'), 'eval/fixture');
    assert.equal(await git(slot.slotRepo, 'rev-parse', 'HEAD'), slot.mainHead);
  },
);

test(
  'a blind review fails when its install fails or changes a tracked file',
  needsTmuxSandbox,
  async (t) => {
    const failing = await trialFixture(t, 'deps-fail', {
      review: true,
      install: 'echo fresh > "$SENTINEL"; return 7',
    });
    await assert.rejects(failing.prepare(), /install-hook failed \(exit 7\)/);
    assert.equal(existsSync(failing.sentinel), false);

    const dirty = await trialFixture(t, 'deps-dirty', {
      review: true,
      install: 'echo fresh > "$SENTINEL"; echo changed > README.md',
    });
    await assert.rejects(dirty.prepare(), /README\.md/);
    assert.equal(existsSync(dirty.sentinel), false);
  },
);

test(
  "a project's own blind-review profile does not count as deps_current either",
  needsTmuxSandbox,
  async (t) => {
    writeFileSync(runtimeTool, '');
    t.after(() => rmSync(runtimeTool));
    const slot = await trialFixture(t, 'own-profile', {
      review: false,
      params: { prepareProfile: 'blind-review' },
      install: 'echo fresh > "$SENTINEL"',
    });
    assert.equal((await slot.prepare()).prepared, true);
    assert.equal(existsSync(slot.sentinel), false);
  },
);

test(
  "a blind review neither waits for nor takes its host's browser permit",
  needsTmuxSandbox,
  async (t) => {
    const slot = await trialFixture(t, 'browser', {
      review: true,
      install: 'true',
      slot: { platform: 'chrome-extension' },
    });
    const release = await acquireBrowserPreparePermit({
      vars: {
        slotId: 'another-slot',
        machine: os.hostname(),
        platform: 'chrome-extension',
        machineEnv: {},
      },
      params: {},
      signal: new AbortController().signal,
      onStep: () => {},
    });
    t.after(release);
    assert.equal((await slot.prepare()).prepared, true);
    assert.doesNotMatch(slot.steps.join('\n'), /browser-permit/);
  },
);

test(
  'a blind review that names a profile, and any other blind trial, keep the project profile',
  needsTmuxSandbox,
  async (t) => {
    const explicit = await trialFixture(t, 'explicit', {
      review: true,
      params: { prepareProfile: 'install' },
    });
    // The project's own prerequisites apply again; these runs have them.
    writeFileSync(runtimeTool, '');
    t.after(() => rmSync(runtimeTool));
    await assert.rejects(explicit.prepare(), /install-hook failed \(exit 1\)/);
    assert.match(explicit.steps.join('\n'), /Prepare profile 'install' — phases: git, deps"/);
    assert.match(explicit.steps.join('\n'), /runtime-tool-found/);
    assert.deepEqual(explicit.ran, ['deps']);

    const dev = await trialFixture(t, 'dev', { review: false });
    await assert.rejects(dev.prepare(), /install-hook failed \(exit 1\)/);
    assert.match(
      dev.steps.join('\n'),
      /Prepare profile 'runtime' — phases: git, fixtures, deps, preflight, health"/,
    );
    assert.deepEqual(dev.ran, ['fixtures', 'deps']);
  },
);
