import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { AddError, projectAdd } from './add.js';
import type { PackProject } from './pack.js';
import { type PoolConfig, validatePoolConfig } from './pool-config.js';
import { resolveProjectSlotSizing } from './slot-sizing.js';
import { type Workspace, workspaceAt, type WorkspaceState } from './workspace.js';

function createFixtureWorkspace(root: string): {
  ws: Workspace;
  repo: string;
  scriptLog: string;
} {
  const ws = workspaceAt(join(root, 'ws'));
  const scriptsDir = join(ws.farmslotDir, 'scripts');
  const poolDir = join(ws.farmslotDir, 'pool');
  mkdirSync(scriptsDir, { recursive: true });
  mkdirSync(poolDir, { recursive: true });
  mkdirSync(ws.reposDir, { recursive: true });

  const scriptLog = join(root, 'scripts.log');
  for (const script of ['sync-fixtures.sh', 'setup-slot.sh', 'preflight-slot.sh']) {
    writeFileSync(
      join(scriptsDir, script),
      `#!/usr/bin/env bash\necho "${script}:$*" >> ${JSON.stringify(scriptLog)}\n`,
    );
    chmodSync(join(scriptsDir, script), 0o755);
  }

  writeFileSync(
    join(poolDir, 'm.json'),
    JSON.stringify({ machine: 'm', host: 'localhost', ssh_user: 'dev', slots: [] }, null, 2),
  );
  const state: WorkspaceState = {
    schema_version: 1,
    source: { mode: 'local', path: ws.farmslotDir },
    machine: 'm',
    pool_file: 'pool/m.json',
    packs: {},
    pool_migrations: { applied: [] },
  };
  writeFileSync(ws.statePath, JSON.stringify(state, null, 2));

  const srcRepo = join(root, 'src-repo');
  const git = (...args: string[]) => {
    const result = spawnSync(
      'git',
      ['-c', 'user.email=dev@example.com', '-c', 'user.name=Dev', ...args],
      { encoding: 'utf-8' },
    );
    assert.equal(result.status, 0, result.stderr);
  };
  git('init', '-q', '-b', 'main', srcRepo);
  writeFileSync(join(srcRepo, 'README.md'), 'fixture\n');
  git('-C', srcRepo, 'add', 'README.md');
  git('-C', srcRepo, 'commit', '-q', '-m', 'init');
  const repo = join(root, 'repo.git');
  git('clone', '-q', '--bare', srcRepo, repo);

  return { ws, repo, scriptLog };
}

function writePack(
  packDir: string,
  packName: string,
  projects: Array<{
    name: string;
    short: string;
    platform: string;
    slots: number;
    repoUrl: string;
  }>,
): void {
  mkdirSync(packDir, { recursive: true });
  for (const proj of projects) {
    const projDir = join(packDir, 'projects', proj.name);
    mkdirSync(join(projDir, 'setup'), { recursive: true });
    writeFileSync(join(projDir, 'setup', `${proj.platform}.sh`), '#!/usr/bin/env bash\n');
    writeFileSync(
      join(projDir, 'project.json'),
      JSON.stringify({
        name: proj.name,
        repo_url: proj.repoUrl,
        default_branch: 'main',
        qa: {
          default_profile: 'smoke',
          profiles: [{ id: 'smoke', title: 'Smoke', template_id: 'qa/default' }],
        },
      }),
    );
  }
  writeFileSync(
    join(packDir, 'pack.json'),
    JSON.stringify({
      name: packName,
      projects: projects.map((proj) => ({
        dir: `projects/${proj.name}`,
        platform: proj.platform,
        slots: proj.slots,
        short: proj.short,
      })),
    }),
  );
}

test('resolveProjectSlotSizing parses bare <N> and <project=N> specs', () => {
  const single: PackProject[] = [
    { dir: 'projects/app-farm', platform: 'cli', slots: 3, short: 'app' },
  ];
  assert.deepEqual(
    Object.fromEntries(resolveProjectSlotSizing(single, { slots: ['2'], activeSlots: ['1'] })),
    { 'app-farm': { slots: 2, activeSlots: 1 } },
  );

  // Pack default slots preserved when only --active-slots is set; 0 parks all slots.
  assert.deepEqual(Object.fromEntries(resolveProjectSlotSizing(single, { activeSlots: ['0'] })), {
    'app-farm': { slots: 3, activeSlots: 0 },
  });

  const multi: PackProject[] = [
    { dir: 'projects/mobile-farm', platform: 'ios', slots: 3, short: 'mob' },
    { dir: 'projects/web-farm', platform: 'browser', slots: 2, short: 'web' },
  ];
  assert.deepEqual(
    Object.fromEntries(
      resolveProjectSlotSizing(multi, {
        slots: ['mobile-farm=4', 'web=1'],
        activeSlots: ['projects/mobile-farm=2'],
      }),
    ),
    {
      'mobile-farm': { slots: 4, activeSlots: 2 },
      'web-farm': { slots: 1, activeSlots: 1 },
    },
  );
});

