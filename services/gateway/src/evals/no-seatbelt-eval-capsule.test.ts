// Regression guard: no eval capsule worker (dev, fix-bug or proof, tmux or native) may start under
// macOS Seatbelt again. ADR-030 Amendment 11; CLAUDE.md names this file.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';

import type { EvalBlindTrial, Run } from '@farmslot/protocol';

import type { RawProjectJson } from '../core/config.js';
import { privatePool } from '../core/private-pool.test-support.js';

const checkout = fileURLToPath(new URL('../../../../', import.meta.url));
const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'no-seatbelt-')));
test.after(() => rmSync(root, { recursive: true, force: true }));
process.env.FARMSLOT_PROJECTS_DIR = path.join(root, 'projects');

const { decodeNativeWorkerBlindBoundary } =
  await import('../../../../packages/agent-runtime/src/native/blind-launch.js');
const { prepareBlindBoundary } =
  await import('../../../../packages/agent-runtime/src/native/blind-boundary.js');
const { makeRun } = await import('../run-engine/test-fixtures.js');
const { makeVars } = await import('../runners/test-fixtures.js');
const { writeTaskFixture } = await import('../tasks/writer.test-support.js');
const { blindTrialWorkerBoundary, withBlindTrialBoundary } = await import('./blind-git.js');
const { blindNativeLaunch } = await import('./blind-native-worker.js');
const { proofInputFixture } = await import('./first-output.test-support.js');
const { recordBoundaryReceipt } = await import('./isolation-probe.js');
const { usesTrialCdpPort } = await import('./trial-policy.js');

const SEATBELT = /sandbox-exec|sandbox\.sb|FARMSLOT_BLIND_SEATBELT|processSandbox/u;
const SLOT_CDP_PORT = '7662';
const slotBrowserProject: RawProjectJson = {
  resources: { browser: { type: 'browser', label: 'Browser', blindTrialBrowser: false } },
};
const trialBrowserProject: RawProjectJson = {
  resources: { browser: { type: 'browser', label: 'Browser' } },
};

const trial = (capsulePath: string, proof: boolean): EvalBlindTrial => ({
  version: 1,
  baseSha: 'a'.repeat(40),
  problemDigest: 'b'.repeat(64),
  referenceCommits: ['c'.repeat(40)],
  referencePatchId: 'd'.repeat(40),
  forbiddenInputs: [],
  isolation: { slotId: 'no-seatbelt-1', slotEpoch: 1, capsulePath, verifiedAt: 'now' },
  ...(proof ? { proof: proofInputFixture() } : {}),
});
const PROFILES = [
  ['dev', 'dev', false],
  ['fix-bug', 'fix-bug', false],
  ['proof', 'qa', true],
] as const;

const evalRun = (flowType: Run['flowType'], blind: EvalBlindTrial): Run => {
  const run = makeRun({ flowType, slotId: 'no-seatbelt-1', project: 'no-seatbelt-farm' });
  run.engineState = {
    evalExperiment: {
      blind,
      experimentId: 'experiment',
      experimentKey: 'experiment',
      experimentManifestPath: '/experiment.json',
      packagePath: '/package.json',
      candidateStrategyFingerprint: 'fixture',
      trialId: 'trial',
    },
  };
  return run;
};

/** A capsule as blind-git.py leaves it; its private temp must be a real /private/tmp directory. */
function preparedCapsule(t: TestContext): string {
  const capsule = mkdtempSync(path.join(root, 'capsule-'));
  mkdirSync(path.join(capsule, 'boundary/bin'), { recursive: true });
  let temporary = os.tmpdir();
  if (process.platform === 'darwin') {
    temporary = `/private/tmp/fs-blind-guard_${path.basename(capsule).slice(8).toLowerCase()}`;
    mkdirSync(temporary, { mode: 0o700 });
    t.after(() => rmSync(temporary, { recursive: true, force: true }));
  }
  symlinkSync(temporary, path.join(capsule, 'boundary/tmp'));
  // Left by an earlier Farmslot: a profile here must still not be used.
  writeFileSync(path.join(capsule, 'boundary/sandbox.sb'), '(version 1)(deny default)');
  return capsule;
}

test('the capsule sources name no sandbox', () => {
  for (const file of [
    'services/gateway/src/evals/blind-git.ts',
    'services/gateway/src/evals/blind-git.py',
    'services/gateway/src/evals/trial-policy.ts',
    'services/gateway/src/evals/blind-native-worker.ts',
    'packages/agent-runtime/src/native/blind-boundary.ts',
  ])
    assert.doesNotMatch(
      readFileSync(path.join(checkout, file), 'utf8'),
      /sandbox-exec|sandbox\.sb|FARMSLOT_BLIND_SEATBELT/u,
      file,
    );
});

