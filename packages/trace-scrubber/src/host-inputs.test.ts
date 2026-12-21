import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';

import {
  gatewayProfileRefs,
  hostEvidenceScrubber,
  type HostScrubStores,
  traceScrubInputs,
} from './host-inputs.js';

async function host(t: TestContext) {
  const root = await mkdtemp(path.join(tmpdir(), 'trace-scrubber-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const stores: HostScrubStores = {
    home: path.join(root, 'home'),
    pool: path.join(root, 'pool'),
    profiles: path.join(root, 'config', 'gateways.json'),
  };
  return { root, stores, userHome: path.join(root, 'user') };
}

async function put(file: string, text: string) {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, text);
}

test("the gateway host's secret files feed the secret-value rule", async (t) => {
  const { stores, userHome } = await host(t);
  await put(
    path.join(stores.home, 'providers.env'),
    'export OPENAI_API_KEY="sk-provider-value-1234"\nBASE=https://x\n',
  );
  await put(path.join(stores.home, 'node.secret'), 'node-token-value-5678\n');
  await put(
    path.join(userHome, '.farmslot-automation', 'macwork-node-automation.secret'),
    'automation-token-9999\n',
  );
  await put(path.join(userHome, '.config', 'litellm', 'api-key'), 'litellm-key-0000\n');
  await put(
    path.join(path.dirname(stores.profiles), 'evidence-r2.secret'),
    'SINKACCESSKEY:sink/secret+value\n',
  );
  const inputs = await traceScrubInputs(stores, userHome, {
    FARMSLOT_EVIDENCE_TOKEN_HTTP_SINK: 'exported-bearer',
  });
  for (const value of [
    'SINKACCESSKEY',
    'sink/secret+value',
    'exported-bearer',
    'sk-provider-value-1234',
    'node-token-value-5678',
    'automation-token-9999',
    'litellm-key-0000',
  ])
    assert.ok(inputs.secretValues.includes(value), value);
});

test('provider values that are not secrets stay; client profile tokens are secrets', async (t) => {
  const { stores, userHome } = await host(t);
  await put(
    path.join(stores.home, 'providers.env'),
    'OPENAI_BASE_URL=https://api.example.test/v1\nDEFAULT_MODEL=claude-opus-5-5\n',
  );
  await put(
    stores.profiles,
    JSON.stringify({
      active: 'local',
      gateways: { local: { url: 'ws://x', authMode: 'token', secret: 'client-profile-token-1' } },
    }),
  );
  const inputs = await traceScrubInputs(stores, userHome, {});
  assert.ok(inputs.secretValues.includes('client-profile-token-1'));
  assert.ok(!inputs.secretValues.includes('claude-opus-5-5'));
  assert.ok(!inputs.secretValues.includes('https://api.example.test/v1'));
});

test('pool files name the machines and the SSH users', async (t) => {
  const { stores, userHome } = await host(t);
  await put(
    path.join(stores.pool, 'macwork.json'),
    JSON.stringify({ machine: 'macwork', sshTarget: 'farmops@macwork.local' }),
  );
  const inputs = await traceScrubInputs(stores, userHome, {});
  assert.deepEqual(inputs.machines, ['macwork']);
  assert.ok(inputs.usernames.includes('farmops'));
});

test('a broken profiles file refuses instead of scrubbing blind, without echoing it', async (t) => {
  const { stores, userHome } = await host(t);
  assert.deepEqual(gatewayProfileRefs(stores.profiles), [], 'no file, no profiles');
  await put(stores.profiles, '{"gateways": {"a": {"secret": "leaked-token-value"}}}');
  for (const read of [
    () => gatewayProfileRefs(stores.profiles),
    () => traceScrubInputs(stores, userHome, {}),
  ])
    await assert.rejects(
      async () => read(),
      (error: Error) => {
        assert.match(error.message, /profile 'a' is malformed/);
        assert.doesNotMatch(error.message, /leaked-token-value/);
        return true;
      },
    );
  await put(stores.profiles, '{not json "leaked-token-value"');
  assert.throws(() => gatewayProfileRefs(stores.profiles), /not valid JSON/);
});

test('the host scrubber refuses this host secrets and gateways and redacts its names', async (t) => {
  const { stores, userHome } = await host(t);
  await put(path.join(stores.home, 'node.secret'), 'node-token-value-5678\n');
  await put(
    stores.profiles,
    JSON.stringify({ gateways: { farm: { url: 'wss://farm.internal.example/ws' } } }),
  );
  await put(
    path.join(stores.pool, 'mini.json'),
    JSON.stringify({ machine: 'mini-node', sshTarget: 'opsuser@mini' }),
  );
  const scrubber = await hostEvidenceScrubber(stores, userHome, {});
  assert.equal(scrubber.scrub('token node-token-value-5678').secret, 'secret-value');
  assert.equal(scrubber.scrub('see https://farm.internal.example/#runs').secret, 'gateway-url');
  const named = scrubber.scrub('opsuser ran it on mini-node from /Users/opsuser/dev');
  assert.equal(named.secret, undefined);
  assert.doesNotMatch(named.text, /opsuser|mini-node/);
});
