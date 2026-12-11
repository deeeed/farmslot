import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import net from 'node:net';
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
    assert.equal(reusable('no-watch', current), 'no', `${label} restarts`);
    previous = current;
  }
  rmSync(record);
  assert.equal(reusable('no-watch', previous), 'no', 'no record restarts');
});

test('the stack identity does not depend on the caller locale or time zone', () => {
  const identity = (env) =>
    execFileSync(
      'bash',
      ['-c', 'source "$0"; sandbox_pid_identity "$1"', common, `${process.pid}`],
      {
        env: { PATH: process.env.PATH, ...env },
        encoding: 'utf8',
        timeout: 15_000,
      },
    ).trim();
  const daemon = identity({});
  assert.ok(daemon, 'identity recorded');
  assert.equal(identity({ TZ: 'Asia/Tokyo', LC_ALL: 'fr_FR.UTF-8' }), daemon);
  assert.equal(identity({ TZ: 'America/Los_Angeles', LANG: 'ja_JP.UTF-8' }), daemon);
});

/** Spawns an HTTP server that answers 200, resolving its pid and port within 15 s. */
async function server(t, { argv = [], cwd } = {}) {
  const child = spawn(
    process.execPath,
    [
      '-e',
      "const s=require('node:http').createServer((q,r)=>r.end('ok')).listen(0,'127.0.0.1',()=>console.log(s.address().port))",
      ...argv,
    ],
    { stdio: ['ignore', 'pipe', 'ignore'], cwd },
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

/** Resolves when <promise> settles, failing after 15 s instead of hanging the suite. */
const within15s = (promise, what) =>
  Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error(what)), 15_000).unref()),
  ]);

const serves = (port) =>
  fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(15_000) }).then(
    (r) => r.ok,
    () => false,
  );

/** A slot whose recorded stack root is a live HTTP server, beside a foreign server. */
async function ownerFixture(t, { legacy = false } = {}) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'dev-start-mode-owner-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const checkout = path.join(root, 'slot');
  const runtime = path.join(root, 'runtime');
  mkdirSync(checkout);
  mkdirSync(path.join(runtime, 'home'), { recursive: true });
  // An lsof that sees no listener, like a node without lsof or a hidden pid.
  const blind = path.join(root, 'blind');
  mkdirSync(blind);
  writeFileSync(path.join(blind, 'lsof'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  // A legacy stack predates identity records: dev.sh has exec'd into `yarn dev` in the checkout.
  const [stack, foreign] = await Promise.all([
    server(t, legacy ? { argv: ['/x/.yarn/releases/yarn.cjs', 'dev'], cwd: checkout } : {}),
    server(t),
  ]);
  const script = path.join(repo, 'projects/farmslot-farm/setup/sandbox-dev.sh');
  const fingerprint = sh('sandbox_source_fingerprint "$1"', checkout);
  const identity = sh('sandbox_pid_identity "$1"', stack.pid);
  writeFileSync(path.join(runtime, 'sandbox-dev.pid'), `${stack.pid}\n`);
  writeFileSync(
    path.join(runtime, 'isolated-home'),
    `${realpathSync(path.join(runtime, 'home'))}\n`,
  );
  // Async, so this process keeps reaping its server children while sandbox-dev waits on them.
  const sandbox = async (
    action,
    vitePort,
    { mode = 'no-watch', recorded = legacy ? null : identity, PATH = process.env.PATH } = {},
  ) => {
    writeFileSync(path.join(checkout, '.env.ports'), `VITE_PORT=${vitePort}\n`);
    writeFileSync(path.join(runtime, 'sandbox-dev.mode'), `${mode} ${mode} ${fingerprint}\n`);
    const identityFile = path.join(runtime, 'sandbox-dev.pid.identity');
    if (recorded === null) rmSync(identityFile, { force: true });
    else writeFileSync(identityFile, `${recorded}\n`);
    return runSandboxDev(script, action, stack.port, {
      PATH,
      HOME: root,
      FARMSLOT_SLOT_REPO: checkout,
      FARMSLOT_RUNTIME_DIR: runtime,
    });
  };
  return { stack, foreign, runtime, blind, sandbox };
}

async function runSandboxDev(script, action, gatewayPort, env) {
  const result = await execFileAsync('bash', [script, action, '--gateway-port', gatewayPort], {
    env,
    encoding: 'utf8',
    timeout: 15_000,
  }).then(
    (r) => ({ ...r, code: 0 }),
    (error) => error,
  );
  return { status: result.code, out: `${result.stdout}${result.stderr}` };
}

/** Holds the slot lifecycle lock from another process until the test ends. */
async function holdLifecycleLock(t, lockFile) {
  const holder = spawn(
    'python3',
    [
      '-I',
      '-c',
      'import fcntl,sys,time\nf=open(sys.argv[1],"a")\nfcntl.flock(f,fcntl.LOCK_EX)\nprint("held",flush=True)\ntime.sleep(60)',
      lockFile,
    ],
    { stdio: ['ignore', 'pipe', 'ignore'] },
  );
  const exited = new Promise((resolve) => holder.once('exit', resolve));
  t.after(async () => {
    holder.kill();
    await exited;
  });
  await within15s(
    new Promise((resolve) => holder.stdout.once('data', resolve)),
    'lock holder not ready',
  );
  return async () => {
    holder.kill('SIGKILL');
    await within15s(exited, 'lock holder did not exit');
  };
}

const freePort = () =>
  new Promise((resolve, reject) => {
    const s = net.createServer().listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(String(port)));
    });
    s.once('error', reject);
  });

