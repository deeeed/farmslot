import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import type { EvalBlindTrial, EvalProofInput } from '@farmslot/protocol';

import type { RawProjectJson } from '../core/config.js';
import { withMachineEnv } from '../core/project-env.js';
import { makeRun } from '../run-engine/test-fixtures.js';

import { blindTrialWorkerBoundary, withBlindTrialBoundary } from './blind-git.js';
import { recordBoundaryReceipt } from './isolation-probe.js';
import { usesEvalTrialCapsule } from './trial-policy.js';

const capsule: EvalBlindTrial = {
  version: 1,
  baseSha: 'a'.repeat(40),
  problemDigest: 'b'.repeat(64),
  referenceCommits: ['c'.repeat(40)],
  referencePatchId: 'd'.repeat(40),
  forbiddenInputs: [],
  isolation: { slotId: 'slot', slotEpoch: 1, capsulePath: '/caps' },
};
const proof: EvalProofInput = {
  version: 1,
  source: {
    baseSha: 'e'.repeat(40),
    headSha: 'a'.repeat(40),
    treeSha: 'f'.repeat(40),
    diffSha256: '0'.repeat(64),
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
    sha256: '1'.repeat(64),
  },
};

function launch(blind: EvalBlindTrial, flowType: 'qa' | 'fix-bug'): string {
  const boundary = blindTrialWorkerBoundary({
    flowType,
    engineState: {
      evalExperiment: {
        blind,
        experimentId: 'experiment',
        experimentKey: 'experiment',
        experimentManifestPath: '/experiment.json',
        packagePath: '/package.json',
        candidateStrategyFingerprint: 'fixture',
        trialId: 'trial',
      },
    },
  });
  assert.ok(boundary);
  return withBlindTrialBoundary('true', boundary);
}

test('every capsule trial keeps the credential boundary, and a normal-slot trial has none', () => {
  assert.equal(usesEvalTrialCapsule({ ...capsule, executionPolicy: 'normal-slot' }), false);
  assert.equal(usesEvalTrialCapsule(undefined), false);
  for (const [trial, flowType] of [
    [{ ...capsule, proof }, 'qa'],
    [capsule, 'fix-bug'],
  ] as const) {
    assert.equal(usesEvalTrialCapsule(trial), true);
    const command = launch(trial, flowType);
    // Recipes and Pi key their capsule behavior on the trial marker, set for every capsule worker.
    assert.match(command, /^unset [^&]*\bFARMSLOT_BLIND_TRIAL\b/);
    assert.match(command, /export FARMSLOT_BLIND_TRIAL=1/);
    // Recording gh first on PATH, an empty gh config, env -i.
    assert.match(command, /export PATH='\/caps\/boundary\/bin':"\$PATH"/);
    assert.match(command, /export GH_CONFIG_DIR='\/caps\/boundary\/gh-config'/);
    assert.match(command, /\/usr\/bin\/env -i .* \/bin\/sh -c 'true'$/);
  }
});

