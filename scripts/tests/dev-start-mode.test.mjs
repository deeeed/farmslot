import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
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

const common = path.join(repo, 'projects/farmslot-farm/setup/sandbox-common.sh');
const sh = (script, ...args) =>
  execFileSync('bash', ['-c', `source "$0"; ${script}`, common, ...args], {
    env: { PATH: process.env.PATH },
    encoding: 'utf8',
  }).trim();

test('a legacy launch is reused for the same launchers and restarted once the checkout updates them', (t) => {
  const checkout = mkdtempSync(path.join(os.tmpdir(), 'dev-start-mode-checkout-'));
  t.after(() => rmSync(checkout, { recursive: true, force: true }));
  mkdirSync(path.join(checkout, 'scripts'));
  mkdirSync(path.join(checkout, 'apps/command-center'), { recursive: true });
  writeFileSync(path.join(checkout, 'apps/command-center/package.json'), '{}\n');
  for (const name of ['gateway', 'node', 'ui'])
    writeFileSync(path.join(checkout, `scripts/dev-${name}.sh`), `exec yarn ${name} dev\n`);
  const record = path.join(checkout, 'sandbox-dev.mode');
  const legacy = sh('sandbox_launcher_fingerprint "$1"', checkout);
  // An older checkout ignored the no-watch request and launched watchers.
  writeFileSync(record, `no-watch watch ${legacy}\n`);
  const reusable = (mode, fingerprint) =>
    sh('sandbox_stack_reusable "$1" "$2" "$3" && echo yes || echo no', record, mode, fingerprint);
  assert.equal(reusable('no-watch', legacy), 'yes', 'same launchers: no restart loop');
  assert.equal(reusable('watch', legacy), 'no', 'a different request restarts');

  writeFileSync(path.join(checkout, 'scripts/dev-ui.sh'), 'exec yarn preview\n');
  const updated = sh('sandbox_launcher_fingerprint "$1"', checkout);
  assert.notEqual(updated, legacy);
  assert.equal(reusable('no-watch', updated), 'no', 'updated launchers restart the watched stack');
  rmSync(record);
  assert.equal(reusable('no-watch', updated), 'no', 'no record restarts');
});

test('the observed mode comes from the argv of the launched processes', async (t) => {
  const launch = (...argv) => {
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)', ...argv], {
      stdio: 'ignore',
    });
    t.after(() => child.kill());
    return child.pid;
  };
  assert.equal(
    sh(
      'sandbox_observed_dev_mode "$1"',
      String(launch('/x/tsx/dist/cli.mjs', 'watch', 'src/index.ts')),
    ),
    'watch',
  );
  assert.equal(
    sh('sandbox_observed_dev_mode "$1"', String(launch('/x/vite/bin/vite.js'))),
    'watch',
  );
  assert.equal(
    sh(
      'sandbox_observed_dev_mode "$1"',
      String(launch('/x/vite/bin/vite.js', 'preview', '--port', '1')),
    ),
    'no-watch',
  );
  assert.equal(
    sh('sandbox_observed_dev_mode "$1"', String(launch('/x/tsx/dist/cli.mjs', 'src/index.ts'))),
    'no-watch',
  );
});