test('sandbox-dev serializes lifecycle commands and reuses only endpoints it owns', async (t) => {
  const { stack, foreign, runtime, blind, sandbox } = await ownerFixture(t);
  // Another lifecycle command holds the slot: refuse instead of interleaving records.
  const release = await holdLifecycleLock(t, path.join(runtime, 'lifecycle.lock'));
  const busy = await sandbox('stop', foreign.port);
  assert.equal(busy.status, 1, busy.out);
  assert.match(busy.out, /another start\/restart\/stop holds/);
  assert.ok(await serves(stack.port), 'busy stop signals nothing');
  // A holder killed mid-command releases the lock; the leftover file never wedges the slot.
  await release();

  // Warm reuse needs a listener it positively owns on each healthy endpoint.
  const owned = await sandbox('start', stack.port);
  assert.equal(owned.status, 0, owned.out);
  assert.match(owned.out, /skipping start/);
  const unseen = await sandbox('start', stack.port, {
    PATH: [blind, process.env.PATH].join(path.delimiter),
  });
  assert.equal(unseen.status, 1, unseen.out);
  assert.match(unseen.out, new RegExp(`:${stack.port} answers but no listener`));
  assert.doesNotMatch(unseen.out, /skipping start/);
});

test('sandbox-dev signals only listeners of the stack it launched', async (t) => {
  const { stack, foreign, sandbox } = await ownerFixture(t);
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
  await within15s(stack.exited, 'stop left the owned stack running');
  assert.ok(await serves(foreign.port), 'foreign server survives stop');
});

