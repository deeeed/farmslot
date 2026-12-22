import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { observeNodeNativeAccount } from './native-account.js';

test('a remote observation reads quota only when the gateway asks for it', async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'node-seat-quota-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const executable = path.join(root, 'codex');
  writeFileSync(
    executable,
    `#!${process.execPath}
if (process.argv.includes('--version')) { console.log('1.0.0'); process.exit(0); }
const send = (m) => process.stdout.write(JSON.stringify(m) + '\\n');
require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line);
  if (m.method === 'initialize') send({ id: m.id, result: {} });
  if (m.method === 'account/read') send({ id: m.id, result: { account: { type: 'chatgpt', email: 'a@x.test' } } });
  if (m.method === 'account/rateLimits/read') send({ id: m.id, result: { rateLimits: { primary: { usedPercent: 40, windowDurationMins: 300 } } } });
});
`,
    { mode: 0o700 },
  );
  const observe = (extra: Record<string, unknown>) =>
    observeNodeNativeAccount({ runner: 'codex', executable, ...extra }, async () => ({
      PATH: process.env.PATH,
    }));
  const [plain, quota] = await Promise.all([observe({}), observe({ quota: true })]);
  assert.equal(plain.login, 'authenticated');
  assert.equal(plain.quota, undefined);
  assert.equal(quota.quota?.windows[0]?.remainingPercent, 60);
});

test("an account probe starts the runner without this node's secrets", async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'node-account-secrets-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  // Listed independently of secret-env.cjs, so dropping any key fails here.
  const secrets = [
    'FARMSLOT_NODE_TOKEN',
    'FARMSLOT_GATEWAY_TOKEN',
    'FARMSLOT_GATEWAY_PASSWORD',
    'METAMASK_FARM_SRP',
    'METAMASK_FARM_INFURA_PROJECT_ID',
  ];
  const seen = path.join(root, 'runs.jsonl');
  const executable = path.join(root, 'codex');
  writeFileSync(
    executable,
    `#!${process.execPath}
const probe = process.argv.includes('--version') ? 'version' : 'account';
require('node:fs').appendFileSync(${JSON.stringify(seen)}, JSON.stringify([probe, ${JSON.stringify(secrets)}.filter((key) => key in process.env)]) + '\\n');
if (probe === 'version') console.log('1.0.0');
`,
    { mode: 0o700 },
  );
  await observeNodeNativeAccount({ runner: 'codex', executable }, async () => ({
    PATH: process.env.PATH,
    ...Object.fromEntries(secrets.map((key) => [key, 'synthetic'])),
  }));
  const runs = readFileSync(seen, 'utf8').trim().split('\n');
  assert.deepEqual(
    runs.map((line) => JSON.parse(line)),
    [
      ['version', []],
      ['account', []],
    ],
  );
});
