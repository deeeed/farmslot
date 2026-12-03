import assert from 'node:assert/strict';
import test from 'node:test';

import {
  assertDispatchProviderAuth,
  checkGatewayProviderAuth,
  evaluateDispatchProviderAuth,
  hasEnvVarSet,
} from './auth-preflight.js';
import { resolveAuth } from './auth-resolve.js';

test('hasEnvVarSet treats missing and whitespace-only values as unset', () => {
  assert.equal(hasEnvVarSet({}, 'CODEX_LB_API_KEY'), false);
  assert.equal(hasEnvVarSet({ CODEX_LB_API_KEY: '' }, 'CODEX_LB_API_KEY'), false);
  assert.equal(hasEnvVarSet({ CODEX_LB_API_KEY: '   \t\n' }, 'CODEX_LB_API_KEY'), false);
  assert.equal(
    hasEnvVarSet({ CODEX_LB_API_KEY: 'sk-synthetic-present' }, 'CODEX_LB_API_KEY'),
    true,
  );
});

test('resolveAuth and auth-preflight share the same env-only LITELLM_API_KEY rule', async (t) => {
  const before = process.env.LITELLM_API_KEY;
  t.after(() => {
    if (before === undefined) delete process.env.LITELLM_API_KEY;
    else process.env.LITELLM_API_KEY = before;
  });

  delete process.env.LITELLM_API_KEY;
  assert.equal(await resolveAuth('litellm'), null);
  const missing = await checkGatewayProviderAuth({
    env: process.env,
    llmConfig: { defaultProvider: 'litellm' },
    hasStoredAuth: async () => false,
  });
  assert.equal(missing.ok, false);

  process.env.LITELLM_API_KEY = 'synthetic-litellm-env-key';
  assert.deepEqual(await resolveAuth('litellm'), {
    apiKey: 'synthetic-litellm-env-key',
    source: 'env:LITELLM_API_KEY',
  });
  const present = await checkGatewayProviderAuth({
    env: process.env,
    llmConfig: { defaultProvider: 'litellm' },
    hasStoredAuth: async () => false,
  });
  assert.equal(present.ok, true);
});

test('checkGatewayProviderAuth reports missing CODEX_LB_API_KEY as an error with actionable hint and ignores disabled reviewers', async () => {
  const result = await checkGatewayProviderAuth({
    env: {},
    llmConfig: { defaultProvider: 'codex-lb' },
    reviewConfigs: [
      { project: 'app-farm', enabled: true, runner: 'codex' },
      { project: 'disabled-farm', enabled: false, runner: 'pi', model: 'litellm/glm-5p3-flash' },
    ],
    hasStoredAuth: async () => false,
  });

  assert.equal(result.ok, false);
  assert.deepEqual(result.checkedProviders, ['codex-lb']);
  assert.equal(result.issues.length, 1);
  assert.equal(result.issues[0].provider, 'codex-lb');
  assert.equal(result.issues[0].severity, 'error');
  assert.deepEqual(result.issues[0].requiredEnvVars, ['CODEX_LB_API_KEY']);
  assert.match(result.issues[0].detail, /CODEX_LB_API_KEY missing/);
  assert.match(result.issues[0].detail, /app-farm review \(codex via codex-lb\)/);
  assert.doesNotMatch(result.issues[0].detail, /disabled-farm/);
  assert.equal(
    result.issues[0].hint,
    'CODEX_LB_API_KEY missing in gateway environment; add to ~/dev/farmslot/.env or $FARMSLOT_HOME/.env and restart gateway',
  );
});