test('resolveProjectSlotSizing rejects invalid specs, unknown projects, duplicates, and active > slots', () => {
  const single: PackProject[] = [
    { dir: 'projects/app-farm', platform: 'cli', slots: 3, short: 'app' },
  ];
  const multi: PackProject[] = [
    { dir: 'projects/mobile-farm', platform: 'ios', slots: 3, short: 'mob' },
    { dir: 'projects/web-farm', platform: 'browser', slots: 2, short: 'web' },
  ];

  for (const bad of ['', '0', '33', '-1', '1.5', 'abc', '=2', 'app=', 'app=1=2']) {
    assert.throws(
      () => resolveProjectSlotSizing(single, { slots: [bad] }),
      /invalid --slots spec/,
      `expected --slots ${JSON.stringify(bad)} to fail`,
    );
  }
  for (const bad of ['', '-1', '1.5', 'nope', '=1', 'app=']) {
    assert.throws(
      () => resolveProjectSlotSizing(single, { activeSlots: [bad] }),
      /invalid --active-slots spec/,
      `expected --active-slots ${JSON.stringify(bad)} to fail`,
    );
  }
  assert.throws(
    () => resolveProjectSlotSizing(multi, { slots: ['2'] }),
    /bare count requires a single selected project/,
  );
  assert.throws(
    () => resolveProjectSlotSizing(multi, { activeSlots: ['1'] }),
    /bare count requires a single selected project/,
  );
  assert.throws(
    () => resolveProjectSlotSizing(multi, { slots: ['missing=2'] }),
    /unknown project 'missing'/,
  );
  assert.throws(
    () => resolveProjectSlotSizing(single, { slots: ['app=2', 'app-farm=1'] }),
    /duplicate --slots override for project 'app-farm'/,
  );
  assert.throws(
    () => resolveProjectSlotSizing(single, { slots: ['app=2'], activeSlots: ['app=3'] }),
    /--active-slots for 'app-farm' \(3\) cannot exceed slot count \(2\)/,
  );
  assert.throws(
    () => resolveProjectSlotSizing(single, { activeSlots: ['app=4'] }),
    /--active-slots for 'app-farm' \(4\) cannot exceed slot count \(3\)/,
  );
  const ambiguous: PackProject[] = [
    { dir: 'projects/one-farm', platform: 'cli', slots: 1, short: 'dup' },
    { dir: 'projects/two-farm', platform: 'cli', slots: 1, short: 'dup' },
  ];
  assert.throws(
    () => resolveProjectSlotSizing(ambiguous, { slots: ['dup=2'] }),
    /ambiguous project 'dup'/,
  );
});

test('projectAdd honors --slots override on fresh add, noop re-add, and scale-up repair', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'fs-add-slots-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const { ws, repo } = createFixtureWorkspace(root);
  const pack = join(root, 'pack');
  writePack(pack, 'demo-pack', [
    { name: 'app-farm', short: 'app', platform: 'cli', slots: 3, repoUrl: repo },
  ]);

  // Invalid spec fails fast as AddError before writing pack state.
  await assert.rejects(
    () => projectAdd(pack, ws, { step: () => {}, info: () => {} }, { slots: ['app=0'] }),
    AddError,
  );
  const preState = JSON.parse(readFileSync(ws.statePath, 'utf-8')) as WorkspaceState;
  assert.deepEqual(preState.packs, {});

  // Pack declares 3 slots, override to 1.
  const first = await projectAdd(
    pack,
    ws,
    { step: () => {}, info: () => {} },
    { slots: ['app=1'] },
  );
  assert.equal(first.action, 'add');
  assert.deepEqual(first.failures, []);
  assert.deepEqual(first.slots, ['m-app-1']);

  const poolPath = join(ws.farmslotDir, 'pool', 'm.json');
  const poolAfterFirst = JSON.parse(readFileSync(poolPath, 'utf-8')) as PoolConfig;
  assert.deepEqual(validatePoolConfig(poolAfterFirst), []);
  assert.deepEqual(
    poolAfterFirst.slots.map((s) => s.id),
    ['m-app-1'],
  );
  assert.equal(existsSync(join(ws.reposDir, 'app-1', '.git')), true);
  assert.equal(existsSync(join(ws.reposDir, 'app-2', '.git')), false);

  // Re-add with same override is a true noop.
  const second = await projectAdd(
    pack,
    ws,
    { step: () => {}, info: () => {} },
    { slots: ['app=1'] },
  );
  assert.equal(second.action, 'noop');
  assert.deepEqual(second.slots, ['m-app-1']);

  // Scaling up with --slots app=2 escalates to repair and adds slot 2 without clobbering slot 1.
  poolAfterFirst.slots[0].branch = 'custom-branch';
  writeFileSync(poolPath, JSON.stringify(poolAfterFirst, null, 2));

  const scaled = await projectAdd(
    pack,
    ws,
    { step: () => {}, info: () => {} },
    { slots: ['app=2'] },
  );
  assert.equal(scaled.action, 'repair');
  assert.deepEqual(scaled.slots, ['m-app-1', 'm-app-2']);
  const poolAfterScale = JSON.parse(readFileSync(poolPath, 'utf-8')) as PoolConfig;
  assert.deepEqual(
    poolAfterScale.slots.map((s) => s.id),
    ['m-app-1', 'm-app-2'],
  );
  assert.equal(poolAfterScale.slots[0].branch, 'custom-branch');
  assert.equal(existsSync(join(ws.reposDir, 'app-2', '.git')), true);
});

