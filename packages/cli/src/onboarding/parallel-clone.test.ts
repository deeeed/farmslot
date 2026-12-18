import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';

import { AddError, projectAdd } from './add.js';
import { slotCloneTarget } from './clone-progress.js';
import {
  cloneSlotRepos,
  MAX_PARALLEL_SLOT_CLONES,
  resolveCloneConcurrency,
  type SlotClone,
} from './parallel-clone.js';
import type { PoolConfig } from './pool-config.js';
import { workspaceAt, type WorkspaceState } from './workspace.js';

const packageDir = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const tsxBin = join(packageDir, '../..', 'node_modules', '.bin', 'tsx');
const realGit = spawnSync('which', ['git'], { encoding: 'utf-8' }).stdout.trim();

function git(...args: string[]): void {
  const result = spawnSync(
    realGit,
    ['-c', 'user.email=dev@example.com', '-c', 'user.name=Dev', ...args],
    { encoding: 'utf-8' },
  );
  assert.equal(result.status, 0, result.stderr);
}

/** A bare repo with one commit on main. */
function bareRepo(root: string): string {
  const src = join(root, 'src-repo');
  git('init', '-q', '-b', 'main', src);
  writeFileSync(join(src, 'README.md'), 'fixture\n');
  git('-C', src, 'add', 'README.md');
  git('-C', src, 'commit', '-q', '-m', 'init');
  const repo = join(root, 'repo.git');
  git('clone', '-q', '--bare', src, repo);
  git('-C', repo, 'config', 'uploadpack.allowFilter', 'true');
  return repo;
}

/**
 * Put a `git` on PATH that runs the real one, but holds each clone open briefly and records how
 * many clones are in flight when it starts. A clone into a path containing `fail-midway` runs to
 * completion and then exits 1, leaving its directory behind like a clone cut short.
 */
function installGitShim(t: TestContext, root: string): { peakLog: string; active: string } {
  const bin = join(root, 'bin');
  const active = join(root, 'active');
  const peakLog = join(root, 'peak.log');
  mkdirSync(bin);
  mkdirSync(active);
  writeFileSync(
    join(bin, 'git'),
    `#!/usr/bin/env bash
if [ "\${1:-}" != "clone" ]; then exec "${realGit}" "$@"; fi
mkdir "${active}/$$"
ls "${active}" | wc -l | tr -d ' ' >> "${peakLog}"
sleep 0.2
"${realGit}" "$@"; rc=$?
case "$*" in *fail-midway*) rc=1 ;; esac
rmdir "${active}/$$"
exit $rc
`,
  );
  chmodSync(join(bin, 'git'), 0o755);
  const previous = process.env.PATH ?? '';
  process.env.PATH = `${bin}:${previous}`;
  t.after(() => {
    process.env.PATH = previous;
  });
  return { peakLog, active };
}

function peaks(peakLog: string): number[] {
  return readFileSync(peakLog, 'utf-8').trim().split('\n').map(Number);
}

function blobless(repo: string, reposDir: string, slot: string): SlotClone {
  const repoPath = join(reposDir, slot);
  return {
    slotId: `m-${slot}`,
    repoPath,
    target: slotCloneTarget(`file://${repo}`, repoPath),
    label: 'repo cloned (blobless)',
  };
}

test('cloneConcurrency must be an integer >= 1', () => {
  const fail = (message: string) => new AddError(message);
  assert.equal(resolveCloneConcurrency(undefined, fail), MAX_PARALLEL_SLOT_CLONES);
  assert.equal(resolveCloneConcurrency(1, fail), 1);
  for (const bad of [0, -1, 1.5, Number.NaN]) {
    assert.throws(() => resolveCloneConcurrency(bad, fail), AddError);
  }
});

test('slot clones run concurrently, never more than the cap, each verified', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'fs-pclone-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = bareRepo(root);
  const { peakLog } = installGitShim(t, root);
  const reposDir = join(root, 'repos');
  const clones = ['a-1', 'a-2', 'a-3', 'a-4', 'a-5'].map((slot) => blobless(repo, reposDir, slot));
  const verified: string[] = [];
  const infos: string[] = [];
  await cloneSlotRepos(clones, {
    stdio: 'inherit',
    info: (msg) => infos.push(msg),
    verify: (path) => verified.push(path),
    cloned: () => {},
  });
  const seen = peaks(peakLog);
  assert.equal(seen.length, 5);
  assert.ok(Math.max(...seen) > 1, `clones overlapped: ${seen.join(',')}`);
  assert.ok(Math.max(...seen) <= MAX_PARALLEL_SLOT_CLONES, `capped: ${seen.join(',')}`);
  assert.deepEqual([...verified].sort(), clones.map((c) => c.repoPath).sort());
  for (const clone of clones) assert.ok(existsSync(join(clone.repoPath, '.git')));
  // Concurrent clones announce themselves on their own lines, one per slot.
  assert.equal(infos.filter((msg) => /^slot m-a-\d: cloning repo into /.test(msg)).length, 5);

  // concurrency 1 keeps one clone at a time.
  rmSync(peakLog);
  const serial = ['b-1', 'b-2'].map((slot) => blobless(repo, reposDir, slot));
  await cloneSlotRepos(serial, {
    stdio: 'inherit',
    concurrency: 1,
    info: () => {},
    verify: () => {},
    cloned: () => {},
  });
  assert.deepEqual(peaks(peakLog), [1, 1]);
});