test('checkGatewayProviderAuth passes when configured codex-lb and litellm keys are present without exposing secret values', async () => {
  const secretCodex = 'sk-super-secret-codex-lb-value-123456';
  const secretLitellm = 'sk-super-secret-litellm-value-654321';
  const result = await checkGatewayProviderAuth({
    env: {
      CODEX_LB_API_KEY: secretCodex,
      LITELLM_API_KEY: secretLitellm,
    },
    llmConfig: { defaultProvider: 'codex-lb' },
    reviewConfigs: [
      { project: 'app-farm', enabled: true, runner: 'pi', model: 'litellm/deepseek-v4p1-flash' },
    ],
    hasStoredAuth: async () => false,
  });

  assert.equal(result.ok, true);
  assert.equal(result.issues.length, 0);
  const serialized = JSON.stringify(result);
  assert.doesNotMatch(serialized, new RegExp(secretCodex));
  assert.doesNotMatch(serialized, new RegExp(secretLitellm));
});

test('checkGatewayProviderAuth warns for litellm review models when defaultProvider is not litellm', async () => {
  const result = await checkGatewayProviderAuth({
    env: { ANTHROPIC_API_KEY: 'synthetic-anthropic-key' },
    llmConfig: { defaultProvider: 'anthropic' },
    reviewConfigs: [
      { project: 'app-farm', enabled: true, runner: 'pi', model: 'litellm/glm-5p3-flash' },
    ],
    hasStoredAuth: async () => false,
  });

  assert.equal(result.ok, true);
  assert.equal(result.issues.length, 1);
  assert.equal(result.issues[0].provider, 'litellm');
  assert.equal(result.issues[0].severity, 'warn');
  assert.match(result.issues[0].hint, /LITELLM_API_KEY missing in gateway environment/);
});

test('checkGatewayProviderAuth accepts stored auth for non-env-only providers and warns when absent', async () => {
  const stored = await checkGatewayProviderAuth({
    env: {},
    llmConfig: { defaultProvider: 'openai-codex' },
    hasStoredAuth: async (provider) => provider === 'openai-codex',
  });
  assert.equal(stored.ok, true);
  assert.equal(stored.issues.length, 0);

  const missing = await checkGatewayProviderAuth({
    env: {},
    llmConfig: { defaultProvider: 'anthropic' },
    hasStoredAuth: async () => false,
  });
  assert.equal(missing.ok, true);
  assert.equal(missing.issues.length, 1);
  assert.equal(missing.issues[0].severity, 'warn');
  assert.match(missing.issues[0].hint, /ANTHROPIC_API_KEY missing/);
});

test('evaluateDispatchProviderAuth skips cleanly in test processes by default', () => {
  const result = evaluateDispatchProviderAuth({
    runner: 'codex',
    model: 'gpt-6-astra',
    codexUsesLb: true,
    env: { NODE_TEST_CONTEXT: 'child-v8' },
    argv: ['node', 'dispatch.test.ts'],
    llmConfig: { defaultProvider: 'codex-lb' },
  });

  assert.equal(result.ok, true);
  assert.equal(result.skippedInTest, true);
  assert.equal(result.blockingIssue, null);
  assert.deepEqual(result.warnings, []);
});

test('assertDispatchProviderAuth fails fast in live mode when local codex-lb worker or reviewer lacks CODEX_LB_API_KEY', () => {
  assert.throws(
    () =>
      assertDispatchProviderAuth({
        runner: 'codex',
        model: 'gpt-6-astra',
        isLocalSlot: true,
        codexUsesLb: true,
        env: {},
        argv: ['node', 'gateway.js'],
        llmConfig: { defaultProvider: 'codex-lb' },
        enforceInTests: true,
      }),
    /CODEX_LB_API_KEY missing in gateway environment; add to ~\/dev\/farmslot\/\.env or \$FARMSLOT_HOME\/\.env and restart gateway/,
  );

  // Also catches local codex reviewer even when the implementation worker uses claude.
  assert.throws(
    () =>
      assertDispatchProviderAuth({
        runner: 'claude',
        model: 'sonnet',
        isLocalSlot: true,
        codexUsesLb: true,
        review: { project: 'app-farm', enabled: true, runner: 'codex' },
        env: {},
        argv: ['node', 'gateway.js'],
        llmConfig: { defaultProvider: 'codex-lb' },
        enforceInTests: true,
      }),
    /codex reviewer with codex-lb configured/,
  );
});

