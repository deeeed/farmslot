import assert from 'node:assert/strict';
import { execFile, spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test, { after, before, describe } from 'node:test';
import { promisify } from 'node:util';

import { GatewayService } from '../gateway-service.js';
import { fakeLaunchd } from '../gateway-service.test-support.js';
import { fixtureCheckout } from '../prod-runtime.test-support.js';

import { reviewTeardownRoots, teardownReviewSessions } from './tmux-teardown.js';
import {
  buildUninstallPlan,
  executeUninstallPlan,
  REMOVE_PATH_RETRY_OPTIONS,
  runHistoryCount,
  shouldSweepCommand,
} from './uninstall.js';
import { workspaceAt, type WorkspaceState } from './workspace.js';

// Real tmux only on the test runner's private server (scripts/quality/run-tsx-tests.mjs):
// no $TMUX, and plain `tmux` (from the code under test) resolving to that socket.
const tmuxSandbox =
  !process.env.TMUX &&
  process.env.TMUX_TMPDIR &&
  process.env.FARMSLOT_TMUX_SANDBOX ===
    `${process.env.TMUX_TMPDIR}/tmux-${process.getuid?.() ?? 0}/default`
    ? process.env.FARMSLOT_TMUX_SANDBOX
    : null;

const execFileAsync = promisify(execFile);
const delay = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

function pgrepAvailable(): boolean {
  return spawnSync('pgrep', ['-f', 'farmslot-uninstall-nonexistent-pattern']).error === undefined;
}

/** The process sweep is the only guard on the sweep code path, so it must actually run in CI.
 *  Locally, skip when pgrep is missing; in CI (macOS, ships pgrep) a missing pgrep is a real
 *  regression in the runner image — fail loudly rather than silently skip the coverage. */
function requirePgrep(t: { skip: (reason: string) => void }): boolean {
  if (pgrepAvailable()) return true;
  if (process.env.CI) {
    assert.fail('pgrep must be available in CI to exercise the workspace process sweep');
  }
  t.skip('pgrep is not available');
  return false;
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Real tmux is required for the teardown tests below — mirrors the skip pattern used by
 *  services/node/src/commands/tmux.test.ts for machines/CI without tmux installed. */
async function tmuxAvailable(): Promise<boolean> {
  if (!tmuxSandbox) return false;
  try {
    await execFileAsync('tmux', ['-S', tmuxSandbox!, '-V'], { timeout: 2000 });
    return true;
  } catch {
    return false;
  }
}

/** Exact-match check, mirroring killTmuxSession's `=` prefix — a plain (unprefixed) `-t`
 *  would itself prefix-match, which is exactly the ambiguity these tests are guarding against. */
function hasTmuxSession(session: string): boolean {
  return spawnSync('tmux', ['-S', tmuxSandbox!, 'has-session', '-t', `=${session}`]).status === 0;
}

const KEEP = { history: 'keep', home: 'keep', dryRun: false } as const;

function baseState(overrides: Partial<WorkspaceState> = {}): WorkspaceState {
  return {
    schema_version: 1,
    source: { mode: 'git', url: 'x' },
    machine: 'test',
    pool_file: 'pool/test.json',
    packs: {},
    pool_migrations: { applied: [] },
    ...overrides,
  };
}

test('refuses to uninstall an unsafe root', () => {
  assert.throws(() => buildUninstallPlan(workspaceAt('/'), baseState(), KEEP), /unsafe path/);
  assert.throws(
    () => buildUninstallPlan(workspaceAt(process.env.HOME ?? '/home/x'), baseState(), KEEP),
    /unsafe path/,
  );
});

test('home falls back to FARMSLOT_HOME when state has no home_dir', () => {
  const root = mkdtempSync(join(tmpdir(), 'fs-uninstall-'));
  try {
    const plan = buildUninstallPlan(workspaceAt(root), baseState(), {
      ...KEEP,
      home: 'keep',
    });
    // No home_dir in state → resolver default (not asserting exact path, just that it resolved).
    assert.ok(plan.homeDir.length > 0);
    assert.equal(plan.symlink, null); // no bin_dir → nothing owned
    assert.deepEqual(plan.installDirs, [join(root, 'farmslot'), join(root, 'repos')]);
    assert.equal(plan.runsDir, join(root, 'runs'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('only a symlink resolving into the workspace is owned', () => {
  const root = mkdtempSync(join(tmpdir(), 'fs-uninstall-'));
  const binDir = join(root, 'bin');
  mkdirSync(binDir, { recursive: true });
  const cliTarget = join(root, 'farmslot', 'packages', 'cli', 'bin', 'farmslot.mjs');
  mkdirSync(join(root, 'farmslot', 'packages', 'cli', 'bin'), { recursive: true });
  writeFileSync(cliTarget, '#!/usr/bin/env node\n');
  try {
    // Symlink into the workspace → owned.
    const ownLink = join(binDir, 'farmslot');
    symlinkSync(cliTarget, ownLink);
    const owned = buildUninstallPlan(workspaceAt(root), baseState({ bin_dir: binDir }), KEEP);
    assert.equal(owned.symlink, ownLink);

    // Symlink pointing OUTSIDE the workspace → not ours, left alone.
    const foreignDir = mkdtempSync(join(tmpdir(), 'fs-foreign-'));
    const foreignTarget = join(foreignDir, 'other-farmslot');
    writeFileSync(foreignTarget, 'x');
    rmSync(ownLink);
    symlinkSync(foreignTarget, ownLink);
    const foreign = buildUninstallPlan(workspaceAt(root), baseState({ bin_dir: binDir }), KEEP);
    assert.equal(foreign.symlink, null);
    rmSync(foreignDir, { recursive: true, force: true });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('dispositions and backup paths pass through to the plan', () => {
  const root = mkdtempSync(join(tmpdir(), 'fs-uninstall-'));
  const homeDir = join(tmpdir(), `fs-home-${root.slice(-8)}`); // disjoint from the workspace
  try {
    const plan = buildUninstallPlan(workspaceAt(root), baseState({ home_dir: homeDir }), {
      history: 'backup',
      home: 'delete',
      historyBackupPath: '/tmp/runs.tgz',
      homeBackupPath: undefined,
      dryRun: true,
    });
    assert.equal(plan.history, 'backup');
    assert.equal(plan.historyBackupPath, '/tmp/runs.tgz');
    assert.equal(plan.home, 'delete');
    assert.equal(plan.homeDir, homeDir);
    assert.equal(plan.dryRun, true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('rejects a non-absolute or ancestor home dir', () => {
  const root = mkdtempSync(join(tmpdir(), 'fs-uninstall-'));
  try {
    assert.throws(
      () => buildUninstallPlan(workspaceAt(root), baseState({ home_dir: 'relative/home' }), KEEP),
      /unsafe path/,
    );
    // A home dir that contains the workspace (ancestor) — or sits inside it (mirror) —
    // overlaps and is refused in either direction.
    assert.throws(
      () =>
        buildUninstallPlan(workspaceAt(root), baseState({ home_dir: resolve(root, '..') }), {
          ...KEEP,
          home: 'delete',
        }),
      /overlaps the workspace/,
    );
    assert.throws(
      () =>
        buildUninstallPlan(workspaceAt(root), baseState({ home_dir: join(root, 'repos', 'x') }), {
          ...KEEP,
          home: 'keep',
        }),
      /overlaps the workspace/,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('rejects a backup path inside a directory being removed', () => {
  const root = mkdtempSync(join(tmpdir(), 'fs-uninstall-'));
  try {
    assert.throws(
      () =>
        buildUninstallPlan(workspaceAt(root), baseState(), {
          history: 'backup',
          home: 'keep',
          historyBackupPath: join(root, 'runs', 'backup.tgz'), // inside runs → destroyed with it
          dryRun: false,
        }),
      /inside a removed path/,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('canonical containment catches a symlinked home ancestor', () => {
  const real = mkdtempSync(join(tmpdir(), 'fs-real-'));
  const wsRoot = join(real, 'ws');
  mkdirSync(wsRoot, { recursive: true });
  const link = join(tmpdir(), `fs-link-${process.pid}-${real.slice(-8)}`);
  symlinkSync(real, link); // link -> real, and real contains wsRoot
  try {
    // home_dir reaches the workspace's real ancestor via a symlink — a lexical check
    // would miss it; the canonical guard must still refuse.
    assert.throws(
      () =>
        buildUninstallPlan(workspaceAt(wsRoot), baseState({ home_dir: link }), {
          ...KEEP,
          home: 'delete',
        }),
      /overlaps the workspace/,
    );
  } finally {
    rmSync(link, { force: true });
    rmSync(real, { recursive: true, force: true });
  }
});

test('a workspace symlinked to $HOME is still rejected', () => {
  const home = process.env.HOME;
  if (!home) return;
  const link = join(tmpdir(), `fs-wslink-${process.pid}`);
  symlinkSync(home, link); // link -> $HOME; a lexical guard would miss it
  try {
    assert.throws(() => buildUninstallPlan(workspaceAt(link), baseState(), KEEP), /unsafe path/);
  } finally {
    rmSync(link, { force: true });
  }
});

test('executeUninstallPlan removes install artifacts and skips stop when no pidfiles', async () => {
  const root = mkdtempSync(join(tmpdir(), 'fs-uninstall-exec-'));
  const homeDir = join(tmpdir(), `fs-home-exec-${root.slice(-8)}`);
  mkdirSync(join(root, 'farmslot'), { recursive: true });
  mkdirSync(join(root, 'repos'), { recursive: true });
  mkdirSync(homeDir, { recursive: true });
  writeFileSync(join(root, 'state.json'), '{}');
  try {
    const plan = buildUninstallPlan(workspaceAt(root), baseState({ home_dir: homeDir }), {
      history: 'keep',
      home: 'delete',
      dryRun: false,
    });
    const steps: string[] = [];
    await executeUninstallPlan(plan, { step: (label) => steps.push(label) });
    assert.ok(!existsSync(join(root, 'farmslot')), 'farmslot dir removed');
    assert.ok(!existsSync(homeDir), 'home dir removed');
    // No pidfiles present → the stop step is a no-op (no "stopped …" step emitted).
    assert.ok(!steps.some((s) => s.startsWith('stopped ')));
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(homeDir, { recursive: true, force: true });
  }
});

test('uninstall unloads the gateway LaunchAgent of its own clone before removing it, and no other', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'fs-uninstall-svc-'));
  const homeDir = join(tmpdir(), `fs-home-svc-${root.slice(-8)}`);
  t.after(() => {
    rmSync(root, { recursive: true, force: true });
    rmSync(homeDir, { recursive: true, force: true });
  });
  mkdirSync(join(root, 'farmslot'), { recursive: true });
  mkdirSync(homeDir, { recursive: true });
  writeFileSync(join(root, 'state.json'), '{}');
  const launchd = fakeLaunchd(t);
  // A built gateway inside the workspace clone (prod), and one from another checkout (dev).
  const other = fixtureCheckout(t);
  other.build('gateway');
  const own = join(root, 'farmslot');
  for (const relative of ['services/gateway/package.json', 'services/gateway/src/index.ts'])
    mkdirSync(join(own, relative, '..'), { recursive: true });
  writeFileSync(
    join(own, 'services/gateway/package.json'),
    readFileSync(join(other.root, 'services/gateway/package.json')),
  );
  writeFileSync(join(own, 'services/gateway/src/index.ts'), "export const service = 'gateway';\n");
  mkdirSync(join(own, 'services/gateway/dist'), { recursive: true });
  for (const file of ['index.js', '.build-hash'])
    writeFileSync(
      join(own, 'services/gateway/dist', file),
      readFileSync(join(other.root, 'services/gateway/dist', file)),
    );
  const otherHome = join(other.root, 'other-home');
  mkdirSync(otherHome, { recursive: true });
  const install = (instance: 'prod' | 'dev', checkout: string, home: string, port: number) =>
    new GatewayService(launchd.host, instance, home).install({
      instance,
      root: checkout,
      home,
      port,
      host: '0.0.0.0',
      nodeBinary: process.execPath,
    });
  await install('prod', own, homeDir, 7777);
  await install('dev', other.root, otherHome, 7801);
  const steps: string[] = [];
  const plan = buildUninstallPlan(workspaceAt(root), baseState({ home_dir: homeDir }), {
    history: 'keep',
    home: 'delete',
    dryRun: false,
  });
  await executeUninstallPlan(plan, { step: (label) => steps.push(label) }, launchd.host);
  assert.ok(steps.includes('unloaded com.farmslot.gateway'));
  assert.equal(launchd.jobs.get('com.farmslot.gateway')?.loaded, false);
  assert.ok(!existsSync(join(launchd.host.launchAgentsDir, 'com.farmslot.gateway.plist')));
  // The other checkout's service keeps running.
  assert.equal(launchd.jobs.get('com.farmslot.gateway.dev')?.loaded, true);
  assert.ok(existsSync(join(launchd.host.launchAgentsDir, 'com.farmslot.gateway.dev.plist')));
  assert.ok(!existsSync(own), 'clone removed');
});

test('uninstall removes nothing while its own gateway service cannot be unloaded', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'fs-uninstall-held-'));
  const homeDir = join(tmpdir(), `fs-home-held-${root.slice(-8)}`);
  t.after(() => {
    rmSync(root, { recursive: true, force: true });
    rmSync(homeDir, { recursive: true, force: true });
  });
  mkdirSync(homeDir, { recursive: true });
  writeFileSync(join(root, 'state.json'), '{}');
  const built = fixtureCheckout(t);
  built.build('gateway');
  const own = join(root, 'farmslot');
  cpSync(built.root, own, { recursive: true });
  const launchd = fakeLaunchd(t);
  const service = new GatewayService(launchd.host, 'prod', homeDir);
  await service.install({
    instance: 'prod',
    root: own,
    home: homeDir,
    port: 7777,
    host: '0.0.0.0',
    nodeBinary: process.execPath,
  });
  launchd.bootoutRefusals = 1;
  const steps: string[] = [];
  const plan = buildUninstallPlan(workspaceAt(root), baseState({ home_dir: homeDir }), {
    history: 'keep',
    home: 'delete',
    dryRun: false,
  });
  const result = await executeUninstallPlan(plan, { step: (s) => steps.push(s) }, launchd.host);
  assert.ok(
    steps.some((s) => /could not be unloaded: launchctl bootout .*nothing was removed/.test(s)),
  );
  assert.deepEqual(
    result.leftovers.map((left) => left.path),
    [plan.workspaceRoot, plan.homeDir],
  );
  assert.ok(existsSync(own) && existsSync(homeDir) && existsSync(join(root, 'state.json')));
  assert.equal(launchd.jobs.get('com.farmslot.gateway')?.loaded, true);
});

test('uninstall refuses to delete or back up a home still used by a gateway in another checkout', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'fs-uninstall-ext-gw-'));
  const other = mkdtempSync(join(tmpdir(), 'fs-uninstall-other-checkout-'));
  const homeDir = mkdtempSync(join(tmpdir(), 'fs-uninstall-ext-home-'));
  t.after(() => {
    rmSync(root, { recursive: true, force: true });
    rmSync(other, { recursive: true, force: true });
    rmSync(homeDir, { recursive: true, force: true });
  });
  mkdirSync(join(root, 'farmslot'), { recursive: true });
  writeFileSync(join(root, 'state.json'), '{}');
  const built = fixtureCheckout(t);
  built.build('gateway');
  cpSync(built.root, other, { recursive: true });
  const launchd = fakeLaunchd(t);
  const service = new GatewayService(launchd.host, 'prod', homeDir);
  await service.install({
    instance: 'prod',
    root: other,
    home: homeDir,
    port: 7777,
    host: '127.0.0.1',
    nodeBinary: process.execPath,
  });
  const steps: string[] = [];
  const plan = buildUninstallPlan(workspaceAt(root), baseState({ home_dir: homeDir }), {
    history: 'keep',
    home: 'delete',
    dryRun: false,
  });
  const result = await executeUninstallPlan(plan, { step: (s) => steps.push(s) }, launchd.host);
  assert.ok(steps.some((s) => /refusing to delete .* still uses /.test(s)));
  assert.equal(existsSync(homeDir), true);
  assert.equal(existsSync(join(root, 'farmslot')), true);
  assert.equal(result.leftovers.length > 0, true);

  // Also refuse when the external gateway's home is nested beneath the home being deleted.
  await service.uninstall();
  const nestedHome = join(homeDir, 'nested-profile');
  mkdirSync(nestedHome, { recursive: true });
  await new GatewayService(launchd.host, 'dev', nestedHome).install({
    instance: 'dev',
    root: other,
    home: nestedHome,
    port: 7778,
    host: '127.0.0.1',
    nodeBinary: process.execPath,
  });
  const nestedSteps: string[] = [];
  const nestedResult = await executeUninstallPlan(
    plan,
    { step: (s) => nestedSteps.push(s) },
    launchd.host,
  );
  assert.ok(nestedSteps.some((s) => /refusing to delete .* still uses /.test(s)));
  assert.equal(existsSync(homeDir), true);
  assert.equal(nestedResult.leftovers.length > 0, true);
});

/** A workspace whose gateway kept one run record and one task folder inside the clone. */
function workspaceWithHistory(prefix: string) {
  const root = mkdtempSync(join(tmpdir(), prefix));
  const homeDir = join(tmpdir(), `fs-home-${root.slice(-8)}`);
  const clone = join(root, 'farmslot');
  mkdirSync(join(clone, '.runs'), { recursive: true });
  writeFileSync(join(clone, '.runs', 'run-1.json'), '{"id":"run-1"}');
  mkdirSync(join(clone, '.runs', 'quarantine'));
  mkdirSync(join(clone, 'projects', 'app', 'tasks', 'feat', 't-1'), { recursive: true });
  writeFileSync(join(clone, 'projects', 'app', 'tasks', 'feat', 't-1', 'TASK.md'), '# task');
  mkdirSync(join(clone, 'projects', 'no-runs'), { recursive: true });
  // A linked project dir is not removed with the clone, so its tasks are never moved.
  const linked = `${root}-linked-project`;
  mkdirSync(join(linked, 'tasks'), { recursive: true });
  symlinkSync(linked, join(clone, 'projects', 'linked'));
  mkdirSync(join(root, 'repos'), { recursive: true });
  mkdirSync(homeDir, { recursive: true });
  writeFileSync(join(root, 'state.json'), '{}');
  const cleanup = () => {
    rmSync(root, { recursive: true, force: true });
    rmSync(homeDir, { recursive: true, force: true });
    rmSync(linked, { recursive: true, force: true });
  };
  return { root, homeDir, clone, cleanup };
}

test('keeping history moves the gateway run records and task folders out of the clone', async (t) => {
  const { root, homeDir, clone, cleanup } = workspaceWithHistory('fs-uninstall-keep-');
  t.after(cleanup);
  const ws = workspaceAt(root);
  assert.equal(runHistoryCount(ws), 1);
  const plan = buildUninstallPlan(ws, baseState({ home_dir: homeDir }), KEEP);
  assert.deepEqual(
    plan.historySources.map(({ from }) => from),
    [join(clone, '.runs'), join(clone, 'projects', 'app', 'tasks')],
  );

  const { leftovers } = await executeUninstallPlan(plan, { step: () => {} });

  assert.deepEqual(leftovers, []);
  assert.equal(existsSync(clone), false);
  const [kept] = readdirSync(ws.runsDir);
  assert.match(kept ?? '', /^uninstalled-/);
  assert.equal(
    readFileSync(join(ws.runsDir, kept!, 'runs', 'run-1.json'), 'utf8'),
    '{"id":"run-1"}',
  );
  assert.equal(
    readFileSync(
      join(ws.runsDir, kept!, 'projects', 'app', 'tasks', 'feat', 't-1', 'TASK.md'),
      'utf8',
    ),
    '# task',
  );
});

test('backing up history archives the gateway run records and task folders', async (t) => {
  const { root, homeDir, clone, cleanup } = workspaceWithHistory('fs-uninstall-backup-');
  const archive = join(tmpdir(), `fs-history-${root.slice(-8)}.tgz`);
  t.after(() => {
    cleanup();
    rmSync(archive, { force: true });
  });
  const plan = buildUninstallPlan(workspaceAt(root), baseState({ home_dir: homeDir }), {
    ...KEEP,
    history: 'backup',
    historyBackupPath: archive,
  });

  await executeUninstallPlan(plan, { step: () => {} });

  assert.equal(existsSync(clone), false);
  assert.equal(existsSync(join(root, 'runs')), false);
  const listed = spawnSync('tar', ['-tzf', archive], { encoding: 'utf8' }).stdout;
  assert.match(listed, /runs\/uninstalled-[^/]+\/runs\/run-1\.json/);
  assert.match(listed, /runs\/uninstalled-[^/]+\/projects\/app\/tasks\/feat\/t-1\/TASK\.md/);
});

test('a history move that fails keeps the clone instead of deleting its history', async (t) => {
  const { root, homeDir, clone, cleanup } = workspaceWithHistory('fs-uninstall-stranded-');
  t.after(cleanup);
  // A file where the runs dir belongs makes every move fail.
  writeFileSync(join(root, 'runs'), 'not a directory');
  const plan = buildUninstallPlan(workspaceAt(root), baseState({ home_dir: homeDir }), KEEP);

  const { stranded } = await executeUninstallPlan(plan, { step: () => {} });

  assert.deepEqual(
    stranded.map(({ from }) => from),
    plan.historySources.map(({ from }) => from),
  );
  assert.equal(readFileSync(join(clone, '.runs', 'run-1.json'), 'utf8'), '{"id":"run-1"}');
  // The install stays so the operator can move the history by hand and re-run uninstall.
  assert.equal(existsSync(join(root, 'state.json')), true);
  assert.equal(existsSync(join(root, 'repos')), true);
});

test('purge keeps history the operator chose to keep', async (t) => {
  const { root, homeDir, clone, cleanup } = workspaceWithHistory('fs-uninstall-purge-keep-');
  t.after(cleanup);
  writeFileSync(join(root, '.install-log'), 'not created by farmslot');
  const ws = workspaceAt(root);
  const plan = buildUninstallPlan(ws, baseState({ home_dir: homeDir }), { ...KEEP, purge: true });

  await executeUninstallPlan(plan, { step: () => {} });

  assert.deepEqual(readdirSync(root), ['runs']);
  const [kept] = readdirSync(ws.runsDir);
  assert.equal(
    readFileSync(join(ws.runsDir, kept!, 'runs', 'run-1.json'), 'utf8'),
    '{"id":"run-1"}',
  );
  assert.equal(existsSync(clone), false);
});

test('a failed history backup under purge keeps the history and state for a re-run', async (t) => {
  const { root, homeDir, clone, cleanup } = workspaceWithHistory('fs-uninstall-purge-backup-');
  // The PATH link install.sh makes points into the clone.
  const binDir = `${root}-bin`;
  t.after(() => {
    cleanup();
    rmSync(binDir, { recursive: true, force: true });
  });
  mkdirSync(join(clone, 'packages', 'cli', 'bin'), { recursive: true });
  writeFileSync(join(clone, 'packages', 'cli', 'bin', 'farmslot.mjs'), '');
  mkdirSync(binDir);
  const link = join(binDir, 'farmslot');
  symlinkSync(join(clone, 'packages', 'cli', 'bin', 'farmslot.mjs'), link);
  const ws = workspaceAt(root);
  // tar cannot write into a directory that does not exist.
  const archive = join(tmpdir(), `fs-missing-${root.slice(-8)}`, 'history.tgz');
  const plan = buildUninstallPlan(ws, baseState({ home_dir: homeDir, bin_dir: binDir }), {
    ...KEEP,
    history: 'backup',
    historyBackupPath: archive,
    purge: true,
  });

  const { historyHeldAt } = await executeUninstallPlan(plan, { step: () => {} });

  assert.equal(historyHeldAt, ws.runsDir);
  const [kept] = readdirSync(ws.runsDir);
  assert.equal(
    readFileSync(join(ws.runsDir, kept!, 'runs', 'run-1.json'), 'utf8'),
    '{"id":"run-1"}',
  );
  assert.equal(existsSync(join(root, 'state.json')), true);
  // The re-run the advice names still resolves through the kept link.
  assert.equal(existsSync(link), true);
  assert.equal(existsSync(archive), false);
});

test('a backup that fails partway leaves no archive and holds the history', async (t) => {
  const { root, homeDir, clone, cleanup } = workspaceWithHistory('fs-uninstall-partial-');
  const archiveDir = mkdtempSync(join(tmpdir(), 'fs-partial-archive-'));
  t.after(() => {
    cleanup();
    rmSync(archiveDir, { recursive: true, force: true });
  });
  // tar writes the archive, then fails on a run record it cannot read.
  const unreadable = join(clone, '.runs', 'run-2.json');
  writeFileSync(unreadable, '{"id":"run-2"}');
  chmodSync(unreadable, 0o000);
  const archive = join(archiveDir, 'history.tgz');
  const ws = workspaceAt(root);
  const plan = buildUninstallPlan(ws, baseState({ home_dir: homeDir }), {
    ...KEEP,
    history: 'backup',
    historyBackupPath: archive,
  });

  const { historyHeldAt } = await executeUninstallPlan(plan, { step: () => {} });

  assert.equal(existsSync(archive), false);
  assert.equal(historyHeldAt, ws.runsDir);
  assert.equal(existsSync(join(root, 'state.json')), true);
});

test('deleting history moves nothing and removes it with the clone', async (t) => {
  const { root, homeDir, clone, cleanup } = workspaceWithHistory('fs-uninstall-delete-');
  t.after(cleanup);
  const plan = buildUninstallPlan(workspaceAt(root), baseState({ home_dir: homeDir }), {
    ...KEEP,
    history: 'delete',
  });
  const steps: string[] = [];

  await executeUninstallPlan(plan, { step: (label) => steps.push(label) });

  assert.equal(existsSync(clone), false);
  assert.equal(existsSync(join(root, 'runs')), false);
  assert.ok(!steps.some((step) => step.startsWith('moved ')));
});

test('rejects a backup path that already exists (no overwrite)', () => {
  const root = mkdtempSync(join(tmpdir(), 'fs-uninstall-'));
  const dest = join(tmpdir(), `fs-existing-backup-${process.pid}.tgz`);
  writeFileSync(dest, 'important');
  try {
    assert.throws(
      () =>
        buildUninstallPlan(workspaceAt(root), baseState(), {
          history: 'backup',
          home: 'keep',
          historyBackupPath: dest, // exists, outside the workspace → overwrite refused
          dryRun: false,
        }),
      /already exists/,
    );
  } finally {
    rmSync(dest, { force: true });
    rmSync(root, { recursive: true, force: true });
  }
});

test('executeUninstallPlan kills each slot session before repos are removed, and never kill-server', async (t) => {
  if (!(await tmuxAvailable())) {
    t.skip('tmux is not installed');
    return;
  }

  const root = mkdtempSync(join(tmpdir(), 'fs-uninstall-tmux-'));
  const homeDir = join(tmpdir(), `fs-home-tmux-${root.slice(-8)}`);
  const targetSession = `farmslot_uninstall_target_${process.pid}`;
  // Simulates ANOTHER install's session on the same shared tmux server — this workspace's
  // pool never references it, so it must survive. If teardown ever used kill-server instead
  // of a scoped kill-session, this would be the session that catches the regression.
  const otherSession = `farmslot_uninstall_other_${process.pid}`;
  // A dead pool session name that is also a PREFIX of a live, unreferenced session. Without
  // an exact-match `-t =<session>`, `tmux kill-session -t <session>` falls back to prefix
  // matching when no exact session exists — so killing this dead entry would otherwise take
  // out `collisionSession` too (e.g. a dev pool's `mm` killing a live `mm-1`/`mmprod-1`).
  const deadSession = `farmslot_uninstall_dead_${process.pid}`;
  const collisionSession = `${deadSession}_suffix`;
  // A verified review worker of this install: the stop phase must take it down too.
  const reviewSession = `farmslot_uninstall_review_${process.pid}`;

  mkdirSync(join(root, 'farmslot', 'pool'), { recursive: true });
  mkdirSync(join(root, 'repos'), { recursive: true });
  mkdirSync(homeDir, { recursive: true });
  writeFileSync(join(root, 'state.json'), '{}');
  writeFileSync(
    join(root, 'farmslot', 'pool', 'test.json'),
    JSON.stringify({
      schema_version: 1,
      machine: 'test',
      host: 'localhost',
      ssh_user: 'test',
      slots: [
        { id: 'slot-1', repo: join(root, 'repos', 'slot-1'), session: targetSession },
        // A slot session that was never actually started — teardown must not fail on it,
        // and (see collisionSession below) must not prefix-match a live unrelated session.
        { id: 'slot-2', repo: join(root, 'repos', 'slot-2'), session: deadSession },
      ],
    }),
  );

  await execFileAsync('tmux', [
    '-S',
    tmuxSandbox!,
    'new-session',
    '-d',
    '-s',
    targetSession,
    '-c',
    root,
    'bash',
  ]);
  await execFileAsync('tmux', [
    '-S',
    tmuxSandbox!,
    'new-session',
    '-d',
    '-s',
    otherSession,
    '-c',
    root,
    'bash',
  ]);
  await execFileAsync('tmux', [
    '-S',
    tmuxSandbox!,
    'new-session',
    '-d',
    '-s',
    collisionSession,
    '-c',
    root,
    'bash',
  ]);

  await execFileAsync('tmux', [
    '-S',
    tmuxSandbox!,
    'new-session',
    '-d',
    '-s',
    reviewSession,
    '-c',
    reviewWorkspace(homeDir, `ws-wired-${process.pid}`, reviewSession),
    'bash',
    ';',
    'set-option',
    '-t',
    reviewSession,
    '@farmslot-review-workspace',
    `ws-wired-${process.pid}`,
  ]);

  try {
    const plan = buildUninstallPlan(workspaceAt(root), baseState({ home_dir: homeDir }), {
      history: 'keep',
      home: 'delete',
      dryRun: false,
    });
    const steps: string[] = [];
    await executeUninstallPlan(plan, { step: (label) => steps.push(label) });

    assert.ok(steps.includes(`stopped tmux session ${targetSession}`));
    assert.ok(!hasTmuxSession(targetSession), 'this workspace’s slot session was killed');
    assert.ok(!hasTmuxSession(reviewSession), 'the verified review session was stopped too');
    assert.ok(hasTmuxSession(otherSession), 'an unrelated session must survive (no kill-server)');
    assert.ok(
      hasTmuxSession(collisionSession),
      'a live session sharing a dead pool session name as a prefix must survive (exact match, no prefix kill)',
    );
    assert.ok(!existsSync(join(root, 'repos')), 'repos removed once its session stopped writing');
  } finally {
    spawnSync('tmux', ['-S', tmuxSandbox!, 'kill-session', '-t', `=${otherSession}`]);
    spawnSync('tmux', ['-S', tmuxSandbox!, 'kill-session', '-t', `=${reviewSession}`]);
    spawnSync('tmux', ['-S', tmuxSandbox!, 'kill-session', '-t', `=${collisionSession}`]);
    rmSync(root, { recursive: true, force: true });
    rmSync(homeDir, { recursive: true, force: true });
  }
});

/** A review workspace as the gateway lays it out (`<home>/review-workspaces/<owner>/runs/<id>`)
 *  with the launch record the review launcher writes; returns the session cwd (`source`). */
function reviewWorkspace(home: string, workspaceId: string, recordSession: string): string {
  const dir = join(home, 'review-workspaces', 'owner', 'runs', workspaceId);
  mkdirSync(join(dir, 'source'), { recursive: true });
  mkdirSync(join(dir, 'task'));
  writeFileSync(
    join(dir, 'task', '.terminal-launch.json'),
    JSON.stringify({ workspaceId, session: recordSession }),
  );
  return join(dir, 'source');
}

/** Real review-like tmux sessions on the private server, killed again after the test. */
function reviewSessions(t: { after: (fn: () => void) => void }) {
  const started: string[] = [];
  t.after(() => {
    for (const s of started) spawnSync('tmux', ['-S', tmuxSandbox!, 'kill-session', '-t', `=${s}`]);
  });
  return async (session: string, cwd: string, tag?: string, run?: string): Promise<void> => {
    started.push(session);
    await execFileAsync('tmux', [
      '-S',
      tmuxSandbox!,
      'new-session',
      '-d',
      '-s',
      session,
      '-c',
      cwd,
      'bash',
      ...(tag ? [';', 'set-option', '-t', session, '@farmslot-review-workspace', tag] : []),
      ...(run ? [';', 'set-option', '-t', session, '@farmslot-review-run', run] : []),
    ]);
  };
}

/** Start a worktree shell as workspace-terminal.ts names it (round 1, or continuation with the
 *  run hash) over a workspace whose task handoff names `attempt`, or, with `pre`, a workspace
 *  still before its handoff (allocation identity and optional transfer receipt only). */
async function startShell(
  start: ReturnType<typeof reviewSessions>,
  home: string,
  key: string,
  opts: {
    attempt?: string;
    continuation?: boolean;
    wrongHash?: boolean;
    pre?: { identity?: { workspaceId?: string; runId?: string }; transfer?: boolean };
  } = {},
): Promise<string> {
  const [id, run] = [`ws-${key}-${process.pid}`, `run-${key}-${process.pid}`];
  const hash = createHash('sha256').update(run).digest('hex').slice(0, 12);
  const suffix = opts.wrongHash ? '-000000000000' : opts.continuation ? `-${hash}` : '';
  const dir = join(home, 'review-workspaces', 'owner', 'runs', id);
  const task = opts.continuation ? join(dir, 'tasks', run) : join(dir, 'task');
  mkdirSync(join(dir, 'source'), { recursive: true });
  const to = { workspaceId: id, runId: run };
  if (opts.pre) {
    writeFileSync(join(dir, 'identity.json'), JSON.stringify({ ...to, ...opts.pre.identity }));
    if (opts.pre.transfer)
      writeFileSync(join(dir, 'transfer.json'), JSON.stringify({ from: {}, to }));
  } else {
    mkdirSync(join(task, 'inputs'), { recursive: true });
    writeFileSync(
      join(task, 'inputs', 'handoff.json'),
      JSON.stringify({ attemptId: opts.attempt ?? run }),
    );
  }
  await start(`review-shell-${id}${suffix}`, join(dir, 'source'), id, run);
  return `review-shell-${id}${suffix}`;
}

/** The plan of an owned purge: state.json recorded `home` and it is deleted. */
function ownedPlan(root: string, home: string) {
  const opts = { history: 'delete', home: 'delete', dryRun: false, purge: true } as const;
  return buildUninstallPlan(workspaceAt(root), baseState({ home_dir: home }), opts);
}

function uninstallRoot(t: { after: (fn: () => void) => void }, prefix: string) {
  const root = mkdtempSync(join(tmpdir(), prefix));
  mkdirSync(join(root, 'farmslot', 'pool'), { recursive: true });
  writeFileSync(join(root, 'state.json'), '{}');
  const home = mkdtempSync(join(tmpdir(), `${prefix}home-`));
  t.after(() => {
    rmSync(root, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  });
  return { root, home };
}

describe('review worker teardown', () => {
  // One idle session keeps the private tmux server up across these tests, so none of them pays
  // the server start (seconds on a loaded host) inside its own timing.
  const keepalive = `farmslot_review_keepalive_${process.pid}`;
  before(async () => {
    if (await tmuxAvailable())
      await execFileAsync('tmux', [
        '-S',
        tmuxSandbox!,
        'new-session',
        '-d',
        '-s',
        keepalive,
        'bash',
      ]);
  });
  after(() => {
    if (tmuxSandbox) spawnSync('tmux', ['-S', tmuxSandbox, 'kill-session', '-t', `=${keepalive}`]);
  });

  test('uninstall without recorded state never stops review sessions under the fallback home', async (t) => {
    if (!(await tmuxAvailable())) return t.skip('tmux is not installed');
    const { root, home } = uninstallRoot(t, 'fs-uninstall-fallback-');
    const start = reviewSessions(t);
    const foreign = `review-fallback-${process.pid}`;
    await start(
      foreign,
      reviewWorkspace(home, `ws-fallback-${process.pid}`, foreign),
      `ws-fallback-${process.pid}`,
    );
    const shell = await startShell(start, home, 'fallback-shell');
    const preShell = await startShell(start, home, 'fallback-pre', { pre: {} });
    const savedHome = process.env.FARMSLOT_HOME;
    process.env.FARMSLOT_HOME = home;
    t.after(() => {
      if (savedHome === undefined) delete process.env.FARMSLOT_HOME;
      else process.env.FARMSLOT_HOME = savedHome;
    });

    // --force with missing state: the home is the ambient FARMSLOT_HOME, not one this install recorded.
    const plan = buildUninstallPlan(workspaceAt(root), null, {
      history: 'delete',
      home: 'delete',
      dryRun: false,
      purge: true,
    });
    assert.equal(plan.homeDir, home);
    assert.deepEqual(reviewTeardownRoots(plan), [plan.workspaceRoot]);
    teardownReviewSessions(reviewTeardownRoots(plan), { step: () => {} });
    assert.ok(
      hasTmuxSession(foreign),
      'a review session under an unverified fallback home survives',
    );
    assert.ok(hasTmuxSession(shell) && hasTmuxSession(preShell), 'its worktree shells survive too');
  });

  test('uninstall --keep-home never stops review sessions under the kept home', async (t) => {
    if (!(await tmuxAvailable())) return t.skip('tmux is not installed');
    const { root, home } = uninstallRoot(t, 'fs-uninstall-keephome-');
    const start = reviewSessions(t);
    const kept = `review-kept-${process.pid}`;
    await start(
      kept,
      reviewWorkspace(home, `ws-kept-${process.pid}`, kept),
      `ws-kept-${process.pid}`,
    );
    const shell = await startShell(start, home, 'kept-shell');
    const preShell = await startShell(start, home, 'kept-pre', { pre: {} });

    const plan = buildUninstallPlan(workspaceAt(root), baseState({ home_dir: home }), {
      history: 'delete',
      home: 'keep',
      dryRun: false,
    });
    assert.deepEqual(reviewTeardownRoots(plan), [plan.workspaceRoot]);
    teardownReviewSessions(reviewTeardownRoots(plan), { step: () => {} });
    assert.ok(hasTmuxSession(kept), 'a review session under a kept home survives');
    assert.ok(
      hasTmuxSession(shell) && hasTmuxSession(preShell),
      'kept-home worktree shells survive',
    );
  });

  test('uninstall stops only verified review sessions of this install', async (t) => {
    if (!(await tmuxAvailable())) return t.skip('tmux is not installed');
    const { root, home } = uninstallRoot(t, 'fs-uninstall-review-');
    const otherHome = mkdtempSync(join(tmpdir(), 'fs-other-home-'));
    t.after(() => rmSync(otherHome, { recursive: true, force: true }));
    const start = reviewSessions(t);
    const id = (name: string) => `ws-${name}-${process.pid}`;
    const own = `review-own-${process.pid}`;
    const untagged = `review-untagged-${process.pid}`;
    const unknownTag = `review-unknown-${process.pid}`;
    const mismatch = `review-mismatch-${process.pid}`;
    const other = `review-other-${process.pid}`;
    const ownCwd = reviewWorkspace(home, id('own'), own);
    await start(own, ownCwd, id('own'));
    await start(untagged, ownCwd);
    // Tagged, but no review workspace of that id exists in the home.
    await start(unknownTag, ownCwd, id('nowhere'));
    // Tagged with a real workspace whose launch record names a different session.
    await start(mismatch, reviewWorkspace(home, id('mismatch'), 'someone-else'), id('mismatch'));
    await start(other, reviewWorkspace(otherHome, id('other'), other), id('other'));

    const plan = ownedPlan(root, home);
    assert.deepEqual(reviewTeardownRoots(plan), [plan.workspaceRoot, home]);
    const steps: string[] = [];
    teardownReviewSessions(reviewTeardownRoots(plan), { step: (label) => steps.push(label) });

    assert.deepEqual(steps, [`stopped tmux session ${own}`]);
    assert.ok(!hasTmuxSession(own), 'the verified review session of this install was stopped');
    assert.ok(hasTmuxSession(untagged), 'an untagged session survives');
    assert.ok(hasTmuxSession(unknownTag), 'a tag with no review workspace survives');
    assert.ok(hasTmuxSession(mismatch), 'a tag whose launch record names another session survives');
    assert.ok(hasTmuxSession(other), 'a review session of another home survives');
  });

  test('uninstall stops pre-handoff worktree shells verified by allocation identity', async (t) => {
    if (!(await tmuxAvailable())) return t.skip('tmux is not installed');
    const { root, home } = uninstallRoot(t, 'fs-uninstall-pre-');
    const otherHome = mkdtempSync(join(tmpdir(), 'fs-other-pre-'));
    t.after(() => rmSync(otherHome, { recursive: true, force: true }));
    const start = reviewSessions(t);
    const round1 = await startShell(start, home, 'pre-r1', { pre: {} });
    const cont = await startShell(start, home, 'pre-cont', {
      continuation: true,
      pre: { transfer: true },
    });
    const survivors = [
      await startShell(start, home, 'pre-run', { pre: { identity: { runId: 'other-run' } } }),
      await startShell(start, home, 'pre-ws', { pre: { identity: { workspaceId: 'other-ws' } } }),
      await startShell(start, home, 'pre-forged-cont', { continuation: true, pre: {} }),
      await startShell(start, home, 'pre-forged-r1', { pre: { transfer: true } }),
      await startShell(start, otherHome, 'pre-other', { pre: {} }),
    ];
    const plan = ownedPlan(root, home);
    teardownReviewSessions(reviewTeardownRoots(plan), { step: () => {} });
    assert.ok(
      !hasTmuxSession(round1) && !hasTmuxSession(cont),
      'verified pre-handoff shells stopped',
    );
    for (const s of survivors) assert.ok(hasTmuxSession(s), `${s} is unverifiable and survives`);
  });

  test('uninstall stops verified worktree shells of this install', async (t) => {
    if (!(await tmuxAvailable())) return t.skip('tmux is not installed');
    const { root, home } = uninstallRoot(t, 'fs-uninstall-shells-');
    const otherHome = mkdtempSync(join(tmpdir(), 'fs-other-shells-'));
    t.after(() => rmSync(otherHome, { recursive: true, force: true }));
    const start = reviewSessions(t);
    const round1 = await startShell(start, home, 'r1');
    const continuation = await startShell(start, home, 'cont', { continuation: true });
    const otherAttempt = await startShell(start, home, 'attempt', { attempt: 'another-run' });
    const wrongName = await startShell(start, home, 'name', {
      continuation: true,
      wrongHash: true,
    });
    const otherShell = await startShell(start, otherHome, 'other');

    const plan = ownedPlan(root, home);
    const steps: string[] = [];
    teardownReviewSessions(reviewTeardownRoots(plan), { step: (label) => steps.push(label) });

    const stopped = [round1, continuation].map((s) => `stopped tmux session ${s}`);
    assert.deepEqual(steps.sort(), stopped.sort());
    assert.ok(!hasTmuxSession(round1) && !hasTmuxSession(continuation), 'verified shells stopped');
    assert.ok(hasTmuxSession(otherAttempt), 'a shell whose handoff names another run survives');
    assert.ok(hasTmuxSession(wrongName), 'a shell with the wrong round name survives');
    assert.ok(hasTmuxSession(otherShell), 'a worktree shell of another home survives');
  });
});

test('purge sweeps a leaked writer and removes the whole workspace (incl unknown files) without crashing', async (t) => {
  if (!requirePgrep(t)) return;
  const root = mkdtempSync(join(tmpdir(), 'fs-uninstall-purge-'));
  const homeDir = join(tmpdir(), `fs-home-purge-${root.slice(-8)}`);
  mkdirSync(join(root, 'farmslot'), { recursive: true });
  mkdirSync(join(root, 'repos', 'mm-1', 'node_modules', 'deep'), { recursive: true });
  mkdirSync(join(root, 'runs'), { recursive: true });
  mkdirSync(homeDir, { recursive: true });
  writeFileSync(join(root, 'state.json'), '{}');
  // Non-farmslot markers the farm pack installer leaves in the workspace root — purge must
  // remove them too (the scope gap that left a half-purged tree behind).
  writeFileSync(join(root, '.metamask-farm-namespace'), 'mm');
  mkdirSync(join(root, '.install-logs'), { recursive: true });

  // A leaked writer holding the tree: its command line carries the workspace root so the
  // sweep's `pgrep -f` finds it, and it churns files under node_modules to drive the
  // ENOTEMPTY race the raw rmdir crashed on.
  const churn = join(root, 'repos', 'mm-1', 'node_modules', 'deep');
  const writer = spawn('sh', ['-c', `while :; do : > '${churn}/f'; done`], {
    detached: true,
    stdio: 'ignore',
  });
  await delay(300); // let it register with pgrep and start writing

  try {
    const plan = buildUninstallPlan(workspaceAt(root), baseState({ home_dir: homeDir }), {
      history: 'delete',
      home: 'delete',
      dryRun: false,
      purge: true,
    });
    const steps: string[] = [];
    // Must never throw a raw ENOTEMPTY — the whole point of the fix.
    const result = await executeUninstallPlan(plan, { step: (label) => steps.push(label) });

    assert.ok(
      steps.some((s) => s.startsWith('stopped process holding workspace')),
      'the sweep reported killing the leaked writer',
    );
    assert.equal(
      result.leftovers.length,
      0,
      `nothing left behind (leftovers: ${JSON.stringify(result.leftovers)})`,
    );
    assert.ok(!existsSync(root), 'the entire workspace (including unknown files) was removed');

    // Idempotent: a second run over the now-absent workspace completes cleanly.
    const rerun = await executeUninstallPlan(plan, { step: () => {} });
    assert.equal(rerun.leftovers.length, 0);
  } finally {
    try {
      process.kill(-(writer.pid ?? 0), 'SIGKILL');
    } catch {
      /* group already gone */
    }
    try {
      process.kill(writer.pid ?? 0, 'SIGKILL');
    } catch {
      /* already gone */
    }
    rmSync(root, { recursive: true, force: true });
    rmSync(homeDir, { recursive: true, force: true });
  }
});

test('the sweep never kills a sibling install sharing a path prefix', async (t) => {
  if (!requirePgrep(t)) return;
  const root = mkdtempSync(join(tmpdir(), 'fs-uninstall-sib-'));
  const homeDir = join(tmpdir(), `fs-home-sib-${root.slice(-8)}`);
  // A sibling install whose path shares `root` as a raw prefix (root + "-2"). A substring
  // match would sweep its processes; the path-boundary match must not.
  const sibling = `${root}-2`;
  mkdirSync(join(root, 'farmslot'), { recursive: true });
  mkdirSync(join(root, 'repos', 'mm-1'), { recursive: true });
  mkdirSync(join(sibling, 'repos', 'mm-1'), { recursive: true });
  mkdirSync(homeDir, { recursive: true });
  writeFileSync(join(root, 'state.json'), '{}');

  const spawnWriter = (dir: string) =>
    spawn('sh', ['-c', `while :; do : > '${join(dir, 'repos', 'mm-1', 'f')}'; sleep 0.05; done`], {
      detached: true,
      stdio: 'ignore',
    });
  const inside = spawnWriter(root);
  const siblingWriter = spawnWriter(sibling);
  await delay(300);

  try {
    const plan = buildUninstallPlan(workspaceAt(root), baseState({ home_dir: homeDir }), {
      history: 'delete',
      home: 'delete',
      dryRun: false,
      purge: true,
    });
    await executeUninstallPlan(plan, { step: () => {} });

    // Give any (erroneous) signal time to land before asserting the sibling survived.
    await delay(200);
    assert.ok(siblingWriter.pid && isProcessAlive(siblingWriter.pid), 'sibling writer survives');
    assert.ok(!(inside.pid && isProcessAlive(inside.pid)), 'in-workspace writer was swept');
    assert.ok(!existsSync(root), 'the uninstalled workspace is gone');
    assert.ok(existsSync(sibling), 'the sibling workspace is untouched');
  } finally {
    for (const w of [inside, siblingWriter]) {
      try {
        process.kill(-(w.pid ?? 0), 'SIGKILL');
      } catch {
        /* group gone */
      }
      try {
        process.kill(w.pid ?? 0, 'SIGKILL');
      } catch {
        /* gone */
      }
    }
    rmSync(root, { recursive: true, force: true });
    rmSync(sibling, { recursive: true, force: true });
    rmSync(homeDir, { recursive: true, force: true });
  }
});

test('a failed removal records a leftover and never skips the symlink or aborts the run', async () => {
  const root = mkdtempSync(join(tmpdir(), 'fs-uninstall-leftover-'));
  const homeDir = join(tmpdir(), `fs-home-leftover-${root.slice(-8)}`);
  const binDir = join(root, 'bin');
  const cliTarget = join(root, 'farmslot', 'packages', 'cli', 'bin', 'farmslot.mjs');
  mkdirSync(join(root, 'farmslot', 'packages', 'cli', 'bin'), { recursive: true });
  writeFileSync(cliTarget, '#!/usr/bin/env node\n');
  mkdirSync(binDir, { recursive: true });
  const symlink = join(binDir, 'farmslot');
  symlinkSync(cliTarget, symlink);
  mkdirSync(homeDir, { recursive: true });
  writeFileSync(join(root, 'state.json'), '{}');
  // A directory removal that fails deterministically (no timing race): a locked parent
  // (no write bit) makes rmSync throw EACCES on its child — a permission error stands in for
  // the live-writer ENOTEMPTY the operator hit.
  const locked = join(root, 'repos', 'locked');
  mkdirSync(locked, { recursive: true });
  writeFileSync(join(locked, 'child'), 'x');
  chmodSync(locked, 0o500);

  try {
    const plan = buildUninstallPlan(
      workspaceAt(root),
      baseState({ bin_dir: binDir, home_dir: homeDir }),
      {
        history: 'keep',
        home: 'delete',
        dryRun: false,
      },
    );
    const steps: string[] = [];
    const result = await executeUninstallPlan(plan, { step: (label) => steps.push(label) });

    // The repos removal failed, but the run continued: symlink and home were still removed.
    assert.ok(
      result.leftovers.some((l) => l.path === join(root, 'repos') && l.error.length > 0),
      `repos recorded as a leftover with an error (got ${JSON.stringify(result.leftovers)})`,
    );
    assert.ok(!existsSync(symlink), 'symlink removed despite the repos failure (the reported bug)');
    assert.ok(!existsSync(homeDir), 'home removed despite the repos failure');
  } finally {
    chmodSync(locked, 0o700); // restore write so cleanup can delete it
    rmSync(root, { recursive: true, force: true });
    rmSync(homeDir, { recursive: true, force: true });
  }
});

test('shouldSweepCommand targets in-workspace writers but never tmux or sibling installs', () => {
  const ws = '/tmp/fs-ws';
  // A leaked writer inside the workspace — swept.
  assert.equal(
    shouldSweepCommand(`tail -F ${ws}/repos/mm-1/temp/recipe/runtime/metro.log`, ws),
    true,
  );
  assert.equal(shouldSweepCommand(`node ${ws}/farmslot/services/gateway/index.js`, ws), true);
  // An exact argv token equal to the root — swept.
  assert.equal(shouldSweepCommand(`some-writer ${ws}`, ws), true);
  // tmux server/client — left to the precise session teardown, even though a fresh-host server
  // carries the session's `-c <workspace>` cwd in its argv (the CI kill-server regression).
  assert.equal(shouldSweepCommand(`tmux new-session -d -s s -c ${ws} bash`, ws), false);
  assert.equal(
    shouldSweepCommand(`/opt/homebrew/bin/tmux new-session -c ${ws}/repos/x bash`, ws),
    false,
  );
  assert.equal(shouldSweepCommand('tmux: server (/private/tmp/x) [80x24]', ws), false);
  // A sibling install sharing the path prefix — never swept.
  assert.equal(shouldSweepCommand(`node ${ws}-2/farmslot/services/gateway/index.js`, ws), false);
  assert.equal(shouldSweepCommand(`node ${ws}-2`, ws), false);
});

test('removePath retries on ENOTEMPTY/EBUSY instead of failing on the first straggler write', () => {
  // node:fs's rmSync doesn't expose a way to observe or mock its internal retry loop (its
  // exports are non-configurable, so it can't be spied on), and racing a real filesystem
  // write against it is inherently timing-dependent — flaky under load. Asserting the retry
  // config removePath passes is the deterministic proxy: maxRetries > 0 is what makes rmSync
  // retry ENOTEMPTY/EBUSY at all (see the Node fs docs), which is the actual fix.
  assert.ok(REMOVE_PATH_RETRY_OPTIONS.maxRetries > 0);
  assert.ok(REMOVE_PATH_RETRY_OPTIONS.retryDelay > 0);
});

test('buildUninstallPlan refuses a FARMSLOT_HOME workspace so the operator checkout survives', () => {
  const ws = { ...workspaceAt('/tmp/fs-home-uninstall', '/tmp/fs-checkout'), homeBacked: true };
  assert.throws(
    () => buildUninstallPlan(ws, null, { history: 'keep', home: 'keep', dryRun: true }),
    /FARMSLOT_HOME workspace using the checkout \/tmp\/fs-checkout/,
  );
});