test('a failed clone lets the in-flight ones settle, removes only the dirs it created', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'fs-pclone-fail-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = bareRepo(root);
  const { active } = installGitShim(t, root);
  const reposDir = join(root, 'repos');
  // Slot 3's directory is the operator's: git refuses to clone into it, and it must survive.
  const operatorDir = join(reposDir, 'a-3');
  mkdirSync(operatorDir, { recursive: true });
  writeFileSync(join(operatorDir, 'notes.txt'), 'keep\n');
  const clones = [
    blobless(repo, reposDir, 'a-1'),
    blobless(repo, reposDir, 'fail-midway-2'),
    blobless(repo, reposDir, 'a-3'),
    blobless(repo, reposDir, 'a-4'),
  ];
  const cloned: string[] = [];
  await assert.rejects(
    cloneSlotRepos(clones, {
      stdio: [0, 2, 2],
      info: () => {},
      verify: () => {},
      cloned: (clone) => cloned.push(clone.slotId),
    }),
    (error: Error) => {
      assert.match(error.message, /m-fail-midway-2: git clone .* exited 1/);
      assert.match(error.message, /m-a-3: git clone .* exited 128/);
      assert.match(error.message, /not started: m-a-4$/);
      return true;
    },
  );
  // Every clone in flight had finished before the failure surfaced.
  assert.deepEqual(readdirSync(active), []);
  assert.deepEqual(cloned, ['m-a-1']);
  assert.ok(existsSync(join(reposDir, 'a-1', '.git')));
  assert.equal(existsSync(join(reposDir, 'fail-midway-2')), false);
  assert.equal(readFileSync(join(operatorDir, 'notes.txt'), 'utf-8'), 'keep\n');
  assert.equal(existsSync(join(reposDir, 'a-4')), false);
});

function writeWorkspace(root: string, scriptDelay = ''): ReturnType<typeof workspaceAt> {
  const ws = workspaceAt(join(root, 'ws'));
  const scriptsDir = join(ws.farmslotDir, 'scripts');
  mkdirSync(scriptsDir, { recursive: true });
  mkdirSync(join(ws.farmslotDir, 'pool'), { recursive: true });
  for (const script of ['sync-fixtures.sh', 'setup-slot.sh', 'preflight-slot.sh']) {
    writeFileSync(join(scriptsDir, script), `#!/usr/bin/env bash\n${scriptDelay}\n`);
    chmodSync(join(scriptsDir, script), 0o755);
  }
  writeFileSync(
    join(ws.farmslotDir, 'pool', 'm.json'),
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
  return ws;
}

function writePack(dir: string, name: string, short: string, slots: number, repo: string): void {
  const projDir = join(dir, 'projects', `${short}-farm`);
  mkdirSync(join(projDir, 'setup'), { recursive: true });
  writeFileSync(join(projDir, 'setup', 'ios.sh'), '#!/usr/bin/env bash\n');
  writeFileSync(
    join(projDir, 'project.json'),
    JSON.stringify({
      name: `${short}-farm`,
      repo_url: repo,
      default_branch: 'main',
      qa: {
        default_profile: 'smoke',
        profiles: [{ id: 'smoke', title: 'Smoke', template_id: 'qa/default' }],
      },
    }),
  );
  writeFileSync(
    join(dir, 'pack.json'),
    JSON.stringify({
      name,
      projects: [{ dir: `projects/${short}-farm`, platform: 'ios', slots, short }],
    }),
  );
}

function readPoolAt(ws: ReturnType<typeof workspaceAt>): PoolConfig {
  return JSON.parse(readFileSync(join(ws.farmslotDir, 'pool', 'm.json'), 'utf-8')) as PoolConfig;
}

test('projectAdd clones slots concurrently, then registers them in slot order', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'fs-pclone-add-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = bareRepo(root);
  const { peakLog } = installGitShim(t, root);
  const ws = writeWorkspace(root);
  const pack = join(root, 'pack');
  writePack(pack, 'team', 'app', 4, repo);

  await assert.rejects(
    projectAdd(pack, ws, { step: () => {}, info: () => {} }, { cloneConcurrency: 0 }),
    /cloneConcurrency must be an integer >= 1, got 0/,
  );

  const steps: string[] = [];
  const result = await projectAdd(
    pack,
    ws,
    { step: (s) => steps.push(s.label), info: () => {} },
    { noSetup: true },
  );
  assert.deepEqual(result.failures, []);
  const seen = peaks(peakLog);
  assert.ok(Math.max(...seen) > 1 && Math.max(...seen) <= 3, `peaks ${seen.join(',')}`);
  // Registration and fixture sync follow slot order, whatever order the clones finished in.
  const order = steps.filter((label) => /^slot m-app-\d (registered|fixtures synced)$/.test(label));
  assert.deepEqual(order, [
    'slot m-app-1 registered',
    'slot m-app-1 fixtures synced',
    'slot m-app-2 registered',
    'slot m-app-2 fixtures synced',
    'slot m-app-3 registered',
    'slot m-app-3 fixtures synced',
    'slot m-app-4 registered',
    'slot m-app-4 fixtures synced',
  ]);
  const pool = readPoolAt(ws);
  assert.deepEqual(
    pool.slots.map((slot) => slot.id),
    ['m-app-1', 'm-app-2', 'm-app-3', 'm-app-4'],
  );
  const ports = pool.slots.map((slot) => Number(slot.resources?.['dev-server']?.port));
  assert.deepEqual(
    ports,
    [...ports].sort((a, b) => a - b),
  );
  assert.equal(new Set(ports).size, 4);
});

