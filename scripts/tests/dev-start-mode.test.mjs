import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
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
    previous = current;
  }
  rmSync(record);
  assert.equal(reusable('no-watch', previous), 'no', 'no record restarts');
});

/** Spawns an HTTP server that answers 200, resolving its pid and port within 15 s. */
async function server(t) {
  const child = spawn(
    process.execPath,
    [
      '-e',
      "const s=require('node:http').createServer((q,r)=>r.end('ok')).listen(0,'127.0.0.1',()=>console.log(s.address().port))",
    ],
    { stdio: ['ignore', 'pipe', 'ignore'] },
  );
  const exited = new Promise((resolve) => child.once('exit', resolve));
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await exited;
  });
  const port = await Promise.race([
    new Promise((resolve) => child.stdout.once('data', (d) => resolve(String(d).trim()))),
    exited.then(() => Promise.reject(new Error('server exited before listening'))),
    new Promise((_, reject) =>
      setTimeout(() => reject(new Error('server not ready')), 15_000).unref(),
    ),
  ]);
  return { pid: String(child.pid), port, exited };
}

const serves = (port) =>
  fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(15_000) }).then(
    (r) => r.ok,
    () => false,
  );

test('sandbox-dev signals only listeners of the stack it launched', async (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'dev-start-mode-owner-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const checkout = path.join(root, 'slot');
  const runtime = path.join(root, 'runtime');
  mkdirSync(checkout);
  mkdirSync(path.join(runtime, 'home'), { recursive: true });
  const [stack, foreign] = await Promise.all([server(t), server(t)]);
  const fingerprint = sh('sandbox_source_fingerprint "$1"', checkout);
  const identity = sh('sandbox_pid_identity "$1"', stack.pid);
  writeFileSync(path.join(runtime, 'sandbox-dev.pid'), `${stack.pid}\n`);
  writeFileSync(
    path.join(runtime, 'isolated-home'),
    `${realpathSync(path.join(runtime, 'home'))}\n`,
  );
  // Async, so this process keeps reaping its server children while sandbox-dev waits on them.
  const sandbox = async (action, vitePort, { mode = 'no-watch', recorded = identity } = {}) => {
    writeFileSync(path.join(checkout, '.env.ports'), `VITE_PORT=${vitePort}\n`);
    writeFileSync(path.join(runtime, 'sandbox-dev.mode'), `${mode} ${mode} ${fingerprint}\n`);
    writeFileSync(path.join(runtime, 'sandbox-dev.pid.identity'), `${recorded}\n`);
    const result = await execFileAsync(
      'bash',
      [
        path.join(repo, 'projects/farmslot-farm/setup/sandbox-dev.sh'),
        action,
        '--gateway-port',
        stack.port,
      ],
      {
        env: {
          PATH: process.env.PATH,
          HOME: root,
          FARMSLOT_SLOT_REPO: checkout,
          FARMSLOT_RUNTIME_DIR: runtime,
        },
        encoding: 'utf8',
        timeout: 15_000,
      },
    ).then(
      (r) => ({ ...r, code: 0 }),
      (error) => error,
    );
    return { status: result.code, out: `${result.stdout}${result.stderr}` };
  };

  // Warm start: the recorded gateway is healthy and current, but another server holds the UI port.
  const warm = await sandbox('start', foreign.port);
  assert.equal(warm.status, 1, warm.out);
  assert.match(warm.out, new RegExp(`port conflict.*pid ${foreign.pid}\\b`));
  assert.doesNotMatch(warm.out, /skipping start/);

  // A recycled stack pid (start time differs) is unverified: restart refuses and keeps the watch mode.
  const recycled = await sandbox('restart', foreign.port, {
    mode: 'watch',
    recorded: 'Thu Jan  1 00:00:00 1970',
  });
  assert.equal(recycled.status, 1, recycled.out);
  assert.match(
    recycled.out,
    new RegExp(
      `pid (${stack.pid} ${foreign.pid}|${foreign.pid} ${stack.pid})\\); not starting the watch stack`,
    ),
  );
  assert.ok(await serves(stack.port), 'unverified stack survives');
  assert.ok(await serves(foreign.port), 'foreign server survives');

  // stop signals the verified stack and leaves the foreign listener running.
  const stopped = await sandbox('stop', foreign.port);
  assert.equal(stopped.status, 0, stopped.out);
  assert.match(stopped.out, new RegExp(`leaving pid ${foreign.pid} `));
  await stack.exited;
  assert.ok(await serves(foreign.port), 'foreign server survives stop');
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
