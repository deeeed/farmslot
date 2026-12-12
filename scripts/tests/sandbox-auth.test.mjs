import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { sandboxGatewayIdentity } from '../lib/test-gateway-identity.mjs';

const repo = fileURLToPath(new URL('../../', import.meta.url));
const setup = path.join(repo, 'projects/farmslot-farm/setup');

function tempDir(t) {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'sandbox-auth-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

test('the sandbox identity is provisioned once, kept across restarts and finished after a crash', (t) => {
  const home = tempDir(t);
  const read = (name) => readFileSync(path.join(home, name), 'utf8');
  const provision = (port) =>
    sandboxGatewayIdentity(home, `ws://127.0.0.1:${port}`, 'farmslot-demo');
  const profile = () => JSON.parse(read('gateways.json')).gateways.proof;

  provision(8801);
  const { secret, url } = profile();
  assert.equal(url, 'ws://127.0.0.1:8801');
  const store = JSON.parse(read('credentials.json'));
  assert.deepEqual(
    store.principals.map(({ id, subject }) => [id, subject.type, subject.nativeOwnerPrincipalId]),
    [
      ['test-automation', 'service', undefined],
      ['node-farmslot-demo', 'node', 'test-automation'],
    ],
  );
  for (const name of ['credentials.json', 'gateways.json', 'node.secret'])
    assert.equal(statSync(path.join(home, name)).mode & 0o777, 0o600, name);

  // A slot whose port changed keeps its identity and follows the port.
  const nodeSecret = read('node.secret');
  provision(8802);
  assert.deepEqual(profile(), { url: 'ws://127.0.0.1:8802', authMode: 'token', secret });
  assert.equal(read('node.secret'), nodeSecret);

  // Stopped before its last step: the next start provisions a whole identity again.
  rmSync(path.join(home, 'node.secret'));
  provision(8802);
  assert.notEqual(profile().secret, secret);
  assert.equal(JSON.parse(read('credentials.json')).principals.length, 2);
  assert.notEqual(read('node.secret'), nodeSecret);
});

test('the recipe hook signs in only where the last ready stack was authenticated', (t) => {
  const runtime = tempDir(t);
  const selected = () =>
    execFileSync(
      'bash',
      [
        '-c',
        'source "$1"; sandbox_select_auth_profile "$2" 8801; echo "$FARMSLOT_HOME|${FARMSLOT_GATEWAY_PROFILE:-}|${FARMSLOT_GATEWAY:-}"',
        'fixture',
        path.join(setup, 'sandbox-common.sh'),
        runtime,
      ],
      { env: { PATH: process.env.PATH, FARMSLOT_HOME: '/caller' }, encoding: 'utf8' },
    ).trim();
  const record = path.join(runtime, 'isolated-home');

  assert.equal(selected(), '/caller||');
  writeFileSync(record, `${runtime}/home\n`);
  assert.equal(selected(), '/caller||');
  writeFileSync(record, `${runtime}/home-auth\n`);
  assert.equal(selected(), `${runtime}/home-auth|proof|ws://127.0.0.1:8801`);
});

test('a healthy stack of the other sign-in mode is not this mode’s stack', (t) => {
  const root = tempDir(t);
  const runtime = path.join(root, 'runtime');
  const bin = path.join(root, 'bin');
  mkdirSync(runtime);
  mkdirSync(bin);
  mkdirSync(path.join(root, 'projects/farmslot-farm'), { recursive: true });
  writeFileSync(
    path.join(root, 'projects/farmslot-farm/project.json'),
    JSON.stringify({ primary_repo: repo }),
  );
  writeFileSync(path.join(root, '.env.ports'), 'GATEWAY_PORT=8801\nVITE_PORT=5801\n');
  writeFileSync(path.join(bin, 'curl'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  const health = (...flags) =>
    spawnSync(
      'bash',
      [path.join(setup, 'sandbox-dev.sh'), 'health', ...flags, '--gateway-port', '8801'],
      {
        env: {
          HOME: root,
          PATH: [bin, path.dirname(process.execPath), process.env.PATH].join(path.delimiter),
          FARMSLOT_SLOT_REPO: root,
          FARMSLOT_RUNTIME_DIR: runtime,
        },
        encoding: 'utf8',
      },
    ).status;

  writeFileSync(path.join(runtime, 'isolated-home'), `${runtime}/home-auth\n`);
  assert.deepEqual([health('--auth'), health(), health('--solo')], [0, 0, 1]);
  writeFileSync(path.join(runtime, 'isolated-home'), `${runtime}/home\n`);
  assert.deepEqual([health('--auth'), health(), health('--solo')], [1, 0, 0]);
});