test('projectAdd honors --slots and --active-slots, parking extra slots as enabled: false without clobbering user edits', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'fs-add-active-slots-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const { ws, repo, scriptLog } = createFixtureWorkspace(root);
  const pack = join(root, 'pack');
  writePack(pack, 'multi-pack', [
    { name: 'mobile-farm', short: 'mob', platform: 'ios', slots: 2, repoUrl: repo },
    { name: 'web-farm', short: 'web', platform: 'browser', slots: 3, repoUrl: repo },
  ]);

  const result = await projectAdd(
    pack,
    ws,
    { step: () => {}, info: () => {} },
    {
      slots: ['mobile-farm=3', 'web=2'],
      activeSlots: ['mob=1', 'web-farm=1'],
    },
  );
  assert.equal(result.action, 'add');
  assert.deepEqual(result.failures, []);
  assert.deepEqual(result.slots, ['m-mob-1', 'm-mob-2', 'm-mob-3', 'm-web-1', 'm-web-2']);

  const poolPath = join(ws.farmslotDir, 'pool', 'm.json');
  const pool = JSON.parse(readFileSync(poolPath, 'utf-8')) as PoolConfig;
  assert.deepEqual(validatePoolConfig(pool), []);

  const byId = new Map(pool.slots.map((slot) => [slot.id, slot]));
  assert.equal(byId.get('m-mob-1')?.enabled, undefined);
  assert.equal(byId.get('m-mob-2')?.enabled, false);
  assert.equal(byId.get('m-mob-3')?.enabled, false);
  assert.equal(byId.get('m-web-1')?.enabled, undefined);
  assert.equal(byId.get('m-web-2')?.enabled, false);

  // All slots have cloned checkouts and default platform resources ready for later activation.
  for (const name of ['mob-1', 'mob-2', 'mob-3', 'web-1', 'web-2']) {
    assert.equal(existsSync(join(ws.reposDir, name, '.git')), true);
  }
  assert.equal(byId.get('m-mob-1')?.resources?.['ios-sim']?.simulator, 'mob-1');
  assert.equal(byId.get('m-mob-2')?.resources?.['ios-sim']?.simulator, 'mob-2');
  assert.equal(byId.get('m-mob-3')?.resources?.['ios-sim']?.simulator, 'mob-3');
  assert.equal(typeof byId.get('m-web-1')?.resources?.browser?.cdp_port, 'number');
  assert.equal(typeof byId.get('m-web-2')?.resources?.browser?.cdp_port, 'number');

  // Only active slots ran fixtures, setup, and preflight.
  const calls = readFileSync(scriptLog, 'utf-8').trim().split('\n');
  assert.deepEqual(calls, [
    'sync-fixtures.sh:--slot m-mob-1',
    'setup-slot.sh:m-mob-1 main',
    'preflight-slot.sh:m-mob-1',
    'sync-fixtures.sh:--slot m-web-1',
    'setup-slot.sh:m-web-1 main',
    'preflight-slot.sh:m-web-1',
  ]);

  // Operator manually enables m-mob-2; re-running projectAdd with the same flags preserves it.
  const edited = byId.get('m-mob-2');
  assert.ok(edited);
  edited.enabled = true;
  writeFileSync(poolPath, JSON.stringify(pool, null, 2));

  const readd = await projectAdd(
    pack,
    ws,
    { step: () => {}, info: () => {} },
    {
      slots: ['mobile-farm=3', 'web=2'],
      activeSlots: ['mob=1', 'web-farm=1'],
    },
  );
  assert.equal(readd.action, 'noop');
  const poolAfterReadd = JSON.parse(readFileSync(poolPath, 'utf-8')) as PoolConfig;
  assert.equal(poolAfterReadd.slots.find((s) => s.id === 'm-mob-2')?.enabled, true);
  assert.equal(poolAfterReadd.slots.find((s) => s.id === 'm-mob-3')?.enabled, false);
});
