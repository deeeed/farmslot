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

import { resolveFarmPaths } from '@farmslot/protocol/node/farm-paths';

import { sandboxGatewayIdentity } from '../lib/test-gateway-identity.mjs';

const repo = fileURLToPath(new URL('../../', import.meta.url));
const setup = path.join(repo, 'projects/farmslot-farm/setup');

function tempDir(t) {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'sandbox-auth-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

test('a sandbox home keeps its identities and repairs only a missing or stale part', (t) => {
  const home = tempDir(t);
  const file = (name) => path.join(home, name);
  const read = (name) => readFileSync(file(name), 'utf8');
  const provision = (port, machine = 'farmslot-demo') =>
    sandboxGatewayIdentity(home, `ws://127.0.0.1:${port}`, machine);
  const profile = () => JSON.parse(read('gateways.json')).gateways.proof;
  const principals = () =>
    JSON.parse(read('credentials.json')).principals.map(({ id, subject }) => [
      id,
      subject.type,
      subject.nativeOwnerPrincipalId,
    ]);
  const owner = ['test-automation', 'service', undefined];
  const node = ['node-farmslot-demo', 'node', 'test-automation'];

  assert.equal(provision(8801), 'test-automation');
  const { secret, url } = profile();
  assert.equal(url, 'ws://127.0.0.1:8801');
  assert.deepEqual(principals(), [owner, node]);
  for (const name of ['credentials.json', 'gateways.json', 'node.secret'])
    assert.equal(statSync(file(name)).mode & 0o777, 0o600, name);

  // A slot whose port changed keeps its identity and follows the port.
  const nodeSecret = read('node.secret');
  provision(8802);
  assert.deepEqual(profile(), { url: 'ws://127.0.0.1:8802', authMode: 'token', secret });
  assert.equal(read('node.secret'), nodeSecret);

  // An interrupted write left the node secret empty, or it never landed.
  for (const damage of [
    () => writeFileSync(file('node.secret'), ''),
    () => rmSync(file('node.secret')),
  ]) {
    damage();
    provision(8802);
    assert.match(read('node.secret'), /^fs_\S+\n$/u);
    assert.equal(profile().secret, secret);
    assert.deepEqual(principals(), [owner, node]);
  }

  // Another machine name gets its own node credential; the admin and the first node stay.
  const before = read('node.secret');
  provision(8802, 'farmslot-other');
  assert.notEqual(read('node.secret'), before);
  assert.equal(profile().secret, secret);
  assert.deepEqual(principals(), [owner, node, ['node-farmslot-other', 'node', 'test-automation']]);

  // A lost profile gets a new credential for the same admin.
  rmSync(file('gateways.json'));
  provision(8802);
  assert.notEqual(profile().secret, secret);
  assert.equal(principals().length, 3);
});

test('an authenticated sandbox reaches none of the operator stores its caller names', (t) => {
  const root = tempDir(t);
  const operator = path.join(root, 'operator');
  const home = path.join(root, 'home-auth');
  const checkout = path.join(root, 'checkout');
  const source = readFileSync(path.join(repo, 'packages/protocol/src/node/farm-paths.ts'), 'utf8');
  // A shared, rebuildable probe cache; it holds no farm state.
  const names = new Set(
    [...source.matchAll(/(?:override\(\s*'|env\.)([A-Z][A-Z_]+)/gu)].map((match) => match[1]),
  );
  for (const name of ['RECIPE_HARNESS_BROWSER_CACHE', 'XDG_CACHE_HOME', 'GATEWAY_PORT', 'HOME'])
    names.delete(name);
  assert.ok(names.has('FARMSLOT_RUNS_DIR') && names.has('FARMSLOT_BACKLOG_FILE'));
  const isolated = execFileSync(
    'bash',
    [
      '-c',
      'source "$1"; isolate_sandbox_state; env',
      'fixture',
      path.join(repo, 'scripts/lib/stack-credentials.sh'),
    ],
    {
      env: {
        ...Object.fromEntries([...names].map((name) => [name, path.join(operator, name)])),
        PATH: process.env.PATH,
        // dev.sh sets these two for every stack.
        FARMSLOT_HOME: home,
        FARMSLOT_ROOT: checkout,
      },
      encoding: 'utf8',
    },
  );
  const env = Object.fromEntries(
    isolated.split('\n').map((line) => [line.split('=')[0], line.slice(line.indexOf('=') + 1)]),
  );
  for (const role of ['gateway', 'node']) {
    const paths = resolveFarmPaths({ role, env, instanceConfig: null });
    assert.doesNotMatch(JSON.stringify(paths), new RegExp(operator, 'u'), role);
    assert.equal(paths.state.runs, path.join(home, 'runs'));
  }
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