test('sandbox-dev never signals a root recorded without a start time', async (t) => {
  // Even one that looks like this checkout's `yarn dev`: the pid may have been reused.
  const { stack, foreign, runtime, sandbox } = await ownerFixture(t, { legacy: true });
  const stopped = await sandbox('stop', foreign.port);
  // The slot ports are still served, so the shutdown is incomplete and its record stays.
  assert.equal(stopped.status, 1, stopped.out);
  assert.match(stopped.out, new RegExp(`pid ${stack.pid} was recorded without a start time`));
  assert.match(stopped.out, /still in use; stop this slot's old stack by hand/);
  assert.doesNotMatch(stopped.out, /stopped sandbox dev/);
  assert.ok(existsSync(path.join(runtime, 'sandbox-dev.pid')), 'legacy record kept');
  assert.ok(await serves(stack.port), 'unverified legacy root survives');
  assert.ok(await serves(foreign.port), 'foreign server survives');
});

/** A copy of the launcher in a temp tree whose scripts/dev.sh is <devSh>. */
async function freshFixture(t, devSh) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'dev-start-mode-fresh-'));
  const runtime = path.join(root, 'runtime');
  // Process groups of detached launchers; each holds the stack, curls and
  // subshells that launcher started. Killed with the recorded stack pid before
  // the tree goes, whichever way the test ended.
  const groups = new Set();
  t.after(() => {
    const pidFile = path.join(runtime, 'sandbox-dev.pid');
    const recorded = existsSync(pidFile) ? Number(readFileSync(pidFile, 'utf8').trim()) : 0;
    for (const pid of [...[...groups].map((g) => -g), recorded].filter(Boolean)) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // Expected: the group or pid is already gone.
      }
    }
    rmSync(root, { recursive: true, force: true });
  });
  const setup = path.join(root, 'tree/projects/farmslot-farm/setup');
  mkdirSync(setup, { recursive: true });
  mkdirSync(path.join(root, 'tree/scripts'));
  symlinkSync(path.join(repo, 'scripts/lib'), path.join(root, 'tree/scripts/lib'));
  for (const f of ['sandbox-dev.sh', 'sandbox-common.sh']) {
    copyFileSync(path.join(repo, 'projects/farmslot-farm/setup', f), path.join(setup, f));
  }
  writeFileSync(path.join(root, 'tree/scripts/dev.sh'), devSh);
  const checkout = path.join(root, 'slot');
  mkdirSync(checkout);
  mkdirSync(path.join(runtime, 'home'), { recursive: true });
  const [gatewayPort, vitePort] = await Promise.all([freePort(), freePort()]);
  writeFileSync(path.join(checkout, '.env.ports'), `VITE_PORT=${vitePort}\n`);
  const script = path.join(setup, 'sandbox-dev.sh');
  const env = {
    PATH: process.env.PATH,
    HOME: root,
    FARMSLOT_SLOT_REPO: checkout,
    FARMSLOT_RUNTIME_DIR: runtime,
  };
  const sandbox = (action) => runSandboxDev(script, action, gatewayPort, env);
  return { checkout, runtime, gatewayPort, vitePort, script, env, sandbox, groups };
}

const listen = (port) =>
  `"${process.execPath}" -e "require('node:http').createServer((q,r)=>r.end('ok')).listen(${port},'127.0.0.1')"`;

test('a fresh launch is ready only when its own listeners answer', async (t) => {
  // dev.sh serves the gateway and lets an unrelated process (reparented away
  // from the stack) take the UI port after launch.
  const { checkout, runtime, gatewayPort, vitePort, sandbox } = await freshFixture(
    t,
    `( ${listen('$VITE_PORT')} & echo $! >"$PWD/foreign.pid" )\nexec ${listen('$GATEWAY_PORT')}\n`,
  );
  const started = await sandbox('start');
  // Read now: the temp tree is gone by the time later after-hooks run.
  const [foreignPid, stackPid] = [
    path.join(checkout, 'foreign.pid'),
    path.join(runtime, 'sandbox-dev.pid'),
  ].map((file) => (existsSync(file) ? readFileSync(file, 'utf8').trim() : ''));
  t.after(() => {
    for (const pid of [foreignPid, stackPid].filter(Boolean)) {
      try {
        process.kill(Number(pid));
      } catch {
        // Expected: stop already reaped the stack, or the pid is gone.
      }
    }
  });
  assert.equal(started.status, 1, started.out);
  assert.match(started.out, new RegExp(`:${vitePort} answers from pid ${foreignPid}\\b`));
  assert.ok(!existsSync(path.join(runtime, 'sandbox-dev.mode')), 'readiness not recorded');
  assert.ok(await serves(gatewayPort), 'launched gateway is up');

  // The launched stack does not hold the lifecycle lock, so stop proceeds and
  // reaps the stack it launched while the foreign server keeps running.
  const stopped = await sandbox('stop');
  assert.equal(stopped.status, 0, stopped.out);
  assert.match(stopped.out, new RegExp(`leaving pid ${foreignPid} `));
  assert.ok(!(await serves(gatewayPort)), 'launched gateway stopped');
  assert.ok(await serves(vitePort), 'foreign server survives');
});

