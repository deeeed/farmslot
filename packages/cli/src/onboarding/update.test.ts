import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { GatewayService } from '../gateway-service.js';
import { type FakeLaunchd, fakeLaunchd } from '../gateway-service.test-support.js';
import { fixtureCheckout } from '../prod-runtime.test-support.js';

import { hashPackDir } from './pack.js';
import {
  backupLocalChanges,
  CLI_DEPENDENCY_BUILD_ARGS,
  farmslotUpdate,
  PROD_RUNTIME_PACKAGES,
  refreshProdRuntime,
  UI_BUILD_ARGS,
} from './update.js';
import { type Workspace, workspaceAt } from './workspace.js';

const CLI_SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const REPO_ROOT = path.resolve(CLI_SRC, '../../..');

function readJson(file: string): { name?: string } {
  return JSON.parse(readFileSync(file, 'utf-8')) as { name?: string };
}

// The release tooling's workspace enumeration (root `workspaces` globs).
async function workspaceNames(): Promise<Set<string>> {
  const utils = pathToFileURL(path.join(REPO_ROOT, 'scripts/release/lib/workspace-utils.mjs'));
  const { loadWorkspacePackages } = (await import(utils.href)) as {
    loadWorkspacePackages: (repoRoot: string) => Map<string, { name: string }>;
  };
  return new Set([...loadWorkspacePackages(REPO_ROOT).values()].map((pkg) => pkg.name));
}

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(full);
    return entry.name.endsWith('.ts') && !entry.name.endsWith('.test.ts') ? [full] : [];
  });
}

test('update and install.sh run one build command, which names only the CLI', () => {
  const named = CLI_DEPENDENCY_BUILD_ARGS.filter((arg) => arg.startsWith('@'));
  assert.deepEqual(named, ['@farmslot/cli']);
  assert.equal(readJson(path.join(CLI_SRC, '..', 'package.json')).name, '@farmslot/cli');
  assert.ok(
    readFileSync(path.join(REPO_ROOT, 'install.sh'), 'utf-8').includes(
      `yarn ${CLI_DEPENDENCY_BUILD_ARGS.join(' ')}`,
    ),
    'install.sh must run the same build command as farmslot update',
  );
});

test('every yarn workspace target in CLI source names an existing workspace', async () => {
  const names = await workspaceNames();
  const targets = /workspace @farmslot\/([\w.-]+)|'workspace',\s*'@farmslot\/([\w.-]+)'/g;
  const found: string[] = [];
  for (const file of sourceFiles(CLI_SRC)) {
    for (const match of readFileSync(file, 'utf-8').matchAll(targets)) {
      const name = `@farmslot/${match[1] ?? match[2]}`;
      found.push(name);
      assert.ok(names.has(name), `${path.relative(REPO_ROOT, file)} targets unknown ${name}`);
    }
  }
  assert.ok(found.includes('@farmslot/agent-runtime'), 'scan found no workspace targets');
});

