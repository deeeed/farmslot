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
  CLI_DEPENDENCY_BUILD_ARGS,
  PROD_RUNTIME_PACKAGES,
  refreshProdRuntime,
  UI_BUILD_ARGS,
} from './update.js';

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

/** A loaded node service whose deployed definition dials `gatewayUrl`. */
function nodeService(launchd: FakeLaunchd, label: string, gatewayUrl: string): void {
  launchd.nodeServices.push(label);
  writeFileSync(
    path.join(launchd.host.launchAgentsDir, `${label}.plist`),
    `<plist><dict><key>EnvironmentVariables</key><dict><key>GATEWAY_URL</key><string>${gatewayUrl}</string></dict></dict></plist>`,
  );
}

const lifecycle = (launchd: FakeLaunchd) =>
  launchd.calls.filter((call) => ['bootout', 'bootstrap', 'kickstart'].includes(call[0]));

test("update rebuilds the compiled gateway, node and UI, restarts this checkout's gateway and redeploys its idle node", async (t) => {
  const launchd = fakeLaunchd(t);
  const { checkout, home } = await installedCheckout(t, launchd, 'prod', 7795);
  nodeService(launchd, 'com.farmslot.node', 'ws://127.0.0.1:7795');
  launchd.calls.length = 0;
  const ran: Ran = [];
  const steps: string[] = [];
  const result = await refreshProdRuntime(
    checkout.root,
    {
      run: (cmd, args, _cwd, env) => ran.push({ cmd, args, env }),
      host: launchd.host,
      home,
      machine: 'mini',
      activeRuns: async (port) => (port === 7795 ? 0 : null),
    },
    { step: (label) => steps.push(label), info: () => {} },
  );
  // Atomic dist builds (a running gateway never sees dist/ missing), then the served UI.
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
    { cmd: 'yarn', args: [...UI_BUILD_ARGS], env: undefined },
  ]);
  assert.deepEqual([...PROD_RUNTIME_PACKAGES], ['@farmslot/gateway', '@farmslot/node']);
  assert.deepEqual(lifecycle(launchd), [
    ['bootout', 'gui/501/com.farmslot.gateway'],
    ['bootstrap', 'gui/501', path.join(launchd.host.launchAgentsDir, 'com.farmslot.gateway.plist')],
  ]);
  // The idle node is redeployed by its deployment owner, keeping the URL it dials.
  assert.deepEqual(ran[2], {
    cmd: 'bash',
    args: [path.join(checkout.root, 'scripts', 'deploy-node.sh'), 'mini', '127.0.0.1'],
    env: { GATEWAY_PORT: '7795' },
  });
  assert.deepEqual(result, {
    restarted: ['com.farmslot.gateway', 'com.farmslot.node'],
    pending: [],
  });
  assert.ok(steps.includes('com.farmslot.gateway restarted'));
  assert.ok(steps.includes('com.farmslot.node redeployed'));
});

test('update restarts only the gateway service installed from the updated checkout and home', async (t) => {
  const launchd = fakeLaunchd(t);
  const a = await installedCheckout(t, launchd, 'prod', 7777);
  const b = await installedCheckout(t, launchd, 'dev', 7801);
  const devPid = launchd.jobs.get('com.farmslot.gateway.dev')?.pid;
  launchd.calls.length = 0;
  const infos: string[] = [];
  const result = await refreshProdRuntime(
    a.checkout.root,
    { run: () => {}, host: launchd.host, home: a.home, machine: 'mini', activeRuns: async () => 0 },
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
    { run: () => {}, host: launchd.host, home: b.home, machine: 'mini', activeRuns: async () => 0 },
    quietProgress,
  );
  assert.deepEqual(elsewhere.restarted, []);
  assert.deepEqual(lifecycle(launchd), []);
});

test('update defers the node redeploy while runs are active or uncounted, and leaves a foreign node', async (t) => {
  const launchd = fakeLaunchd(t);
  const { checkout, home } = await installedCheckout(t, launchd, 'prod', 7795);
  nodeService(launchd, 'com.farmslot.node', 'ws://127.0.0.1:7795');
  nodeService(launchd, 'com.farmslot.node.dev', 'ws://127.0.0.1:7801');
  for (const [active, reason] of [
    [2, '2 active run(s) on :7795'],
    [null, 'active runs on :7795 could not be read'],
  ] as const) {
    const ran: Ran = [];
    const result = await refreshProdRuntime(
      checkout.root,
      {
        run: (cmd, args, _cwd, env) => ran.push({ cmd, args, env }),
        host: launchd.host,
        home,
        machine: 'mini',
        activeRuns: async () => active,
      },
      quietProgress,
    );
    assert.ok(!ran.some((call) => call.cmd === 'bash'), 'no redeploy');
    assert.deepEqual(result.restarted, ['com.farmslot.gateway']);
    // Only the node serving this checkout's gateway is pending; the dev node is not ours.
    assert.deepEqual(result.pending, [
      `com.farmslot.node redeploy deferred: ${reason}; apply it when they settle with: GATEWAY_PORT=7795 bash scripts/deploy-node.sh mini 127.0.0.1`,
    ]);
  }
});

test('update leaves a stopped or absent gateway service alone', async (t) => {
  const checkout = fixtureCheckout(t);
  const launchd = fakeLaunchd(t);
  const deps = {
    host: launchd.host,
    home: path.join(checkout.root, 'home'),
    machine: 'mini',
    activeRuns: async () => 0,
  };
  const result = await refreshProdRuntime(checkout.root, { ...deps, run: () => {} }, quietProgress);
  assert.deepEqual(result, { restarted: [], pending: [] });
  assert.deepEqual(lifecycle(launchd), []);

  const linux = fakeLaunchd(t, 'linux');
  const ran: string[] = [];
  const onLinux = await refreshProdRuntime(
    checkout.root,
    { ...deps, host: linux.host, run: (cmd) => ran.push(cmd) },
    quietProgress,
  );
  assert.deepEqual(ran, ['node', 'yarn']);
  assert.deepEqual(onLinux, { restarted: [], pending: [] });
  assert.deepEqual(linux.calls, []);
});

test('the UI build target is the Command Center UI workspace', async () => {
  assert.ok((await workspaceNames()).has(UI_BUILD_ARGS[1]));
});