function assertDisjointSlots(pool: PoolConfig, ids: string[]): void {
  assert.deepEqual(pool.slots.map((slot) => slot.id).sort(), ids);
  const ports = pool.slots.flatMap((slot) => {
    const devServer = slot.resources?.['dev-server'] ?? {};
    return [devServer.port, devServer.metro_port];
  });
  assert.equal(new Set(ports).size, ports.length, `duplicate ports: ${ports.join(',')}`);
  const simulators = pool.slots.map((slot) => slot.resources?.['ios-sim']?.simulator);
  assert.equal(new Set(simulators).size, ids.length, `duplicate sims: ${simulators.join(',')}`);
}

test('two concurrent projectAdd calls take turns and keep both packs', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'fs-pclone-turns-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = bareRepo(root);
  const ws = writeWorkspace(root);
  writePack(join(root, 'pack-a'), 'team-a', 'a', 2, repo);
  writePack(join(root, 'pack-b'), 'team-b', 'b', 2, repo);
  const waits: string[] = [];
  const progress = { step: () => {}, info: (msg: string) => waits.push(msg) };
  const results = await Promise.all([
    projectAdd(join(root, 'pack-a'), ws, progress, { noSetup: true }),
    projectAdd(join(root, 'pack-b'), ws, progress, { noSetup: true }),
  ]);
  assert.deepEqual(
    results.map((result) => result.failures),
    [[], []],
  );
  assert.equal(waits.filter((msg) => msg.startsWith('waiting for the lock: ')).length, 1);
  const state = JSON.parse(readFileSync(ws.statePath, 'utf-8')) as WorkspaceState;
  assert.deepEqual(Object.keys(state.packs).sort(), ['team-a', 'team-b']);
  assertDisjointSlots(readPoolAt(ws), ['m-a-1', 'm-a-2', 'm-b-1', 'm-b-2']);
});

/** Run `projectAdd` in its own process, as two `farmslot project add` invocations would. */
function addInChild(ws: string, pack: string): Promise<{ code: number | null; out: string }> {
  const onboarding = join(packageDir, 'src', 'onboarding');
  const script = `
    (async () => {
      const { projectAdd } = await import(${JSON.stringify(join(onboarding, 'add.ts'))});
      const { workspaceAt } = await import(${JSON.stringify(join(onboarding, 'workspace.ts'))});
      const progress = { step: () => {}, info: (msg) => console.log(msg) };
      const ws = workspaceAt(${JSON.stringify(ws)});
      const result = await projectAdd(${JSON.stringify(pack)}, ws, progress, { noSetup: true });
      console.log('failures=' + result.failures.length);
    })().catch((error) => {
      console.error(error);
      process.exit(1);
    });
  `;
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn(tsxBin, ['-e', script], {
      cwd: packageDir,
      env: { ...process.env, TSX_TSCONFIG_PATH: join(packageDir, 'tsconfig.json') },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    child.stdout.setEncoding('utf-8').on('data', (chunk: string) => (out += chunk));
    child.stderr.setEncoding('utf-8').on('data', (chunk: string) => (out += chunk));
    child.once('error', rejectRun);
    child.once('close', (code) => resolveRun({ code, out }));
  });
}

test('two concurrent project adds in separate processes serialize on the lock', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'fs-pclone-dual-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = bareRepo(root);
  // Fixture sync holds the lock long enough that the other add must wait for it.
  const ws = writeWorkspace(root, 'sleep 0.3');
  writePack(join(root, 'pack-a'), 'team-a', 'a', 2, repo);
  writePack(join(root, 'pack-b'), 'team-b', 'b', 2, repo);

  const runs = await Promise.all([
    addInChild(ws.root, join(root, 'pack-a')),
    addInChild(ws.root, join(root, 'pack-b')),
  ]);
  for (const run of runs) {
    assert.equal(run.code, 0, run.out);
    assert.match(run.out, /failures=0/);
  }
  assert.equal(runs.filter((run) => /waiting for the lock: .*pid \d+/.test(run.out)).length, 1);

  const state = JSON.parse(readFileSync(ws.statePath, 'utf-8')) as WorkspaceState;
  assert.deepEqual(Object.keys(state.packs).sort(), ['team-a', 'team-b']);
  assertDisjointSlots(readPoolAt(ws), ['m-a-1', 'm-a-2', 'm-b-1', 'm-b-2']);
});
