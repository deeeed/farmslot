import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';

import {
  hostEvidenceScrubber,
  type HostScrubStores,
  readGatewayProfiles,
  traceScrubInputs,
} from './host-inputs.js';

async function host(t: TestContext) {
  const root = await mkdtemp(path.join(tmpdir(), 'trace-scrubber-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const stores: HostScrubStores = {
    home: path.join(root, 'home'),
    config: path.join(root, 'home', 'gateway', 'config'),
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
  // Local setup writes the node token to the gateway config folder.
  await put(path.join(stores.config, 'node.secret'), 'setup-node-token-4321\n');
  await put(
    path.join(userHome, '.farmslot-automation', 'macwork-node-automation.secret'),
    'automation-token-9999\n',
  );
  await put(path.join(userHome, '.config', 'litellm', 'api-key'), 'litellm-key-0000\n');
  await put(
    path.join(path.dirname(stores.profiles), 'gateway-keys.json'),
    JSON.stringify({ version: 1, keys: { session: { x: 'public-half', d: 'device-key-7777' } } }),
  );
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
    'setup-node-token-4321',
    'automation-token-9999',
    'litellm-key-0000',
    'device-key-7777',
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
  assert.deepEqual(readGatewayProfiles(stores.profiles), { gateways: {} }, 'no file, no profiles');
  for (const [body, detail] of [
    ['{"gateways": {"a": {"secret": "leaked-token-value"}}}', /profile 'a' is malformed/],
    [
      '{"gateways": {"a": {"url": "ws://x", "authMode": "sso", "secret": "leaked-token-value"}}}',
      /profile 'a' is malformed/,
    ],
    ['{not json "leaked-token-value"', /not valid JSON/],
  ] as const) {
    await put(stores.profiles, body);
    await assert.rejects(traceScrubInputs(stores, userHome, {}), (error: Error) => {
      assert.match(error.message, detail);
      assert.doesNotMatch(error.message, /leaked-token-value/);
      return true;
    });
  }
});

const REFRESH = `fsr_${'a'.repeat(32)}_${'r'.repeat(43)}`;

test('a persisted person-session refresh token is a secret value', async (t) => {
  const { stores, userHome } = await host(t);
  await put(
    stores.profiles,
    JSON.stringify({
      gateways: {
        farm: {
          url: 'ws://x',
          authMode: 'token',
          personSession: {
            refreshToken: REFRESH,
            session: {
              id: 'a'.repeat(32),
              principalId: 'person',
              principalGeneration: 0,
              deviceName: 'Fixture',
              deviceKind: 'cli',
              createdAt: '2026-10-16T00:00:00.000Z',
              lastRefreshedAt: '2026-10-16T00:00:00.000Z',
              refreshExpiresAt: '2026-11-15T00:00:00.000Z',
              revokedAt: null,
            },
          },
        },
      },
    }),
  );
  const inputs = await traceScrubInputs(stores, userHome, {});
  assert.ok(inputs.secretValues.includes(REFRESH));
  // The bare token refuses a bundle; no token pattern would have caught its shape.
  const scrubber = await hostEvidenceScrubber(stores, userHome, {});
  assert.equal(scrubber.scrub(`session ${REFRESH}`).secret, 'secret-value');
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