/** Kills <pidFile>'s pid when the test ends, if stop did not already reap it. */
function reapRecorded(t, pidFile) {
  const pid = existsSync(pidFile) ? readFileSync(pidFile, 'utf8').trim() : '';
  t.after(() => {
    try {
      if (pid) process.kill(Number(pid));
    } catch {
      // Expected: stop already reaped the stack, or the pid is gone.
    }
  });
}

test('a fresh launch is not ready when its gateway is lost while the UI starts', async (t) => {
  // The gateway answers its first probe; the UI starts only after that, and the
  // gateway exits as soon as the UI accepts connections.
  const { checkout, runtime, sandbox } = await freshFixture(
    t,
    `"${process.execPath}" gateway.js &\nwhile [ ! -e probed ]; do sleep 0.1; done\nsleep 2\nexec ${listen('$VITE_PORT')}\n`,
  );
  writeFileSync(
    path.join(checkout, 'gateway.js'),
    `const { GATEWAY_PORT, VITE_PORT } = process.env;
require('node:http')
  .createServer((q, r) => r.end('ok', () => require('node:fs').writeFileSync('probed', '')))
  .listen(GATEWAY_PORT, '127.0.0.1');
setInterval(() => {
  const c = require('node:net').connect(VITE_PORT, '127.0.0.1');
  c.on('connect', () => process.exit()).on('error', () => {});
}, 50);
`,
  );
  const started = await sandbox('start');
  reapRecorded(t, path.join(runtime, 'sandbox-dev.pid'));
  assert.equal(started.status, 1, started.out);
  assert.match(started.out, /gateway did not become healthy/);
  assert.doesNotMatch(started.out, /\] ready/);
  assert.ok(!existsSync(path.join(runtime, 'sandbox-dev.mode')), 'readiness not recorded');
  const stopped = await sandbox('stop');
  assert.equal(stopped.status, 0, stopped.out);
});

/** Pids the stalling gateway appended to <checkout>/accepted, one per accepted connection. */
const acceptedBy = (checkout) => {
  const file = path.join(checkout, 'accepted');
  return existsSync(file) ? readFileSync(file, 'utf8').split(' ').filter(Boolean) : [];
};

/**
 * Runs <action> in its own process group, SIGKILLs the launcher once the
 * gateway accepts a new probe it will never answer, and waits for it to exit.
 */
async function killDuringProbe(t, { script, env, gatewayPort, checkout, groups }, action) {
  const before = acceptedBy(checkout).length;
  const launcher = spawn('bash', [script, action, '--gateway-port', gatewayPort], {
    env,
    stdio: 'ignore',
    detached: true,
  });
  groups.add(launcher.pid);
  const exited = new Promise((resolve) => launcher.once('exit', resolve));
  t.after(async () => {
    if (launcher.exitCode === null && launcher.signalCode === null) launcher.kill('SIGKILL');
    await exited;
  });
  const deadline = Date.now() + 15_000;
  while (acceptedBy(checkout).length <= before) {
    assert.ok(Date.now() < deadline, `${action} readiness probe never reached the gateway`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  launcher.kill('SIGKILL');
  await within15s(exited, `${action} launcher did not exit`);
}

test('a launcher killed during a stalled readiness probe does not keep the lock', async (t) => {
  // The gateway accepts connections, records each one, and never answers, so
  // the probe stalls; the test kills the launcher only once that happened.
  // Fixture teardown kills both launchers' groups, stacks included.
  const fixture = await freshFixture(
    t,
    `exec "${process.execPath}" -e "require('node:net').createServer(()=>require('node:fs').appendFileSync('accepted',process.pid+' ')).listen($GATEWAY_PORT,'127.0.0.1')"\n`,
  );
  await killDuringProbe(t, fixture, 'start');
  // restart probes the still-running stalled stack before stopping it.
  await killDuringProbe(t, fixture, 'restart');

  // Nothing the killed launchers left behind (stalled curls, subshells) holds the lock.
  await execFileAsync('python3', [
    '-I',
    '-c',
    'import fcntl,sys\nfcntl.flock(open(sys.argv[1],"a"),fcntl.LOCK_EX|fcntl.LOCK_NB)',
    path.join(fixture.runtime, 'lifecycle.lock'),
  ]);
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
