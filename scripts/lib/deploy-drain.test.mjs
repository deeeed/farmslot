// deploy-node's pre-restart drain (deploy-drain.sh), run the way deploy-node sources it: under
// `set -euo pipefail` with a stand-in farmslot CLI that records each call and its gateway URL.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const lib = fileURLToPath(new URL('./deploy-drain.sh', import.meta.url));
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
source ${JSON.stringify(lib)}
${body}`,
      ],
      // The operator's shell may point the CLI at another gateway; the drain never follows it.
      { encoding: 'utf8', env: { ...process.env, FARMSLOT_URL: 'ws://localhost:7777' } },
    );
  const calls = () =>
    existsSync(log)
      ? readFileSync(log, 'utf8')
          .split('\n')
          .filter(Boolean)
          .map((line) => JSON.parse(line))
      : [];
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
];
const cancel = ['--url', DEPLOYED, 'node', 'drain', 'mini', '--cancel'];

test('a deploy that fails after the drain cancels it on the deployed gateway', (t) => {
  const { run, calls } = harness(t);
  const result = run('drain_node_before_restart 45\nfalse');
  assert.equal(result.status, 1, 'the failure status survives the trap');
  assert.match(result.stderr, /cancelling the drain on mini/);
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
