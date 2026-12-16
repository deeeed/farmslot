'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { execFileSync } = require('node:child_process');
const test = require('node:test');
const { STRIPPED_SECRET_KEYS } = require('../scripts/secret-env.cjs');
const { nativeWorkerProcessEnvironment } = require('../scripts/native-worker-env.cjs');

const SECRETS = Object.fromEntries(STRIPPED_SECRET_KEYS.map((key) => [key, `secret-${key}`]));

test('the shared list covers control-plane and installer secrets', () => {
  for (const key of ['METAMASK_FARM_SRP', 'METAMASK_FARM_INFURA_PROJECT_ID', 'FARMSLOT_NODE_TOKEN'])
    assert(STRIPPED_SECRET_KEYS.includes(key), key);
});

test('native worker environments drop every stripped secret, even one set by the launch', () => {
  const env = nativeWorkerProcessEnvironment(
    { set: { METAMASK_FARM_SRP: 'set-by-launch', KEEP_SET: 'set' }, unset: [] },
    { ...SECRETS, PATH: process.env.PATH, KEEP_BASE: 'base' },
  );
  for (const key of STRIPPED_SECRET_KEYS) assert.equal(env[key], undefined, key);
  assert.equal(env.KEEP_BASE, 'base');
  assert.equal(env.KEEP_SET, 'set');
});

test('review session reservation runs the runner without any stripped secret', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'secret-env-session-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dump = path.join(root, 'runner-env.json');
  const runner = `require('node:fs').writeFileSync(${JSON.stringify(dump)},JSON.stringify(process.env));console.log(require('node:crypto').randomUUID());`;
  execFileSync(
    process.execPath,
    [
      path.join(__dirname, '..', 'scripts', 'review-session.cjs'),
      JSON.stringify({
        runId: 'run',
        workspaceId: 'workspace',
        runner: 'cursor',
        cwd: root,
        task: root,
        argv: [process.execPath, '-e', runner],
        environment: {
          set: { METAMASK_FARM_INFURA_PROJECT_ID: 'set', KEEP_SET: 'set' },
          unset: [],
        },
      }),
    ],
    { env: { ...process.env, ...SECRETS, KEEP_BASE: 'base' }, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  const env = JSON.parse(fs.readFileSync(dump, 'utf8'));
  for (const key of STRIPPED_SECRET_KEYS) assert.equal(env[key], undefined, key);
  assert.equal(env.KEEP_BASE, 'base');
  assert.equal(env.KEEP_SET, 'set');
});
