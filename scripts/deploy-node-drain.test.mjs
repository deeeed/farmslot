// deploy-node's pre-restart drain (deploy-node-drain.sh), run the way deploy-node sources it: under
// `set -euo pipefail` with a stand-in farmslot CLI that records each call and its gateway URL.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const lib = fileURLToPath(new URL('./deploy-node-drain.sh', import.meta.url));
const DEPLOYED = 'ws://localhost:7801';

function harness(t, { drainFails = false } = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), 'deploy-drain-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const log = path.join(dir, 'calls.jsonl');
  const cli = path.join(dir, 'farmslot.mjs');
  writeFileSync(
    cli,
    `import fs from 'node:fs';
const argv = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(argv) + '\\n');
if (${drainFails} && !argv.includes('--cancel')) { console.error('gateway unreachable'); process.exit(1); }
`,
  );
  const run = (body) =>
    spawnSync(
      'bash',
      [
        '-c',
        `set -euo pipefail
DRAIN_CLI_ENTRY=${JSON.stringify(cli)} DRAIN_GATEWAY_URL=${DEPLOYED} NODE_MACHINE_NAME=mini
# deploy-node's local run(), on a Linux target whose service manager only logs.
REMOTE_OS=Linux REMOTE_HOME=${JSON.stringify(dir)}
run() { eval "$1"; }
systemctl() { echo "$*" >> ${JSON.stringify(path.join(dir, 'systemctl.log'))}; }
source ${JSON.stringify(lib)}
${body}`,
      ],
      // The operator's shell may point the CLI at another gateway; the drain never follows it.
      {
        encoding: 'utf8',
        env: { ...process.env, FARMSLOT_URL: 'ws://localhost:7777' },
        // A regression that hangs the shell fails the test instead of the suite.
        timeout: 15_000,
      },
    );
  // Every call names the same hold id the deploy generated; it reads back as HOLD.
  const calls = () => {
    const argvs = existsSync(log)
      ? readFileSync(log, 'utf8')
          .split('\n')
          .filter(Boolean)
          .map((line) => JSON.parse(line))
      : [];
    const ids = new Set(argvs.map((argv) => argv[argv.indexOf('--hold-id') + 1]));
    assert.ok(ids.size <= 1, `one hold id per deploy, got ${[...ids]}`);
    for (const id of ids) assert.match(id, /^[0-9a-f-]{36}$/);
    return argvs.map((argv) => argv.map((arg) => (ids.has(arg) ? 'HOLD' : arg)));
  };
  return { dir, run, calls };
}

const begin = [
  '--url',
  DEPLOYED,
  'node',
  'drain',
  'mini',
  '--drain-timeout',
  '45',
  '--reason',
  'deploy-node.sh',
  '--hold-id',
  'HOLD',
];
// The cleanup cancels only the hold this deploy opened, never one another operator holds.
const cancel = ['--url', DEPLOYED, 'node', 'drain', 'mini', '--cancel', '--hold-id', 'HOLD'];

test('a deploy that fails after the drain cancels it on the deployed gateway', (t) => {
  const { run, calls } = harness(t);
  const result = run('drain_node_before_restart 45\nfalse');
  assert.equal(result.status, 1, 'the failure status survives the trap');
  assert.match(result.stderr, /cancelling the drain on mini/);
  assert.deepEqual(calls(), [begin, cancel]);
});

test('a local run command that fails after the drain still cancels it', (t) => {
  // The errexit comes from inside run's eval, as with a failed local service reload or verify.
  const { run, calls } = harness(t);
  const result = run('drain_node_before_restart 45\nrun false');
  assert.equal(result.status, 1, result.stderr);
  assert.doesNotMatch(result.stderr, /can only be used in a function/);
  assert.deepEqual(calls(), [begin, cancel]);
});

test('a verified restart keeps the drain for the new node to clear', (t) => {
  const { run, calls } = harness(t);
  const result = run('drain_node_before_restart 45\nDRAIN_HELD=false');
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(calls(), [begin]);
});

test('an interrupted deploy cancels the drain', (t) => {
  const { run, calls } = harness(t);
  const result = run('drain_node_before_restart 45\nkill -INT $$');
  assert.equal(result.status, 130);
  assert.deepEqual(calls(), [begin, cancel]);
});

test('a failed drain stops the deploy before the restart and leaves the cancel to the CLI', (t) => {
  const { dir, run, calls } = harness(t, { drainFails: true });
  const restarted = path.join(dir, 'restarted');
  const result = run(`drain_node_before_restart 45\ntouch ${JSON.stringify(restarted)}`);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /gateway unreachable/);
  assert.equal(existsSync(restarted), false, 'the service is never restarted');
  assert.deepEqual(calls(), [begin]);
});

test('a failed drain leaves the legacy farmslot-agent service and dir untouched', (t) => {
  const { dir, run, calls } = harness(t, { drainFails: true });
  mkdirSync(path.join(dir, 'farmslot-agent'));
  const result = run('prepare_service_replacement true 45');
  assert.equal(result.status, 1);
  assert.ok(existsSync(path.join(dir, 'farmslot-agent')), 'the old install stays');
  assert.equal(
    existsSync(path.join(dir, 'systemctl.log')),
    false,
    'the old service is never stopped',
  );
  assert.deepEqual(calls(), [begin]);
});

test('the legacy farmslot-agent service is removed only after the drain holds', (t) => {
  const { dir, run, calls } = harness(t);
  mkdirSync(path.join(dir, 'farmslot-agent'));
  const result = run('prepare_service_replacement true 45\nDRAIN_HELD=false');
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(calls(), [begin]);
  assert.equal(existsSync(path.join(dir, 'farmslot-agent')), false);
  assert.match(readFileSync(path.join(dir, 'systemctl.log'), 'utf8'), /stop farmslot-agent/);
});

// deploy-node's own launchd and systemd service-file writes, as a local deploy evals them. Their
// temp file sets an EXIT trap; it must never replace the deploy's undrain trap.
const serviceWrites = [
  ...readFileSync(fileURLToPath(new URL('./deploy-node.sh', import.meta.url)), 'utf8').matchAll(
    /^\s*(run "\(?umask 077;.*") << (PLIST|UNIT)$/gm,
  ),
].map(([, command, kind]) => ({ command, kind }));

test('deploy-node has one service write per platform', () => {
  assert.deepEqual(
    serviceWrites.map((write) => write.kind),
    ['PLIST', 'UNIT'],
  );
});

for (const { command, kind } of serviceWrites)
  test(`a deploy that fails after its ${kind === 'PLIST' ? 'launchd' : 'systemd'} service write still cancels the drain`, (t) => {
    const { dir, run, calls } = harness(t);
    // Written under the test dir: a reassigned HOME does not reliably steer the shell's `~`.
    const local = command.replaceAll('~/', `${dir}/`);
    assert.doesNotMatch(local, /~/);
    const result = run(`drain_node_before_restart 45
PLIST_REL=Library/LaunchAgents/fixture.plist UNIT_DIR=.config/systemd/user UNIT_NAME=fixture-node
${local} <<< 'service definition'
false`);
    assert.equal(result.status, 1, result.stderr);
    assert.deepEqual(calls(), [begin, cancel], 'the undrain trap survived the service write');
    const written =
      kind === 'PLIST'
        ? 'Library/LaunchAgents/fixture.plist'
        : '.config/systemd/user/fixture-node.service';
    assert.equal(readFileSync(path.join(dir, written), 'utf8'), 'service definition\n');
  });
