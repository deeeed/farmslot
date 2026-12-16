'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { execFileSync } = require('node:child_process');
const test = require('node:test');
const { STRIPPED_SECRET_KEYS } = require('../scripts/secret-env.cjs');
const { nativeWorkerProcessEnvironment } = require('../scripts/native-worker-env.cjs');

// Listed independently of secret-env.cjs, so dropping any key fails the launch boundaries below.
const REQUIRED_SECRET_KEYS = [
  'CLAUDECODE',
  'FARMSLOT_NODE_TOKEN',
  'FARMSLOT_GATEWAY_TOKEN',
  'FARMSLOT_GATEWAY_PASSWORD',
  'METAMASK_FARM_SRP',
  'METAMASK_FARM_INFURA_PROJECT_ID',
];
const SECRETS = Object.fromEntries(REQUIRED_SECRET_KEYS.map((key) => [key, `secret-${key}`]));

test('the shared list is exactly the required control-plane and installer secrets', () => {
  assert.deepEqual([...STRIPPED_SECRET_KEYS].sort(), [...REQUIRED_SECRET_KEYS].sort());
});

test('native worker environments drop every required secret, even one set by the launch', () => {
  const env = nativeWorkerProcessEnvironment(
    { set: { METAMASK_FARM_SRP: 'set-by-launch', KEEP_SET: 'set' }, unset: [] },
    { ...SECRETS, PATH: process.env.PATH, KEEP_BASE: 'base' },
  );
  for (const key of REQUIRED_SECRET_KEYS) assert.equal(Object.hasOwn(env, key), false, key);
  assert.equal(env.KEEP_BASE, 'base');
  assert.equal(env.KEEP_SET, 'set');
});

test('review session reservation runs the runner without any required secret', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'secret-env-session-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dump = path.join(root, 'runner-env.json');
  // Only key presence and the fixture's own values reach disk, never the inherited environment.
  const runner = `const e=process.env;require('node:fs').writeFileSync(${JSON.stringify(dump)},JSON.stringify({present:${JSON.stringify(REQUIRED_SECRET_KEYS)}.filter((k)=>Object.hasOwn(e,k)),KEEP_BASE:e.KEEP_BASE,KEEP_SET:e.KEEP_SET}));console.log(require('node:crypto').randomUUID());`;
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
  assert.deepEqual(JSON.parse(fs.readFileSync(dump, 'utf8')), {
    present: [],
    KEEP_BASE: 'base',
    KEEP_SET: 'set',
  });
});
