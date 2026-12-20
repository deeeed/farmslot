import assert from 'node:assert/strict';
import path from 'node:path';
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
  for (const name of ['CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'TMUX_PANE', 'FARMSLOT_TASK_DIR'])
    assert.ok(environment.unset.includes(name), name);
  assert.ok(!blind.environmentNames.includes('GH_TOKEN'));
  assert.ok(blind.environmentNames.includes('CLAUDE_CODE_OAUTH_TOKEN'));
  assert.equal(blind.environment.CDP_PORT, '45001', 'the trial port wins over the slot port');
  assert.equal(blind.environment.PROVIDER_ROOT, '/pins/provider');
  assert.equal(blind.environment.FARMSLOT_BLIND_SEATBELT, '1');
  assert.deepEqual(blind.authEnvironment, ['CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_API_KEY']);
  for (const name of Object.keys(blind.environment))
    assert.ok(blind.environmentNames.includes(name), name);
});

test('a configured Claude home is kept, and only Claude may use the login stored there', () => {
  const { environment, blind } = launch('claude', 'opus', { CLAUDE_CONFIG_DIR: '/trial/claude' });
  assert.equal(environment.set.CLAUDE_CONFIG_DIR, '/trial/claude');
  assert.ok(!environment.unset.includes('CLAUDE_CONFIG_DIR'));
  assert.deepEqual(blind.authEnvironment, ['CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_API_KEY']);
  assert.equal(blind.storedLoginHome, '/trial/claude');
  const relative = launch('claude', 'opus', { CLAUDE_CONFIG_DIR: '../trial-login' });
  assert.equal(
    relative.blind.storedLoginHome,
    path.posix.resolve(makeVars().remoteRepo, '../trial-login'),
  );
  const shared = launch('antigravity', 'gemini-4-neon-low', { CLAUDE_CONFIG_DIR: '/trial/claude' });
  assert.deepEqual(shared.blind.authEnvironment, ['GEMINI_API_KEY']);
  assert.equal(shared.blind.storedLoginHome, undefined);
});

test('a proof worker keeps the operator login and gets no sandbox', () => {
  const { environment, blind } = launch('claude', 'opus', {}, { ...boundary, seatbelt: false });
  assert.equal(blind.seatbelt, false);
  assert.equal(blind.environment.FARMSLOT_BLIND_SEATBELT, undefined);
  assert.equal(blind.authEnvironment, undefined);
  assert.ok(!environment.unset.includes('CLAUDE_CONFIG_DIR'));
  assert.ok(environment.unset.includes('PI_CODING_AGENT_DIR'));
});

test('each native runner brings a login its sandbox allows', () => {
  assert.deepEqual(launch('antigravity', 'gemini-4-neon-low').blind.authEnvironment, [
    'GEMINI_API_KEY',
  ]);
  assert.ok(
    launch('claude-acp', 'opus').blind.environmentNames.includes('CLAUDE_CODE_OAUTH_TOKEN'),
  );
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