test('assertDispatchProviderAuth warns instead of blocking remote codex workers or native-OAuth local codex workers', () => {
  const remoteWarnings: string[] = [];
  const remoteResult = assertDispatchProviderAuth(
    {
      runner: 'codex',
      model: 'gpt-6-astra',
      isLocalSlot: false,
      codexUsesLb: true,
      env: {},
      argv: ['node', 'gateway.js'],
      llmConfig: { defaultProvider: 'codex-lb' },
      enforceInTests: true,
    },
    (warning) => remoteWarnings.push(warning.hint),
  );
  assert.equal(remoteResult.ok, true);
  assert.equal(remoteResult.blockingIssue, null);
  assert.equal(remoteWarnings.length, 1);
  assert.match(remoteWarnings[0], /CODEX_LB_API_KEY missing/);

  const nativeLocalWarnings: string[] = [];
  const nativeLocalResult = assertDispatchProviderAuth(
    {
      runner: 'codex',
      model: 'gpt-6-astra',
      isLocalSlot: true,
      codexUsesLb: false,
      env: {},
      argv: ['node', 'gateway.js'],
      llmConfig: { defaultProvider: 'codex-lb' },
      enforceInTests: true,
    },
    (warning) => nativeLocalWarnings.push(warning.hint),
  );
  assert.equal(nativeLocalResult.ok, true);
  assert.equal(nativeLocalResult.blockingIssue, null);
  assert.equal(nativeLocalWarnings.length, 1);
});

test('assertDispatchProviderAuth fails fast in live mode when litellm is configured as gateway provider and local dispatch targets litellm', () => {
  assert.throws(
    () =>
      assertDispatchProviderAuth({
        runner: 'pi',
        model: 'litellm/deepseek-v4p1-flash',
        isLocalSlot: true,
        env: {},
        argv: ['node', 'gateway.js'],
        llmConfig: { defaultProvider: 'litellm' },
        enforceInTests: true,
      }),
    /LITELLM_API_KEY missing in gateway environment/,
  );
});

test('assertDispatchProviderAuth emits non-blocking warning instead of throwing for unrelated worker or non-gateway litellm', () => {
  const warnings: string[] = [];
  const claudeResult = assertDispatchProviderAuth(
    {
      runner: 'claude',
      model: 'sonnet',
      review: { enabled: false },
      env: {},
      argv: ['node', 'gateway.js'],
      llmConfig: { defaultProvider: 'codex-lb' },
      enforceInTests: true,
    },
    (warning) => warnings.push(warning.hint),
  );
  assert.equal(claudeResult.ok, true);
  assert.equal(claudeResult.blockingIssue, null);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /CODEX_LB_API_KEY missing/);

  const piWarnings: string[] = [];
  const piResult = assertDispatchProviderAuth(
    {
      runner: 'pi',
      model: 'litellm/deepseek-v4p1-flash',
      isLocalSlot: true,
      env: {},
      argv: ['node', 'gateway.js'],
      llmConfig: { defaultProvider: 'anthropic' },
      enforceInTests: true,
    },
    (warning) => piWarnings.push(warning.hint),
  );
  assert.equal(piResult.ok, true);
  assert.equal(piResult.blockingIssue, null);
  assert.equal(piWarnings.length, 1);
  assert.match(piWarnings[0], /LITELLM_API_KEY missing/);
});

test('assertDispatchProviderAuth succeeds in live mode when required keys are set', () => {
  const result = assertDispatchProviderAuth({
    runner: 'codex',
    model: 'gpt-6-astra',
    isLocalSlot: true,
    codexUsesLb: true,
    review: { project: 'app-farm', enabled: true, runner: 'codex' },
    env: { CODEX_LB_API_KEY: 'synthetic-key-never-printed' },
    argv: ['node', 'gateway.js'],
    llmConfig: { defaultProvider: 'codex-lb' },
    enforceInTests: true,
  });

  assert.equal(result.ok, true);
  assert.equal(result.blockingIssue, null);
  assert.deepEqual(result.warnings, []);
});