test('update refuses an installed nonportable pack whose hash is unchanged', (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'pack-update-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const source = path.join(root, 'source');
  execFileSync('git', ['init', '--quiet', '--initial-branch=main', source]);
  mkdirSync(path.join(source, 'pool'));
  writeFileSync(
    path.join(source, 'pool/worker.json'),
    JSON.stringify({
      schema_version: 1,
      machine: 'worker-a',
      host: 'localhost',
      ssh_user: 'test',
      slots: [],
    }),
  );
  execFileSync('git', ['-C', source, 'add', '.']);
  execFileSync('git', [
    '-C',
    source,
    '-c',
    'commit.gpgsign=false',
    '-c',
    'user.name=Test',
    '-c',
    'user.email=test@example.invalid',
    'commit',
    '--quiet',
    '-m',
    'test: fixture',
  ]);
  const ws = path.join(root, 'workspace');
  mkdirSync(ws);
  execFileSync('git', ['clone', '--quiet', source, path.join(ws, 'farmslot')]);
  const pack = path.join(root, 'pack');
  const project = path.join(pack, 'projects/example-farm');
  mkdirSync(path.join(project, 'setup'), { recursive: true });
  mkdirSync(path.join(project, 'templates'));
  writeFileSync(
    path.join(pack, 'pack.json'),
    JSON.stringify({
      name: 'example',
      projects: [{ dir: 'projects/example-farm', platform: 'cli', slots: 1 }],
    }),
  );
  writeFileSync(path.join(project, 'project.json'), ' {"name":"example-farm"}');
  writeFileSync(path.join(project, 'setup/cli.sh'), '#!/bin/sh\n');
  writeFileSync(path.join(project, 'templates/task.md'), 'Run checks\n~/xreview/private\n');
  writeFileSync(
    path.join(ws, 'state.json'),
    JSON.stringify({
      schema_version: 1,
      source: { mode: 'local', path: source },
      machine: 'worker-a',
      pool_file: 'pool/worker.json',
      packs: { example: { source: pack, hash: hashPackDir(pack) } },
      pool_migrations: { applied: [] },
    }),
  );
  const bin = path.join(root, 'bin');
  mkdirSync(bin);
  writeFileSync(path.join(bin, 'yarn'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: bin + path.delimiter + process.env.PATH,
    FARMSLOT_WORKSPACE: ws,
    FARMSLOT_HOME: path.join(root, 'home'),
  };
  delete env.FARMSLOT_POOL_DIR;
  assert.throws(
    () =>
      execFileSync(
        process.execPath,
        [path.join(CLI_SRC, '../bin/farmslot.mjs'), 'update', '--json'],
        { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
      ),
    (error: unknown) => {
      const result = error as { stdout: string; stderr: string };
      return /templates\/task.md:2:.*nonportable/.test(result.stdout + result.stderr);
    },
  );
});

const quietProgress = { step: () => {}, info: () => {} };

/** A real installer clone with a committed pool dir, as `farmslot update` sees it. */
function lockClone(t: TestContext) {
  const clone = mkdtempSync(path.join(tmpdir(), 'update-lock-'));
  t.after(() => rmSync(clone, { recursive: true, force: true }));
  const git = (...args: string[]) =>
    execFileSync(
      'git',
      ['-C', clone, '-c', 'user.name=T', '-c', 'user.email=t@e.invalid', ...args],
      {
        encoding: 'utf8',
      },
    ).trim();
  execFileSync('git', ['init', '--quiet', '--initial-branch=main', clone]);
  mkdirSync(path.join(clone, 'pool'));
  writeFileSync(path.join(clone, 'pool', 'example.json'), '{}');
  git('add', '.');
  git('commit', '--quiet', '-m', 'init');
  // The lock `farmslot update` holds while it runs (workspace.ts ONBOARDING_LOCK_FILE).
  writeFileSync(path.join(clone, 'pool', '.onboarding.lock'), `${process.pid}\n`);
  return { clone, git };
}

test('update does not treat or stash its own pool onboarding lock as a local change', (t) => {
  const { clone, git } = lockClone(t);
  const infos: string[] = [];
  backupLocalChanges(clone, { info: (line) => infos.push(line) });
  assert.deepEqual(infos, []);
  assert.equal(git('stash', 'list'), '');
  assert.ok(readFileSync(path.join(clone, 'pool', '.onboarding.lock'), 'utf-8'));
});

test('update stashes real local edits but leaves its own onboarding lock in place', (t) => {
  const { clone, git } = lockClone(t);
  writeFileSync(path.join(clone, 'pool', 'example.json'), '{"edited":true}');
  writeFileSync(path.join(clone, 'scratch.txt'), 'untracked');
  const infos: string[] = [];
  backupLocalChanges(clone, { info: (line) => infos.push(line) });
  assert.equal(infos.length, 1);
  assert.match(infos[0], /clone has local changes/);
  assert.match(git('stash', 'list'), /farmslot-update backup/);
  const stashed = git('stash', 'show', '--include-untracked', '--name-only', 'stash@{0}');
  assert.deepEqual(stashed.split('\n').sort(), ['pool/example.json', 'scratch.txt']);
  assert.equal(git('status', '--porcelain', '--', '.', ':(exclude)pool/.onboarding.lock'), '');
  assert.ok(readFileSync(path.join(clone, 'pool', '.onboarding.lock'), 'utf-8'));
});

test("update leaves a FARMSLOT_HOME workspace's own checkout, commits and edits in place", async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'home-update-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const checkout = path.join(root, 'checkout');
  const git = (...args: string[]) =>
    execFileSync(
      'git',
      ['-C', checkout, '-c', 'user.name=T', '-c', 'user.email=t@e.invalid', ...args],
      {
        encoding: 'utf8',
      },
    ).trim();
  execFileSync('git', ['init', '--quiet', '--initial-branch=main', checkout]);
  git('commit', '--quiet', '--allow-empty', '-m', 'local only');
  // Stubs for the runtime rebuild, the only step that still runs in the checkout.
  mkdirSync(path.join(checkout, 'scripts'));
  writeFileSync(path.join(checkout, 'scripts/build-dist-atomic.mjs'), '');
  const head = git('rev-parse', 'HEAD');
  const bin = path.join(root, 'bin');
  mkdirSync(bin);
  writeFileSync(path.join(bin, 'yarn'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  const savedPath = process.env.PATH;
  process.env.PATH = bin + path.delimiter + savedPath;
  t.after(() => {
    process.env.PATH = savedPath;
  });
  const home = path.join(root, 'home');
  mkdirSync(path.join(home, 'pool'), { recursive: true });
  const poolFile = path.join(home, 'pool', 'm.json');
  writeFileSync(
    poolFile,
    JSON.stringify({ machine: 'm', host: 'localhost', ssh_user: 't', slots: [] }),
  );
  const ws: Workspace = { ...workspaceAt(home, checkout), homeBacked: true };
  writeFileSync(
    ws.statePath,
    JSON.stringify({
      schema_version: 1,
      source: { mode: 'local', path: checkout },
      machine: 'm',
      pool_file: poolFile,
      packs: {},
      pool_migrations: { applied: [] },
    }),
  );
  const savedPool = process.env.FARMSLOT_POOL_DIR;
  delete process.env.FARMSLOT_POOL_DIR;
  t.after(() => {
    if (savedPool !== undefined) process.env.FARMSLOT_POOL_DIR = savedPool;
  });
  const infos: string[] = [];
  // No origin remote: any fetch or reset of the checkout would fail the update.
  const result = await farmslotUpdate(
    ws,
    { step: () => {}, info: (line) => infos.push(line) },
    fakeLaunchd(t, 'linux').host,
  );
  assert.equal(result.branch, 'main');
  assert.equal(git('rev-parse', 'HEAD'), head);
  assert.match(git('status', '--porcelain'), /scripts\//);
  assert.ok(infos.some((line) => line.includes('not updated: it is your own checkout')));
});

type Ran = Array<{ cmd: string; args: string[]; env?: Record<string, string> }>;

/** A built checkout with a gateway service of `instance` installed from it on `port`. */
async function installedCheckout(
  t: TestContext,
  launchd: FakeLaunchd,
  instance: 'prod' | 'dev',
  port: number,
) {
  const checkout = fixtureCheckout(t);
  checkout.build('gateway');
  const home = path.join(checkout.root, 'home');
  const service = new GatewayService(launchd.host, instance, home);
  await service.install({
    instance,
    root: checkout.root,
    home,
    port,
    host: '0.0.0.0',
    nodeBinary: process.execPath,
  });
  return { checkout, home, service };
}

/** A loaded node service as deploy-node.sh installs it. */
function nodeService(
  launchd: FakeLaunchd,
  label: string,
  gatewayUrl: string,
  home = '/Users/me/.farmslot',
  machine = 'mini',
): void {
  launchd.nodeServices.push(label);
  writeFileSync(
    path.join(launchd.host.launchAgentsDir, `${label}.plist`),
    `<plist><dict><key>EnvironmentVariables</key><dict><key>GATEWAY_URL</key><string>${gatewayUrl}</string><key>MACHINE_NAME</key><string>${machine}</string><key>FARMSLOT_HOME</key><string>${home}</string></dict></dict></plist>`,
  );
}

/** deploy-node.sh --dry-run as it reports what it would install: ws://<host>:<GATEWAY_PORT>. */
function dryRun(labelFor: (home: string) => string) {
  return (_cmd: string, args: string[], _cwd: string, env: Record<string, string> = {}) => {
    const [, machine, host] = args;
    const home = args[args.indexOf('--home') + 1];
    return `[deploy] target=${machine} instance=prod os=Darwin gateway=ws://${host}:${env.GATEWAY_PORT} dir=/x\nPLIST_NAME='${labelFor(home)}'\n`;
  };
}
const legacyLabel = (home: string) =>
  home.endsWith('-dev') ? 'com.farmslot.node.dev' : 'com.farmslot.node';

const lifecycle = (launchd: FakeLaunchd) =>
  launchd.calls.filter((call) => ['bootout', 'bootstrap', 'kickstart'].includes(call[0]));

test("update rebuilds the compiled gateway, node and UI, restarts this checkout's gateway and reports its node redeploy", async (t) => {
  const launchd = fakeLaunchd(t);
  const { checkout, home } = await installedCheckout(t, launchd, 'prod', 7795);
  checkout.write('scripts/build-ui-atomic.mjs', '');
  nodeService(launchd, 'com.farmslot.node', 'ws://127.0.0.1:7795');
  launchd.calls.length = 0;
  const ran: Ran = [];
  const dry: Ran = [];
  const steps: string[] = [];
  const result = await refreshProdRuntime(
    checkout.root,
    {
      run: (cmd, args, _cwd, env) => ran.push({ cmd, args, env }),
      capture: (cmd, args, cwd, env) => {
        dry.push({ cmd, args, env });
        return dryRun(legacyLabel)(cmd, args, cwd, env);
      },
      host: launchd.host,
      home,
      machine: 'mini',
    },
    { step: (label) => steps.push(label), info: () => {} },
  );
  // Atomic dist builds (a running gateway never sees dist/ missing), and the same for the served UI.
  assert.deepEqual(ran.slice(0, 2), [
    {
      cmd: 'node',
      args: [
        path.join(checkout.root, 'scripts', 'build-dist-atomic.mjs'),
        checkout.root,
        '@farmslot/gateway',
        '@farmslot/node',
      ],
      env: undefined,
    },
    {
      cmd: 'node',
      args: [path.join(checkout.root, 'scripts', 'build-ui-atomic.mjs'), checkout.root],
      env: undefined,
    },
  ]);
  assert.deepEqual([...PROD_RUNTIME_PACKAGES], ['@farmslot/gateway', '@farmslot/node']);
  assert.deepEqual(lifecycle(launchd), [
    ['bootout', 'gui/501/com.farmslot.gateway'],
    ['bootstrap', 'gui/501', path.join(launchd.host.launchAgentsDir, 'com.farmslot.gateway.plist')],
  ]);
  // The deployment owner confirms its command writes back exactly this definition; update never
  // runs it (stopping the node could interrupt a run admitted meanwhile) and reports it instead.
  const deploy = [
    path.join(checkout.root, 'scripts', 'deploy-node.sh'),
    'mini',
    '127.0.0.1',
    '--home',
    '/Users/me/.farmslot',
  ];
  assert.deepEqual(dry, [
    { cmd: 'bash', args: [...deploy, '--dry-run'], env: { GATEWAY_PORT: '7795' } },
  ]);
  assert.equal(ran.length, 2, 'only the builds ran');
  assert.deepEqual(result, {
    restarted: ['com.farmslot.gateway'],
    pending: [
      `com.farmslot.node redeploy deferred: run it when mini has no runs: GATEWAY_PORT=7795 bash '${path.join(checkout.root, 'scripts', 'deploy-node.sh')}' 'mini' '127.0.0.1' --home '/Users/me/.farmslot'`,
    ],
  });
  assert.ok(steps.includes('com.farmslot.gateway restarted'));
});

test('update restarts only the gateway service installed from the updated checkout and home', async (t) => {
  const launchd = fakeLaunchd(t);
  const a = await installedCheckout(t, launchd, 'prod', 7777);
  const b = await installedCheckout(t, launchd, 'dev', 7801);
  const devPid = launchd.jobs.get('com.farmslot.gateway.dev')?.pid;
  launchd.calls.length = 0;
  const infos: string[] = [];
  const deps = {
    run: () => {},
    capture: dryRun(legacyLabel),
    host: launchd.host,
    machine: 'mini',
  };
  const result = await refreshProdRuntime(
    a.checkout.root,
    { ...deps, home: a.home },
    { step: () => {}, info: (line) => infos.push(line) },
  );
  assert.deepEqual(result, { restarted: ['com.farmslot.gateway'], pending: [] });
  assert.ok(!lifecycle(launchd).some((call) => call.join(' ').includes('gateway.dev')));
  assert.equal(launchd.jobs.get('com.farmslot.gateway.dev')?.pid, devPid);
  assert.ok(
    infos.includes(
      `com.farmslot.gateway.dev runs ${b.checkout.root} (home ${b.home}); not part of this update`,
    ),
  );

  // The same checkout under another Farmslot home is not this installation either.
  launchd.calls.length = 0;
  const elsewhere = await refreshProdRuntime(
    a.checkout.root,
    { ...deps, home: b.home },
    quietProgress,
  );
  assert.deepEqual(elsewhere.restarted, []);
  assert.deepEqual(lifecycle(launchd), []);
});

test('update never redeploys a node dialing the same port on another host', async (t) => {
  const launchd = fakeLaunchd(t);
  const { checkout, home } = await installedCheckout(t, launchd, 'prod', 7777);
  nodeService(launchd, 'com.farmslot.node', 'ws://other-host:7777');
  const ran: Ran = [];
  const result = await refreshProdRuntime(
    checkout.root,
    {
      run: (cmd, args) => ran.push({ cmd, args }),
      capture: () => assert.fail('no dry run for a node of another gateway'),
      host: launchd.host,
      home,
      machine: 'mini',
    },
    quietProgress,
  );
  assert.deepEqual(result, { restarted: ['com.farmslot.gateway'], pending: [] });
  assert.ok(!ran.some((call) => call.cmd === 'bash'));
});

test('update reports a Layout 2 node under its own label and home', async (t) => {
  const launchd = fakeLaunchd(t);
  const { checkout, home } = await installedCheckout(t, launchd, 'prod', 7795);
  const label = 'com.farmslot.node.home-0123456789ab';
  nodeService(launchd, label, 'ws://127.0.0.1:7795', '/Volumes/farm/home');
  const ran: Ran = [];
  const result = await refreshProdRuntime(
    checkout.root,
    {
      run: (cmd, args, _cwd, env) => ran.push({ cmd, args, env }),
      capture: dryRun(() => label),
      host: launchd.host,
      home,
      machine: 'mini',
    },
    quietProgress,
  );
  assert.deepEqual(result.restarted, ['com.farmslot.gateway']);
  assert.ok(!ran.some((call) => call.cmd === 'bash'), 'never redeployed');
  assert.match(
    result.pending[0],
    /^com\.farmslot\.node\.home-0123456789ab redeploy deferred: .* --home '\/Volumes\/farm\/home'$/,
  );
});

test('update reports a node definition deploy-node.sh would not write back exactly', async (t) => {
  const launchd = fakeLaunchd(t);
  const { checkout, home } = await installedCheckout(t, launchd, 'prod', 7795);
  // A TLS endpoint: deploy-node.sh rebuilds every URL as ws://host:port.
  nodeService(launchd, 'com.farmslot.node', 'wss://127.0.0.1:7795');
  const ran: Ran = [];
  const result = await refreshProdRuntime(
    checkout.root,
    {
      run: (cmd, args) => ran.push({ cmd, args }),
      capture: dryRun(legacyLabel),
      host: launchd.host,
      home,
      machine: 'mini',
    },
    quietProgress,
  );
  assert.ok(!ran.some((call) => call.cmd === 'bash'), 'nothing redeployed');
  assert.deepEqual(result.pending, [
    'com.farmslot.node not redeployed: deploy-node.sh would write com.farmslot.node dialing ws://127.0.0.1:7795, not its installed com.farmslot.node dialing wss://127.0.0.1:7795',
  ]);
});

test('the printed redeploy command keeps a home with spaces and quotes as one argument', async (t) => {
  const launchd = fakeLaunchd(t);
  const { checkout, home } = await installedCheckout(t, launchd, 'prod', 7795);
  const nodeHome = "/Volumes/My Farm/it's home";
  nodeService(launchd, 'com.farmslot.node', 'ws://127.0.0.1:7795', nodeHome);
  const result = await refreshProdRuntime(
    checkout.root,
    {
      run: () => {},
      capture: dryRun(legacyLabel),
      host: launchd.host,
      home,
      machine: 'mini',
    },
    quietProgress,
  );
  const command = result.pending[0].split(' has no runs: ')[1];
  // The shell reads back exactly the arguments the automated deploy passes.
  const argv = execFileSync(
    'bash',
    ['-c', `set -- ${command.replace(/^GATEWAY_PORT=\d+ bash /, '')}; printf '%s\\n' "$@"`],
    {
      encoding: 'utf8',
    },
  );
  assert.deepEqual(argv.trimEnd().split('\n'), [
    path.join(checkout.root, 'scripts', 'deploy-node.sh'),
    'mini',
    '127.0.0.1',
    '--home',
    nodeHome,
  ]);
});

test('update leaves a stopped or absent gateway service alone', async (t) => {
  const checkout = fixtureCheckout(t);
  const launchd = fakeLaunchd(t);
  const deps = {
    capture: dryRun(legacyLabel),
    home: path.join(checkout.root, 'home'),
    machine: 'mini',
  };
  const result = await refreshProdRuntime(
    checkout.root,
    { ...deps, host: launchd.host, run: () => {} },
    quietProgress,
  );
  assert.deepEqual(result, { restarted: [], pending: [] });
  assert.deepEqual(lifecycle(launchd), []);

  const linux = fakeLaunchd(t, 'linux');
  // This clone is from before build-ui-atomic, so its UI is built by its own script.
  const ran: string[] = [];
  const onLinux = await refreshProdRuntime(
    checkout.root,
    { ...deps, host: linux.host, run: (cmd, args) => ran.push([cmd, ...args].join(' ')) },
    quietProgress,
  );
  assert.match(ran[0], /^node .*build-dist-atomic\.mjs /);
  assert.deepEqual(ran.slice(1), [`yarn ${UI_BUILD_ARGS.join(' ')}`]);
  assert.deepEqual(onLinux, { restarted: [], pending: [] });
  assert.deepEqual(linux.calls, []);
});

test('the UI build target is the Command Center UI workspace', async () => {
  assert.ok((await workspaceNames()).has(UI_BUILD_ARGS[1]));
});

test('install.sh hands farmslot up /dev/tty when piped from curl | bash', (t) => {
  const script = readFileSync(path.join(REPO_ROOT, 'install.sh'), 'utf-8');
  assert.match(
    script,
    /if \[ ! -t 0 \] && tty_available; then\s+FARMSLOT_WORKSPACE="\$WORKSPACE" "\$FARMSLOT_BIN" up <\/dev\/tty/,
  );

  // Run the real step_pair function under a controlling PTY with stdin attached to a pipe
  // (simulating `curl ... | bash`) and confirm `farmslot up` receives a live TTY on fd 0.
  const dir = mkdtempSync(path.join(tmpdir(), 'install-piped-tty-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const fakeBin = path.join(dir, 'farmslot');
  const marker = path.join(dir, 'stdin-tty.txt');
  writeFileSync(
    fakeBin,
    `#!/usr/bin/env bash
if [ "$1" = "up" ]; then
  if [ -t 0 ]; then printf 'tty\\n' > ${JSON.stringify(marker)}; else printf 'pipe\\n' > ${JSON.stringify(marker)}; fi
  exit 0
fi
exit 0
`,
    { mode: 0o755 },
  );
  // Extract helper functions without running main().
  const helperEnd = script.indexOf('\nmain()');
  assert.ok(helperEnd > 0);
  const harness = path.join(dir, 'harness.sh');
  writeFileSync(
    harness,
    `${script.slice(0, helperEnd)}
WORKSPACE=${JSON.stringify(dir)}
FARMSLOT_BIN=${JSON.stringify(fakeBin)}
FARMSLOT_PAIR=1
step_pair
`,
    { mode: 0o755 },
  );
  execFileSync(
    'python3',
    [
      '-c',
      `import os, pty, subprocess, sys
master, slave = pty.openpty()
def setup():
    os.setsid()
    import fcntl, termios
    fcntl.ioctl(slave, termios.TIOCSCTTY, 0)
    os.dup2(slave, 1)
    os.dup2(slave, 2)
p = subprocess.Popen(['bash', '-c', 'printf "" | bash "$1"', '_', sys.argv[1]], stdin=subprocess.DEVNULL, stdout=slave, stderr=slave, preexec_fn=setup, close_fds=True)
os.close(slave)
try:
    while True:
        try:
            if not os.read(master, 4096):
                break
        except OSError:
            break
finally:
    os.close(master)
sys.exit(p.wait())`,
      harness,
    ],
    { encoding: 'utf8', timeout: 10_000 },
  );
  assert.equal(readFileSync(marker, 'utf-8').trim(), 'tty');
});
