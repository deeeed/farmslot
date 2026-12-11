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
    timeout: 15_000,
  }).trim();

const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', timeout: 15_000 });

test('a healthy stack is reused only for the source it launched', (t) => {
  const checkout = mkdtempSync(path.join(os.tmpdir(), 'dev-start-mode-checkout-'));
  t.after(() => rmSync(checkout, { recursive: true, force: true }));
  mkdirSync(path.join(checkout, 'scripts'));
  writeFileSync(path.join(checkout, 'scripts/dev-ui.sh'), 'exec yarn dev\n');
  writeFileSync(path.join(checkout, 'app.ts'), 'export const a = 1;\n');
  git(checkout, 'init', '-q');
  git(checkout, 'add', '.');
  git(checkout, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'a');
  const record = path.join(checkout, 'sandbox-dev.mode');
  const fingerprint = () => sh('sandbox_source_fingerprint "$1"', checkout);
  const reusable = (mode, value) =>
    sh('sandbox_stack_reusable "$1" "$2" "$3" && echo yes || echo no', record, mode, value);
  const launched = fingerprint();
  assert.equal(fingerprint(), launched, 'stable for an unchanged checkout');
  // An older checkout ignored the no-watch request and launched watchers.
  writeFileSync(record, `no-watch watch ${launched}\n`);
  assert.equal(reusable('no-watch', launched), 'yes', 'same source: no restart loop');
  assert.equal(reusable('watch', launched), 'no', 'a different request restarts');

  const changes = [
    [
      'a new commit with unchanged launchers',
      () => {
        writeFileSync(path.join(checkout, 'app.ts'), 'export const a = 2;\n');
        git(checkout, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qam', 'b');
      },
    ],
    [
      'an uncommitted edit',
      () => writeFileSync(path.join(checkout, 'app.ts'), 'export const a = 3;\n'),
    ],
    [
      'a second edit to the same dirty file',
      () => writeFileSync(path.join(checkout, 'app.ts'), 'export const a = 4;\n'),
    ],
    ['a new untracked file', () => writeFileSync(path.join(checkout, 'new.ts'), 'export {};\n')],
    [
      'an edit to that untracked file',
      () => writeFileSync(path.join(checkout, 'new.ts'), 'export const b = 1;\n'),
    ],
  ];
  let previous = launched;
  for (const [label, change] of changes) {
    change();
    const current = fingerprint();
    assert.notEqual(current, previous, label);
    assert.equal(reusable('no-watch', current), 'no', `${label} restarts the stack`);
    previous = current;
  }
  rmSync(record);
  assert.equal(reusable('no-watch', previous), 'no', 'no record restarts');
});

/** Spawns a TCP listener from <cwd> and resolves its pid and port. */
async function listener(t, cwd) {
  const child = spawn(
    process.execPath,
    [
      '-e',
      "const s=require('node:net').createServer((c)=>c.destroy()).listen(0,'127.0.0.1',()=>console.log(s.address().port))",
    ],
    { cwd, stdio: ['ignore', 'pipe', 'ignore'] },
  );
  const exited = new Promise((resolve) => child.once('exit', resolve));
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await exited;
  });
  const port = await new Promise((resolve) =>
    child.stdout.once('data', (d) => resolve(String(d).trim())),
  );
  return { child, port, exited };
}

test('sandbox-dev never signals a slot-port listener it does not own', async (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'dev-start-mode-owner-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const checkout = path.join(root, 'slot');
  const elsewhere = path.join(root, 'elsewhere');
  mkdirSync(checkout);
  mkdirSync(elsewhere);
  const foreign = await listener(t, elsewhere);
  const owned = await listener(t, checkout);
  const gatewayPort = (await listener(t, elsewhere)).port;
  const sandbox = (action, vitePort) => {
    writeFileSync(path.join(checkout, '.env.ports'), `VITE_PORT=${vitePort}\n`);
    try {
      return {
        status: 0,
        out: execFileSync(
          'bash',
          [
            path.join(repo, 'projects/farmslot-farm/setup/sandbox-dev.sh'),
            action,
            '--gateway-port',
            gatewayPort,
          ],
          {
            env: {
              PATH: process.env.PATH,
              HOME: root,
              FARMSLOT_SLOT_REPO: checkout,
              FARMSLOT_RUNTIME_DIR: path.join(root, 'runtime'),
            },
            encoding: 'utf8',
            stdio: 'pipe',
            timeout: 15_000,
          },
        ),
      };
    } catch (error) {
      return { status: error.status, out: `${error.stdout}${error.stderr}` };
    }
  };

  // The gateway port belongs to another process too: restart refuses and launches nothing.
  const refused = sandbox('restart', foreign.port);
  assert.equal(refused.status, 1, refused.out);
  assert.match(refused.out, /port conflict/);
  assert.equal(foreign.child.exitCode, null);
  assert.equal(foreign.child.signalCode, null);

  // stop signals the listener running from the slot checkout and leaves the foreign one alone.
  const stopped = sandbox('stop', owned.port);
  assert.equal(stopped.status, 0, stopped.out);
  await owned.exited;
  const stillForeign = sandbox('stop', foreign.port);
  assert.equal(stillForeign.status, 0, stillForeign.out);
  assert.equal(foreign.child.exitCode, null);
  assert.equal(foreign.child.signalCode, null);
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
