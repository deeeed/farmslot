import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  clearGatewayListenAddressForTests,
  setGatewayListenAddress,
  setGatewayListeners,
} from '../core/listen-address.js';
import { getRunnerDefinition } from '../runners/registry.js';

import {
  COPILOT_PRESETS,
  copilotCliEnvironment,
  copilotLocalGatewayUrl,
  probeCopilotProvider,
  resolveCopilotRunner,
  resolveOperatorCheckout,
} from './launcher.js';

test('all installed copilot runners select the shared native capability', () => {
  for (const runner of ['claude', 'codex', 'cursor', 'grok', 'pi', 'opencode']) {
    const selected = resolveCopilotRunner({ runner });
    assert.equal(selected.runner, runner);
    assert.ok(getRunnerDefinition(runner).nativeTransport);
  }
});
test('operator checkout resolves from configuration', () => {
  const previous = process.env.FARMSLOT_OPERATOR_CHECKOUT;
  process.env.FARMSLOT_OPERATOR_CHECKOUT = '/gateway/configured/root';
  try {
    assert.equal(resolveOperatorCheckout(), '/gateway/configured/root');
  } finally {
    if (previous === undefined) delete process.env.FARMSLOT_OPERATOR_CHECKOUT;
    else process.env.FARMSLOT_OPERATOR_CHECKOUT = previous;
  }
});
test('copilot selects low effort without mutating ordinary runner defaults', () => {
  const ordinary = getRunnerDefinition('codex');
  assert.equal(resolveCopilotRunner({ runner: 'codex', model: 'gpt-6-astra' }).effort, 'low');
  assert.equal(getRunnerDefinition('codex'), ordinary);
});
test('local-sparks-deepseek preset resolves cleanly via pi runner', () => {
  const resolved = resolveCopilotRunner(COPILOT_PRESETS['local-sparks-deepseek']);
  assert.equal(resolved.runner, 'pi');
  assert.equal(resolved.model, 'localsparks/DeepSeek-V4.1-Flash-1017-s1234');
  assert.equal(resolved.effort, 'medium');
});
test('probeCopilotProvider checks localsparks /models and reports loaded vs missing models', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'copilot-probe-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const modelsPath = path.join(dir, 'models.json');
  await writeFile(
    modelsPath,
    JSON.stringify({
      providers: {
        localsparks: { baseUrl: 'http://192.168.128.67:8890/v1', apiKey: 'test-key' },
      },
    }),
  );

  const ok = await probeCopilotProvider(
    { runner: 'pi', model: 'localsparks/DeepSeek-V4.1-Flash-1017-s1234' },
    {
      piModelsPath: modelsPath,
      fetchImpl: async () =>
        new Response(JSON.stringify({ data: [{ id: 'DeepSeek-V4.1-Flash-1017-s1234' }] }), {
          status: 200,
        }),
    },
  );
  assert.equal(ok.reachable, true);

  const missing = await probeCopilotProvider(
    { runner: 'pi', model: 'localsparks/DeepSeek-V4.1-Flash-1017-s1234' },
    {
      piModelsPath: modelsPath,
      fetchImpl: async () =>
        new Response(JSON.stringify({ data: [{ id: 'Studio-Image-Model' }] }), { status: 200 }),
    },
  );
  assert.equal(missing.reachable, false);
  assert.match(missing.reason ?? '', /not loaded on localsparks/i);

  const hosted = await probeCopilotProvider({ runner: 'codex', model: 'gpt-6-astra' });
  assert.equal(hosted.reachable, true);
});

test('copilotLocalGatewayUrl derives from actual listen snapshot and copilotCliEnvironment scopes routing vars', (t) => {
  t.after(() => clearGatewayListenAddressForTests());

  setGatewayListenAddress('0.0.0.0', 7890);
  assert.equal(copilotLocalGatewayUrl(), 'ws://localhost:7890');

  setGatewayListenAddress('::', 7894);
  assert.equal(copilotLocalGatewayUrl(), 'ws://localhost:7894');

  // Explicit loopback binds are preserved verbatim (not rewritten to localhost).
  setGatewayListenAddress('127.0.0.1', 7891);
  assert.equal(copilotLocalGatewayUrl(), 'ws://127.0.0.1:7891');

  setGatewayListenAddress('::1', 7895);
  assert.equal(copilotLocalGatewayUrl(), 'ws://[::1]:7895');

  setGatewayListenAddress('192.168.1.42', 7892);
  assert.equal(copilotLocalGatewayUrl(), 'ws://192.168.1.42:7892');

  const loopback = { host: '127.0.0.1', port: 7892, tls: false, scope: 'loopback' } as const;
  const remote = { host: '192.168.1.42', port: 7892, tls: false, scope: 'interface' } as const;
  setGatewayListeners(false, [
    { ...loopback, state: 'listening' },
    { ...remote, state: 'waiting' },
  ]);
  assert.equal(copilotLocalGatewayUrl(), 'ws://127.0.0.1:7892');

  setGatewayListenAddress('fd00::10', 7893);
  assert.equal(copilotLocalGatewayUrl(), 'ws://[fd00::10]:7893');

  const env = copilotCliEnvironment('/tmp/test-home', 'ws://192.168.1.42:7892');
  assert.deepEqual(env, {
    FARMSLOT_HOME: '/tmp/test-home',
    FARMSLOT_URL: 'ws://192.168.1.42:7892',
  });
});