test('only a review trial turns its worker skills off, whatever the ambient value', (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'blind-no-skills-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(path.join(root, 'boundary'));
  symlinkSync(os.tmpdir(), path.join(root, 'boundary', 'tmp'));
  const trial = { ...capsule, isolation: { ...capsule.isolation!, capsulePath: root } };
  const review = { ...trial, reviewInput: { version: 1 as const, source: proof.source } };
  for (const [blind, flowType, expected] of [
    [{ ...review, isolation: { ...trial.isolation, noSkills: true } }, 'qa', '1'],
    // Isolated before trials recorded the choice: it keeps the launch it was reserved with.
    [review, 'qa', 'unset'],
    [{ ...trial, proof }, 'qa', 'unset'],
    [trial, 'fix-bug', 'unset'],
  ] as const) {
    const command = launch(blind, flowType).replace(
      /'true'$/,
      `'printf %s "\${FARMSLOT_BLIND_NO_SKILLS-unset}"'`,
    );
    const result = spawnSync('/bin/sh', ['-c', command], {
      encoding: 'utf8',
      env: { PATH: '/usr/bin:/bin', FARMSLOT_BLIND_NO_SKILLS: 'ambient' },
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, expected);
  }
});

test('blind workers get background runner traffic off, whatever the ambient value', (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'blind-nonessential-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(path.join(root, 'boundary'));
  symlinkSync(os.tmpdir(), path.join(root, 'boundary', 'tmp'));
  const command = withBlindTrialBoundary('printf %s "$CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC"', {
    capsule: root,
    baseSha: 'a'.repeat(40),
  });
  const result = spawnSync('/bin/sh', ['-c', command], {
    encoding: 'utf8',
    env: { PATH: '/usr/bin:/bin', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '0' },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, '1');
});

/** Records a boundary receipt as preparation does, then runs the worker's real launch shell. */
async function workerEnvironment(
  t: test.TestContext,
  trial: EvalBlindTrial,
  projectJson: RawProjectJson,
  slotResources: Record<string, unknown>,
  binding?: unknown,
): Promise<Record<string, string>> {
  const root = mkdtempSync(path.join(os.tmpdir(), 'trial-worker-env-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(path.join(root, 'boundary'));
  mkdirSync(path.join(root, 'task/inputs'), { recursive: true });
  symlinkSync(os.tmpdir(), path.join(root, 'boundary/tmp'));
  if (binding)
    writeFileSync(path.join(root, 'task/inputs/recipe-binding.json'), JSON.stringify(binding));
  const run = makeRun({ flowType: 'qa', taskFile: path.join(root, 'task/TASK.md') });
  // A re-preparation of a verified capsule: its minute-zero probe was recorded the first time.
  const reprepared = { ...trial, isolation: { ...trial.isolation!, verifiedAt: 'now' } };
  const receipt = await recordBoundaryReceipt(
    run,
    reprepared,
    { browserCdpPort: 19444 },
    projectJson,
    async () => slotResources,
  );
  const blind = { ...trial, isolation: { ...trial.isolation!, capsulePath: root, ...receipt } };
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
  const boundary = blindTrialWorkerBoundary(run);
  assert.ok(boundary);
  const launch = withMachineEnv(withBlindTrialBoundary('env', boundary), {
    machineEnv: { EXAMPLE_PACKAGE_ROOT: '/pool/provider', OTHER_PACKAGE_ROOT: '/pool/other' },
  });
  const result = spawnSync('/bin/sh', ['-c', launch], {
    encoding: 'utf8',
    env: { PATH: '/usr/bin:/bin', CDP_PORT: '7662', RECIPE_CDP_PORT: '7662' },
  });
  assert.equal(result.status, 0, result.stderr);
  return Object.fromEntries(
    result.stdout
      .split('\n')
      .map((line) => [line.split('=', 1)[0], line.slice(line.indexOf('=') + 1)]),
  );
}

const browserProject = (blindTrialBrowser?: false): RawProjectJson => ({
  resources: {
    browser: {
      type: 'browser',
      label: 'Browser',
      ...(blindTrialBrowser === false ? { blindTrialBrowser } : {}),
    },
  },
});

test('a blind review records no trial browser port, so dispatch starts no browser', async (t) => {
  const review = { ...capsule, reviewInput: { version: 1 as const, source: proof.source } };
  const blindPort = async (trial: EvalBlindTrial) =>
    (await workerEnvironment(t, trial, browserProject(), { browser: {} })).FARMSLOT_BLIND_CDP_PORT;
  assert.equal(await blindPort(capsule), '19444');
  assert.equal(await blindPort(review), undefined);
});

test('a capsule trial without a trial browser keeps the slot CDP port', async (t) => {
  for (const trial of [capsule, { ...capsule, proof }]) {
    for (const [project, resources] of [
      [browserProject(false), { browser: {} }],
      [browserProject(), {}],
    ] as const) {
      const env = await workerEnvironment(t, trial, project, resources);
      assert.equal(env.CDP_PORT, '7662');
      assert.equal(env.RECIPE_CDP_PORT, '7662');
      assert.equal(env.FARMSLOT_BLIND_CDP_PORT, undefined);
    }
    const env = await workerEnvironment(t, trial, browserProject(), { browser: {} });
    for (const name of ['CDP_PORT', 'RECIPE_CDP_PORT', 'FARMSLOT_BLIND_CDP_PORT'])
      assert.equal(env[name], '19444', name);
  }
});

test('a capsule worker receives its task-bound provider root, never the pool value', async (t) => {
  const project = (env: string): RawProjectJson => ({
    recipe: { provider: { module: 'example/provider', root: { env } } },
  });
  const binding = { identity: {}, provider: { root: "/node/bound provider's root" } };
  const proofTrial = { ...capsule, proof };
  const bound = await workerEnvironment(
    t,
    proofTrial,
    project('EXAMPLE_PACKAGE_ROOT'),
    {},
    binding,
  );
  assert.equal(bound.EXAMPLE_PACKAGE_ROOT, "/node/bound provider's root");
  assert.equal(bound.OTHER_PACKAGE_ROOT, undefined);
  // Unbound tasks, and names outside the package root convention, admit nothing.
  const unbound = { identity: null };
  for (const env of [
    await workerEnvironment(t, proofTrial, project('EXAMPLE_PACKAGE_ROOT'), {}, unbound),
    await workerEnvironment(t, proofTrial, project('EXAMPLE_PACKAGE_ROOT'), {}),
  ])
    assert.equal(env.EXAMPLE_PACKAGE_ROOT, undefined);
  const named = await workerEnvironment(t, proofTrial, project('GITHUB_TOKEN'), {}, binding);
  assert.equal(named.GITHUB_TOKEN, undefined);
});
