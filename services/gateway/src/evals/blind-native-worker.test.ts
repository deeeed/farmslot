import assert from 'node:assert/strict';
import { test } from 'node:test';

import { nativeRunnerDefinitions } from '@farmslot/agent-runtime/native/registry';

import { getRunnerDefinition } from '../runners/registry.js';
import { makeVars } from '../runners/test-fixtures.js';

import type { BlindTrialWorkerBoundary } from './blind-git.js';
import { blindNativeLaunch, nativeCodexRuntimeDir } from './blind-native-worker.js';

const boundary: BlindTrialWorkerBoundary = {
  capsule: '/work/.farmslot-blind-evals/slot/run-1',
  baseSha: 'a'.repeat(40),
  browserCdpPort: 45_001,
  providerRoot: { name: 'PROVIDER_ROOT', root: '/pins/provider' },
  task: 'fix/one',
};
const launch = (
  runner: string,
  model: string,
  set: Record<string, string> = {},
  trial: BlindTrialWorkerBoundary = boundary,
) => {
  const { environment, blind } = blindNativeLaunch({
    boundary: trial,
    vars: { ...makeVars(), machineEnv: {} },
    runner,
    model,
    environment: { set, unset: ['FARMSLOT_RECIPE_SOURCE_TRUST'] },
  });
  assert.ok(blind);
  return { environment, blind };
};

test('a native blind launch drops unlisted values and clears what the host process carries', () => {
  const { environment, blind } = launch('claude', 'opus', {
    GH_TOKEN: 'secret',
    GW_URL: 'ws://gateway',
    CDP_PORT: '9323',
    ANTHROPIC_API_KEY: 'model-key',
  });
  assert.deepEqual(environment.set, { CDP_PORT: '9323', ANTHROPIC_API_KEY: 'model-key' });
  for (const name of ['PI_CODING_AGENT_DIR', 'TMUX_PANE', 'FARMSLOT_TASK_DIR'])
    assert.ok(environment.unset.includes(name), name);
  assert.ok(!blind.environmentNames.includes('GH_TOKEN'));
  // The node adds this. In the launch it would change the digest a retained session resumes with.
  for (const name of ['FARMSLOT_BLIND_PI_GUARD', 'FARMSLOT_BLIND_CLAUDE_GUARD']) {
    assert.ok(!blind.environmentNames.includes(name));
    assert.ok(!Object.hasOwn(blind.environment, name));
  }
  assert.ok(blind.environmentNames.includes('CLAUDE_CODE_OAUTH_TOKEN'));
  assert.equal(blind.environment.CDP_PORT, '45001', 'the trial port wins over the slot port');
  assert.equal(blind.environment.PROVIDER_ROOT, '/pins/provider');
  // The native host applies this environment last, over its own per-trial broker socket.
  assert.equal(blind.environment.CAPTURE_HELPER_SOCKET, '');
  assert.deepEqual(JSON.parse(blind.environment.CAPTURE_HELPER_OUTPUT_ROOTS!), [
    `${boundary.capsule}/boundary/tmp`,
    `${boundary.capsule}/boundary/tasks/fix/one`,
  ]);
  for (const name of Object.keys(blind.environment))
    assert.ok(blind.environmentNames.includes(name), name);
});

test('only a review trial turns skills off, and a launch value cannot', () => {
  const ambient = { FARMSLOT_BLIND_NO_SKILLS: '1' };
  const other = launch('claude', 'opus', ambient);
  assert.ok(!other.blind.environmentNames.includes('FARMSLOT_BLIND_NO_SKILLS'));
  assert.ok(!Object.hasOwn(other.blind.environment, 'FARMSLOT_BLIND_NO_SKILLS'));
  assert.ok(!Object.hasOwn(other.environment.set, 'FARMSLOT_BLIND_NO_SKILLS'));
  const { blind } = launch('claude', 'opus', {}, { ...boundary, noSkills: true });
  assert.equal(blind.environment.FARMSLOT_BLIND_NO_SKILLS, '1');
  assert.ok(blind.environmentNames.includes('FARMSLOT_BLIND_NO_SKILLS'));
});

test('a blind worker keeps the operator runner login, and only its Pi home is the trial own', () => {
  const { environment } = launch('claude', 'opus', { CLAUDE_CONFIG_DIR: '/pool/claude' });
  assert.equal(environment.set.CLAUDE_CONFIG_DIR, '/pool/claude');
  for (const name of ['CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'GROK_HOME'])
    assert.ok(!launch('claude', 'opus').environment.unset.includes(name), name);
});

test('each native runner is admitted its own model login', () => {
  assert.ok(launch('claude', 'opus').blind.environmentNames.includes('CLAUDE_CODE_OAUTH_TOKEN'));
  assert.ok(launch('pi', 'litellm/model').blind.environmentNames.includes('LITELLM_API_KEY'));
});

test('a blind Codex home stays out of the native host state directory', () => {
  const input = { stateDirectory: '/state/worker', runtimeDir: '.agent', sessionId: 's' };
  assert.equal(nativeCodexRuntimeDir({ ...input, blind: false }), '/state/worker');
  assert.equal(nativeCodexRuntimeDir({ ...input, blind: true }), '.agent/native-workers/s');
});

test('the gateway and the native host name the same own-sandbox tiers', () => {
  for (const [runner, native] of Object.entries(nativeRunnerDefinitions))
    assert.deepEqual(
      [...(native.ownSandboxTiers ?? [])],
      getRunnerDefinition(runner).ownSandboxTiers ?? [],
      runner,
    );
});
