import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const repo = fileURLToPath(new URL('../../', import.meta.url));

/** Runs a dev script with a fake yarn that records every invocation it receives. */
function fixture(t) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'dev-start-mode-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const bin = path.join(root, 'bin');
  const calls = path.join(root, 'calls.jsonl');
  mkdirSync(bin);
  writeFileSync(
    path.join(bin, 'yarn'),
    `#!${process.execPath}
require('node:fs').appendFileSync(${JSON.stringify(calls)}, JSON.stringify(process.argv.slice(2)) + '\\n');
`,
    { mode: 0o755 },
  );
  return (script, env = {}) => {
    writeFileSync(calls, '');
    execFileSync('bash', [path.join(repo, 'scripts', script)], {
      env: {
        HOME: root,
        PATH: [bin, path.dirname(process.execPath), process.env.PATH].join(path.delimiter),
        ...env,
      },
      encoding: 'utf8',
    });
    return readFileSync(calls, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line).join(' '));
  };
}

const isolated = { FARMSLOT_DISABLE_ORCHESTRATION: '1' };
const noWatch = { ...isolated, FARMSLOT_DEV_WATCH: '0', VITE_PORT: '5999' };

test('isolated stacks keep watchers unless FARMSLOT_DEV_WATCH=0', (t) => {
  const run = fixture(t);
  assert.deepEqual(run('dev-gateway.sh', isolated), ['workspace @farmslot/gateway dev']);
  assert.deepEqual(run('dev-node.sh', isolated), ['workspace @farmslot/node dev']);
  assert.deepEqual(run('dev-ui.sh', isolated), ['dev']);
  assert.deepEqual(run('dev-gateway.sh', { ...isolated, FARMSLOT_DEV_WATCH: '1' }), [
    'workspace @farmslot/gateway dev',
  ]);
});

test('FARMSLOT_DEV_WATCH=0 starts gateway, node and a built UI preview without watchers', (t) => {
  const run = fixture(t);
  assert.deepEqual(run('dev-gateway.sh', noWatch), ['workspace @farmslot/gateway start']);
  assert.deepEqual(run('dev-node.sh', noWatch), ['workspace @farmslot/node start']);
  assert.deepEqual(run('dev-ui.sh', noWatch), ['build', 'preview --port 5999']);
});

test('the shared operator stack keeps its supervised gateway and watched node and UI', (t) => {
  const run = fixture(t);
  assert.deepEqual(run('dev-gateway.sh'), ['workspace @farmslot/gateway start']);
  assert.deepEqual(run('dev-node.sh'), ['workspace @farmslot/node dev']);
  assert.deepEqual(run('dev-ui.sh'), ['dev']);
});

test('sandboxes default to no-watch and opt into watch only with FARMSLOT_DEV_WATCH=1', () => {
  const mode = (value) =>
    execFileSync(
      'bash',
      [
        '-c',
        'source "$1"; sandbox_dev_watch_mode',
        'mode',
        path.join(repo, 'projects/farmslot-farm/setup/sandbox-common.sh'),
      ],
      {
        env: {
          PATH: process.env.PATH,
          ...(value === undefined ? {} : { FARMSLOT_DEV_WATCH: value }),
        },
        encoding: 'utf8',
      },
    ).trim();
  assert.equal(mode(undefined), 'no-watch');
  assert.equal(mode('0'), 'no-watch');
  assert.equal(mode('1'), 'watch');
});