for (const [name, flowType, proof] of PROFILES)
  test(`a ${name} trial worker starts without Seatbelt, in tmux and natively`, async (t) => {
    const capsule = preparedCapsule(t);
    const boundary = blindTrialWorkerBoundary(evalRun(flowType, trial(capsule, proof)));
    assert.ok(boundary);

    const command = withBlindTrialBoundary('/usr/bin/env', boundary);
    assert.doesNotMatch(command, SEATBELT);
    // Run it: the worker's own environment names no sandbox either, whatever the pane carried.
    const worker = spawnSync('/bin/sh', ['-c', command], {
      encoding: 'utf8',
      env: { PATH: '/usr/bin:/bin', HOME: root, FARMSLOT_BLIND_SEATBELT: '1' },
    });
    assert.equal(worker.status, 0, worker.stderr);
    assert.match(worker.stdout, /^FARMSLOT_BLIND_TRIAL=1$/mu);
    assert.doesNotMatch(worker.stdout, SEATBELT);

    for (const [runner, model] of [
      ['claude', 'opus'],
      ['codex', 'gpt-6.1-sol'],
      ['pi', 'litellm/fixture'],
    ] as const) {
      const native = blindNativeLaunch({
        boundary,
        vars: { ...makeVars(), machineEnv: {} },
        runner,
        model,
        environment: { set: {}, unset: [] },
      });
      assert.equal(native.blind?.seatbelt, false, runner);
      assert.doesNotMatch(JSON.stringify(native), SEATBELT, runner);
      // The host's private temp directory is macOS-shaped, so only macOS can prepare one.
      if (process.platform !== 'darwin') continue;
      const prepared = await prepareBlindBoundary(native.blind!);
      assert.deepEqual(Object.keys(prepared), ['environment'], runner);
      const environment = prepared.environment({ PATH: '/bin', FARMSLOT_BLIND_SEATBELT: '1' });
      assert.equal(environment.FARMSLOT_BLIND_TRIAL, '1', runner);
      assert.doesNotMatch(JSON.stringify(environment), SEATBELT, runner);
    }
  });

test('a native host refuses a launch that asks for Seatbelt', () => {
  const blind = {
    capsule: '/work/.farmslot-blind-evals/slot/run-1',
    environmentNames: ['PATH'],
    environment: {},
  };
  assert.equal(decodeNativeWorkerBlindBoundary(blind)?.seatbelt, false);
  assert.equal(decodeNativeWorkerBlindBoundary({ ...blind, seatbelt: false })?.seatbelt, false);
  assert.throws(
    () => decodeNativeWorkerBlindBoundary({ ...blind, seatbelt: true }),
    /Blind eval trials no longer run under macOS Seatbelt/,
  );
});

test('a project that keeps its slot browser keeps the slot CDP port in the worker and TASK.md', async (t) => {
  const pack = path.join(root, 'projects/no-seatbelt-farm');
  mkdirSync(path.join(pack, 'templates/worker'), { recursive: true });
  cpSync(
    path.join(checkout, 'projects/farmslot-farm/templates/prompts'),
    path.join(pack, 'templates/prompts'),
    { recursive: true },
  );
  writeFileSync(
    path.join(pack, 'project.json'),
    JSON.stringify({
      name: 'no-seatbelt-farm',
      task_dir: 'tasks',
      ...slotBrowserProject,
      execution_templates: { sources: [] },
    }),
  );
  for (const [, flowType] of PROFILES)
    writeFileSync(
      path.join(pack, `templates/worker/${flowType}.md`),
      '---\nplatforms: [cli]\n---\n# Task\n\nCDP_PORT: {{CDP_PORT}}\n\n- [ ] 1. Work.\n',
    );
  writeFileSync(
    path.join(privatePool, 'no-seatbelt.json'),
    JSON.stringify({
      machine: 'no-seatbelt',
      project: 'no-seatbelt-farm',
      platform: 'cli',
      host: 'localhost',
      ssh_user: 'dev',
      slots: [
        {
          id: 'no-seatbelt-1',
          enabled: true,
          repo: path.join(root, 'checkout'),
          session: 'no-seatbelt-1',
          resources: { browser: { cdp_port: Number(SLOT_CDP_PORT) } },
        },
      ],
    }),
  );
  mkdirSync(path.join(root, 'checkout'));

  for (const [name, flowType, proof] of PROFILES)
    await t.test(name, async (st) => {
      const blind = trial(preparedCapsule(st), proof);
      const receipt = async (project: RawProjectJson) =>
        recordBoundaryReceipt(
          evalRun(flowType, blind),
          blind,
          { browserCdpPort: 19444 },
          project,
          async () => ({ browser: {} }),
        );
      assert.equal(usesTrialCdpPort(slotBrowserProject, { browser: {} }), false);
      assert.equal(
        (await receipt(trialBrowserProject)).browserCdpPort,
        19444,
        'a trial browser has its own port',
      );
      const recorded = await receipt(slotBrowserProject);
      assert.equal(recorded.browserCdpPort, undefined);

      const run = evalRun(flowType, {
        ...blind,
        isolation: { ...blind.isolation!, ...recorded },
      });
      const worker = spawnSync(
        '/bin/sh',
        ['-c', withBlindTrialBoundary('/usr/bin/env', blindTrialWorkerBoundary(run)!)],
        {
          encoding: 'utf8',
          env: { PATH: '/usr/bin:/bin', HOME: root, CDP_PORT: SLOT_CDP_PORT },
        },
      );
      assert.equal(worker.status, 0, worker.stderr);
      assert.match(worker.stdout, new RegExp(`^CDP_PORT=${SLOT_CDP_PORT}$`, 'mu'));
      assert.doesNotMatch(worker.stdout, /FARMSLOT_BLIND_CDP_PORT/u);

      if (proof) return; // A proof task renders its admitted execution template instead.
      const taskFile = await writeTaskFixture(run, { skipCollisionCheck: true });
      st.after(() => rmSync(path.dirname(taskFile), { recursive: true, force: true }));
      assert.match(
        readFileSync(taskFile, 'utf8'),
        new RegExp(`^CDP_PORT: ${SLOT_CDP_PORT}$`, 'mu'),
      );
    });
});
