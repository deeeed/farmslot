import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  assertProjectOwnership,
  assertTakeoverSafe,
  findMissingState,
  operatorAddedFiles,
  PACK_SYNC_BACKUPS,
  projectAdd,
  registerProject,
  repairRegisteredProjectLinks,
  resolvePackSource,
  syncPackProjects,
} from './add.js';
import {
  buildGitClonePlan,
  packCloneTarget,
  runGitClone,
  slotCloneTarget,
} from './clone-progress.js';
import type { PackJson, PackProject } from './pack.js';
import type { PoolConfig } from './pool-config.js';
import { type Workspace, workspaceAt, type WorkspaceState } from './workspace.js';

/** Init a git repo with a .gitignore so check-ignore reports operator files. */
function gitPack(dir: string, gitignore: string): void {
  mkdirSync(dir, { recursive: true });
  spawnSync('git', ['init', '-q', dir]);
  writeFileSync(join(dir, '.gitignore'), gitignore);
}

function stateWith(packs: WorkspaceState['packs']): WorkspaceState {
  return {
    schema_version: 1,
    source: { mode: 'local', path: '/src' },
    machine: 'm',
    pool_file: 'pool/m.json',
    packs,
    pool_migrations: { applied: [] },
  };
}

test('assertProjectOwnership guards cross-pack and unowned project dirs (pre-claim state)', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'fs-own-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dest = join(root, 'projects', 'app-farm');

  // Owned by another pack → always rejected, even before the dir exists.
  assert.throws(
    () =>
      assertProjectOwnership(
        'app-farm',
        'pack-b',
        stateWith({ 'pack-a': { source: '/a', hash: 'x', projects: ['app-farm'], slots: [] } }),
        dest,
      ),
    /owned by pack 'pack-a'/,
  );

  // Not on disk, not owned → fine (fresh add).
  assert.doesNotThrow(() => assertProjectOwnership('app-farm', 'pack-b', stateWith({}), dest));

  // On disk but unowned (hand-created or lost state) → rejected, never deleted.
  mkdirSync(dest, { recursive: true });
  assert.throws(
    () => assertProjectOwnership('app-farm', 'pack-b', stateWith({}), dest),
    /not registered to any pack/,
  );

  // Owned by this pack → re-add/repair allowed.
  assert.doesNotThrow(() =>
    assertProjectOwnership(
      'app-farm',
      'pack-b',
      stateWith({ 'pack-b': { source: '/b', hash: 'x', projects: ['app-farm'], slots: [] } }),
      dest,
    ),
  );
});

test('findMissingState: complete state is a true no-op, missing pieces escalate', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'fs-noop-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const ws = {
    farmslotDir: join(root, 'farmslot'),
    projectsDir: join(root, 'farmslot', 'projects'),
    reposDir: join(root, 'repos'),
  };
  const pack: PackJson = {
    name: 'p',
    projects: [{ dir: 'projects/app-farm', platform: 'cli', slots: 1 }],
  };
  const pool = { machine: 'm', slots: [{ id: 'm-app-1' }] };

  mkdirSync(join(ws.farmslotDir, 'projects', 'app-farm'), { recursive: true });
  writeFileSync(join(ws.farmslotDir, 'projects', 'app-farm', 'project.json'), '{}');
  mkdirSync(join(ws.reposDir, 'app-1', '.git'), { recursive: true });

  // Everything in place → verify-only no-op: no lifecycle steps would rerun.
  assert.deepEqual(findMissingState(pack, pool, ws), []);

  // Missing slot repo → escalates to repair.
  rmSync(join(ws.reposDir, 'app-1'), { recursive: true });
  assert.deepEqual(findMissingState(pack, pool, ws), ['repo app-1 missing']);

  // Missing pool slot and project registration are reported too.
  assert.equal(findMissingState(pack, { machine: 'm', slots: [] }, ws).length, 2);
});

test('findMissingState escalates platform slots missing their device/browser resource', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'fs-res-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const ws = {
    farmslotDir: join(root, 'farmslot'),
    projectsDir: join(root, 'farmslot', 'projects'),
    reposDir: join(root, 'repos'),
  };
  const pack: PackJson = {
    name: 'p',
    projects: [{ dir: 'projects/app-farm', platform: 'ios', slots: 1 }],
  };
  mkdirSync(join(ws.farmslotDir, 'projects', 'app-farm'), { recursive: true });
  writeFileSync(join(ws.farmslotDir, 'projects', 'app-farm', 'project.json'), '{}');
  mkdirSync(join(ws.reposDir, 'app-1', '.git'), { recursive: true });

  // Slot created by pre-defaultResources code: no ios-sim → repair escalation.
  const bare = { machine: 'm', slots: [{ id: 'm-app-1' }] };
  assert.deepEqual(findMissingState(pack, bare, ws), ['slot m-app-1 missing ios-sim resource']);

  // With the resource present the state is complete.
  const complete = {
    machine: 'm',
    slots: [{ id: 'm-app-1', resources: { 'ios-sim': { simulator: 'app-1' } } }],
  };
  assert.deepEqual(findMissingState(pack, complete, ws), []);
});

test('operatorAddedFiles preserves only pack-ignored operator files', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'fs-op-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const src = join(root, 'src');
  const dest = join(root, 'dest');
  // Pack source is a git repo whose .gitignore covers the operator secrets.
  gitPack(src, '.js.env\nwallet-fixture.json\ntasks/\n');
  mkdirSync(join(src, 'fixtures'), { recursive: true });
  mkdirSync(join(dest, 'fixtures'), { recursive: true });
  // Pack ships the .sample template + project.json (tracked, not ignored).
  writeFileSync(join(src, 'project.json'), '{}');
  writeFileSync(join(src, 'fixtures', '.js.env.sample'), 'KEY=');
  // Operator copy: tracked files PLUS filled secrets the pack gitignores.
  writeFileSync(join(dest, 'project.json'), '{}');
  writeFileSync(join(dest, 'fixtures', '.js.env.sample'), 'KEY=');
  writeFileSync(join(dest, 'fixtures', '.js.env'), 'KEY=secret');
  mkdirSync(join(dest, 'fixtures', 'runtime'), { recursive: true });
  writeFileSync(join(dest, 'fixtures', 'runtime', 'wallet-fixture.json'), '{"k":1}');
  // A pack-tracked file the pack later DELETED (dest-only, NOT gitignored):
  // must NOT be preserved — full-replace removes stale pack files.
  writeFileSync(join(dest, 'fixtures', 'legacy-hook.sh'), 'echo old');
  // A dir-symlink must be skipped, not treated as a file (would EISDIR on read).
  symlinkSync(join(dest, 'fixtures', 'runtime'), join(dest, 'linked-runtime'));
  // Gateway run tasks stay in place during the replace, so they are never copied.
  mkdirSync(join(dest, 'tasks', 'feat', 't-1'), { recursive: true });
  writeFileSync(join(dest, 'tasks', 'feat', 't-1', 'TASK.md'), '# task');

  assert.deepEqual(operatorAddedFiles(dest, src).sort(), [
    join('fixtures', '.js.env'),
    join('fixtures', 'runtime', 'wallet-fixture.json'),
  ]);
  // A linked project dir is replaced as a whole, so its ignored task files are carried over.
  symlinkSync(dest, join(root, 'dest-link'));
  assert.deepEqual(operatorAddedFiles(join(root, 'dest-link'), src).sort(), [
    join('fixtures', '.js.env'),
    join('fixtures', 'runtime', 'wallet-fixture.json'),
    join('tasks', 'feat', 't-1', 'TASK.md'),
  ]);
  // Fresh dest (first add) has nothing to preserve.
  assert.deepEqual(operatorAddedFiles(join(root, 'missing'), src), []);
});

test('registerProject re-add preserves operator secrets, refreshes pack files', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'fs-reg-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const ws: Workspace = workspaceAt(join(root, 'ws'));
  const packDir = join(root, 'pack');
  const proj: PackProject = { dir: 'projects/app-farm', platform: 'cli', slots: 1 };
  const noop = { step: () => {}, info: () => {} };

  // Pack source: git repo (so check-ignore works) with project.json (repo_url),
  // a .sample template, a soon-to-be-removed pack file, and a .gitignore that
  // marks .js.env as operator-owned.
  const projSrc = join(packDir, 'projects', 'app-farm');
  gitPack(packDir, 'projects/app-farm/fixtures/.js.env\n');
  mkdirSync(join(projSrc, 'fixtures'), { recursive: true });
  writeFileSync(
    join(projSrc, 'project.json'),
    JSON.stringify({ name: 'app-farm', repo_url: 'https://example.invalid/app.git' }),
  );
  writeFileSync(join(projSrc, 'fixtures', '.js.env.sample'), 'KEY=\n');
  writeFileSync(join(projSrc, 'fixtures', 'legacy-hook.sh'), 'echo old\n');

  const state: WorkspaceState = {
    schema_version: 1,
    source: { mode: 'local', path: packDir },
    machine: 'm',
    pool_file: 'pool/m.json',
    packs: { p: { source: packDir, hash: '', projects: ['app-farm'], slots: [] } },
    pool_migrations: { applied: [] },
  };

  const destFix = join(ws.farmslotDir, 'projects', 'app-farm', 'fixtures');

  // First add lays down the pack (incl. legacy-hook.sh).
  registerProject(proj, packDir, ws, state, 'p', noop);
  const secret = join(destFix, '.js.env');
  writeFileSync(secret, 'KEY=filled-by-operator\n', { mode: 0o600 });

  // Pack update: change a tracked file AND delete a previously-shipped one.
  writeFileSync(join(projSrc, 'fixtures', '.js.env.sample'), 'KEY=\nNEW=\n');
  rmSync(join(projSrc, 'fixtures', 'legacy-hook.sh'));

  registerProject(proj, packDir, ws, state, 'p', noop);
  // Operator secret survives with its mode.
  assert.equal(readFileSync(secret, 'utf-8'), 'KEY=filled-by-operator\n');
  assert.equal(statSync(secret).mode & 0o777, 0o600);
  // Pack-tracked file is refreshed from the pack.
  assert.equal(readFileSync(join(destFix, '.js.env.sample'), 'utf-8'), 'KEY=\nNEW=\n');
  // Pack-deleted file is NOT resurrected (it was tracked, not gitignored).
  assert.equal(existsSync(join(destFix, 'legacy-hook.sh')), false);
  const backups = join(ws.farmslotDir, PACK_SYNC_BACKUPS, 'app-farm');
  const synced = readdirSync(backups);
  assert.ok(
    synced.every((entry) => !entry.endsWith('-preserved')),
    synced.join(', '),
  );

  // The operator overrides a worker default; the pack ships none.
  const installedJson = join(ws.farmslotDir, 'projects', 'app-farm', 'project.json');
  const operator = { 'fix-bug': { runner: 'local', model: 'operator-model' } };
  const withOperator = { ...JSON.parse(readFileSync(installedJson, 'utf-8')), defaults: operator };
  writeFileSync(installedJson, JSON.stringify(withOperator));

  // A sync interrupted after the tree is deleted still has the operator's bytes on disk.
  const unreadable = join(projSrc, 'fixtures', 'unreadable.sh');
  writeFileSync(unreadable, 'echo\n', { mode: 0o000 });
  assert.throws(() => registerProject(proj, packDir, ws, state, 'p', noop), /EACCES/);
  // The hand-edited project.json is also backed up as usual; the stage is the recovery point.
  const [staged, ...more] = readdirSync(backups).filter(
    (entry) => !synced.includes(entry) && entry.endsWith('-preserved'),
  );
  assert.deepEqual(more, []);
  assert.match(staged, /-preserved$/);
  const kept = join(backups, staged, 'fixtures', '.js.env');
  assert.equal(readFileSync(kept, 'utf-8'), 'KEY=filled-by-operator\n');
  assert.equal(statSync(kept).mode & 0o777, 0o600);
  const stagedJson = JSON.parse(readFileSync(join(backups, staged, 'project.json'), 'utf-8'));
  assert.deepEqual(stagedJson.defaults, operator);

  // The retry replays that stage before reading the tree, even over defaults left at the paths,
  // and drops the stage once the sync completes.
  writeFileSync(secret, 'KEY=\n');
  cpSync(join(projSrc, 'project.json'), installedJson);
  rmSync(unreadable);
  const infos: string[] = [];
  const pack: PackJson = { name: 'p', projects: [proj] };
  syncPackProjects(pack, packDir, ws, state, { step: () => {}, info: (m) => infos.push(m) });
  assert.equal(readFileSync(secret, 'utf-8'), 'KEY=filled-by-operator\n');
  assert.equal(statSync(secret).mode & 0o777, 0o600);
  assert.deepEqual(JSON.parse(readFileSync(installedJson, 'utf-8')).defaults, operator);
  assert.ok(infos.some((m) => m.startsWith('restored 2 operator file(s) in projects/app-farm')));
  assert.deepEqual(
    readdirSync(backups).filter((entry) => entry.endsWith('-preserved')),
    [],
  );
});

test('incomplete or pre-replacement stage never overwrites an intact operator file', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'fs-reg-stage-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const ws: Workspace = workspaceAt(join(root, 'ws'));
  const packDir = join(root, 'pack');
  const proj: PackProject = { dir: 'projects/app-farm', platform: 'cli', slots: 1 };
  const noop = { step: () => {}, info: () => {} };
  const projSrc = join(packDir, 'projects', 'app-farm');
  gitPack(packDir, 'projects/app-farm/fixtures/.js.env\n');
  mkdirSync(join(projSrc, 'fixtures'), { recursive: true });
  writeFileSync(
    join(projSrc, 'project.json'),
    JSON.stringify({ name: 'app-farm', repo_url: 'https://example.invalid/app.git' }),
  );
  writeFileSync(join(projSrc, 'fixtures', '.js.env.sample'), 'KEY=\n');
  const state: WorkspaceState = {
    ...stateWith({ p: { source: packDir, hash: '', projects: ['app-farm'], slots: [] } }),
    source: { mode: 'local', path: packDir },
  };
  registerProject(proj, packDir, ws, state, 'p', noop);
  const dest = join(ws.projectsDir, 'app-farm');
  const secret = join(dest, 'fixtures', '.js.env');
  writeFileSync(secret, 'KEY=intact-original\n', { mode: 0o600 });

  // A failure during pre-replace backup (before dest is deleted) must NOT publish a `*-preserved`
  // stage: the installed original is still intact and must never be overwritten by an older stage.
  const unreadableLocal = join(dest, 'local-unreadable.txt');
  writeFileSync(unreadableLocal, 'local\n', { mode: 0o000 });
  const backups = join(ws.farmslotDir, PACK_SYNC_BACKUPS, 'app-farm');
  assert.throws(() => registerProject(proj, packDir, ws, state, 'p', noop), /EACCES/);
  assert.deepEqual(
    existsSync(backups) ? readdirSync(backups).filter((entry) => entry.endsWith('-preserved')) : [],
    [],
  );
  // Operator updates the intact secret before fixing the unreadable file and retrying:
  // without atomic post-backup publication, a published stage would overwrite the newer secret.
  writeFileSync(secret, 'KEY=updated-intact-secret\n', { mode: 0o600 });
  rmSync(unreadableLocal);

  // Also simulate a crash mid-staging leaving an unpublished `.staging` dir with truncated bytes.
  const incompleteTmp = join(backups, '.2026-01-01T00-00-00-000Z-deadbeef-staging', 'fixtures');
  mkdirSync(incompleteTmp, { recursive: true });
  writeFileSync(join(incompleteTmp, '.js.env'), 'KEY=TRUNC', { mode: 0o600 });

  registerProject(proj, packDir, ws, state, 'p', noop);
  assert.equal(readFileSync(secret, 'utf-8'), 'KEY=updated-intact-secret\n');
  assert.equal(statSync(secret).mode & 0o777, 0o600);
});

test('interrupted-stage replay refuses a symlinked project root and preserves the stage', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'fs-reg-replay-root-link-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const ws: Workspace = workspaceAt(join(root, 'ws'));
  const packDir = join(root, 'pack');
  const proj: PackProject = { dir: 'projects/app-farm', platform: 'cli', slots: 1 };
  const noop = { step: () => {}, info: () => {} };
  const projSrc = join(packDir, 'projects', 'app-farm');
  gitPack(packDir, 'projects/app-farm/fixtures/.js.env\n');
  mkdirSync(join(projSrc, 'fixtures'), { recursive: true });
  writeFileSync(
    join(projSrc, 'project.json'),
    JSON.stringify({ name: 'app-farm', repo_url: 'https://example.invalid/app.git' }),
  );
  const state: WorkspaceState = {
    ...stateWith({ p: { source: packDir, hash: '', projects: ['app-farm'], slots: [] } }),
    source: { mode: 'local', path: packDir },
  };
  registerProject(proj, packDir, ws, state, 'p', noop);
  const dest = join(ws.projectsDir, 'app-farm');
  const secret = join(dest, 'fixtures', '.js.env');
  writeFileSync(secret, 'KEY=secret-from-stage\n', { mode: 0o600 });

  // Interrupt sync after replacement starts so a published `*-preserved` stage exists.
  const unreadable = join(projSrc, 'fixtures', 'unreadable.sh');
  writeFileSync(unreadable, 'echo\n', { mode: 0o000 });
  assert.throws(() => registerProject(proj, packDir, ws, state, 'p', noop), /EACCES/);
  rmSync(unreadable);

  const backups = join(ws.farmslotDir, PACK_SYNC_BACKUPS, 'app-farm');
  const stagesBefore = readdirSync(backups).filter((entry) => entry.endsWith('-preserved'));
  assert.equal(stagesBefore.length, 1);

  // Replace the project root itself with a symlink to an outside directory.
  const outside = join(root, 'outside');
  mkdirSync(join(outside, 'fixtures'), { recursive: true });
  const outsideSecret = join(outside, 'fixtures', '.js.env');
  writeFileSync(outsideSecret, 'OUTSIDE=untouched\n', { mode: 0o644 });
  rmSync(dest, { recursive: true, force: true });
  symlinkSync(outside, dest);

  assert.throws(
    () => registerProject(proj, packDir, ws, state, 'p', noop),
    /projects\/app-farm is now a symlink/,
  );
  // Nothing written through the symlink; outside bytes, mode, and the stage all remain intact.
  assert.equal(readFileSync(outsideSecret, 'utf-8'), 'OUTSIDE=untouched\n');
  assert.equal(statSync(outsideSecret).mode & 0o777, 0o644);
  assert.deepEqual(
    readdirSync(backups).filter((entry) => entry.endsWith('-preserved')),
    stagesBefore,
  );
});

test('replay and normal restore publish preserved secrets atomically with their mode', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'fs-reg-atomic-restore-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const ws: Workspace = workspaceAt(join(root, 'ws'));
  const packDir = join(root, 'pack');
  const proj: PackProject = { dir: 'projects/app-farm', platform: 'cli', slots: 1 };
  const noop = { step: () => {}, info: () => {} };
  const projSrc = join(packDir, 'projects', 'app-farm');
  gitPack(packDir, '');
  mkdirSync(join(projSrc, 'fixtures'), { recursive: true });
  writeFileSync(
    join(projSrc, 'project.json'),
    JSON.stringify({
      name: 'app-farm',
      repo_url: 'https://example.invalid/app.git',
      requires: { files: [{ path: 'fixtures/secret.env' }] },
    }),
  );
  // Pack ships a read-only (0400) placeholder at the required file path: an in-place
  // writeFileSync would fail with EACCES instead of atomically renaming a staged sibling.
  writeFileSync(join(projSrc, 'fixtures', 'secret.env'), 'TOKEN=placeholder\n', { mode: 0o400 });
  const state: WorkspaceState = {
    ...stateWith({ p: { source: packDir, hash: '', projects: ['app-farm'], slots: [] } }),
    source: { mode: 'local', path: packDir },
  };
  registerProject(proj, packDir, ws, state, 'p', noop);
  const dest = join(ws.projectsDir, 'app-farm');
  const secret = join(dest, 'fixtures', 'secret.env');
  rmSync(secret);
  writeFileSync(secret, 'TOKEN=operator-secret\n', { mode: 0o400 });

  // Normal restore replaces the pack's 0400 copy atomically and retains 0400 mode.
  registerProject(proj, packDir, ws, state, 'p', noop);
  assert.equal(readFileSync(secret, 'utf-8'), 'TOKEN=operator-secret\n');
  assert.equal(statSync(secret).mode & 0o777, 0o400);
  assert.deepEqual(
    readdirSync(join(dest, 'fixtures')).filter((entry) => entry.endsWith('.tmp')),
    [],
  );

  // Interrupt sync to leave a stage, then place a 0400 file at target and verify replay replaces
  // its inode atomically with the staged bytes and 0400 mode.
  const unreadable = join(projSrc, 'fixtures', 'unreadable.sh');
  writeFileSync(unreadable, 'echo\n', { mode: 0o000 });
  assert.throws(() => registerProject(proj, packDir, ws, state, 'p', noop), /EACCES/);
  rmSync(unreadable);

  mkdirSync(join(dest, 'fixtures'), { recursive: true });
  rmSync(secret, { force: true });
  writeFileSync(secret, 'TOKEN=default-ro\n', { mode: 0o400 });
  const beforeReplayIno = statSync(secret).ino;

  registerProject(proj, packDir, ws, state, 'p', noop);
  assert.equal(readFileSync(secret, 'utf-8'), 'TOKEN=operator-secret\n');
  assert.equal(statSync(secret).mode & 0o777, 0o400);
  assert.notEqual(statSync(secret).ino, beforeReplayIno);
  assert.deepEqual(
    readdirSync(join(dest, 'fixtures')).filter((entry) => entry.endsWith('.tmp')),
    [],
  );
});

test('a pack that now ships a link over a preserved file is refused before any change', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'fs-reg-link-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const ws: Workspace = workspaceAt(join(root, 'ws'));
  const packDir = join(root, 'pack');
  const proj: PackProject = { dir: 'projects/app-farm', platform: 'cli', slots: 1 };
  const noop = { step: () => {}, info: () => {} };
  const projSrc = join(packDir, 'projects', 'app-farm');
  gitPack(packDir, '');
  mkdirSync(join(projSrc, 'fixtures'), { recursive: true });
  writeFileSync(
    join(projSrc, 'project.json'),
    JSON.stringify({
      name: 'app-farm',
      repo_url: 'https://example.invalid/app.git',
      requires: { files: [{ path: 'fixtures/settings.json' }] },
    }),
  );
  writeFileSync(join(projSrc, 'fixtures', 'settings.json'), '{"pack":true}\n');
  const state: WorkspaceState = {
    ...stateWith({ p: { source: packDir, hash: '', projects: ['app-farm'], slots: [] } }),
    source: { mode: 'local', path: packDir },
  };
  registerProject(proj, packDir, ws, state, 'p', noop);
  const settings = join(ws.projectsDir, 'app-farm', 'fixtures', 'settings.json');
  writeFileSync(settings, '{"operator":true}\n');

  // The update turns fixtures into a link to a file the operator's bytes must never reach.
  const elsewhere = join(root, 'elsewhere');
  mkdirSync(elsewhere);
  writeFileSync(join(elsewhere, 'settings.json'), 'other\n');
  rmSync(join(projSrc, 'fixtures'), { recursive: true });
  symlinkSync(elsewhere, join(projSrc, 'fixtures'));
  assert.throws(
    () => registerProject(proj, packDir, ws, state, 'p', noop),
    /ships a link at fixtures where projects\/app-farm keeps the operator file fixtures\/settings\.json/,
  );
  assert.equal(readFileSync(settings, 'utf-8'), '{"operator":true}\n');
  assert.equal(readFileSync(join(elsewhere, 'settings.json'), 'utf-8'), 'other\n');
});

test('a pack re-sync keeps the gateway run task root', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'fs-tasks-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const ws: Workspace = workspaceAt(join(root, 'ws'));
  const packDir = join(root, 'pack');
  const proj: PackProject = { dir: 'projects/app-farm', platform: 'cli', slots: 1 };
  const noop = { step: () => {}, info: () => {} };
  const projSrc = join(packDir, 'projects', 'app-farm');
  // Like the terminal-backend pack, the pack's git does not ignore tasks/.
  gitPack(packDir, 'node_modules/\n');
  mkdirSync(projSrc, { recursive: true });
  writeFileSync(
    join(projSrc, 'project.json'),
    JSON.stringify({ name: 'app-farm', repo_url: 'https://example.invalid/app.git' }),
  );
  writeFileSync(join(projSrc, 'old-hook.sh'), 'echo old\n');
  const state = stateWith({ p: { source: packDir, hash: '', projects: ['app-farm'], slots: [] } });
  const dest = join(ws.farmslotDir, 'projects', 'app-farm');

  registerProject(proj, packDir, ws, state, 'p', noop);
  const inputs = join(dest, 'tasks', 'feat', 'tat-1', 'inputs');
  mkdirSync(inputs, { recursive: true });
  writeFileSync(join(inputs, 'handoff.json'), '{"frozen":true}\n', { mode: 0o600 });
  rmSync(join(projSrc, 'old-hook.sh'));
  // A pack copied from a live project can carry an old snapshot of the same task.
  const packInputs = join(projSrc, 'tasks', 'feat', 'tat-1', 'inputs');
  mkdirSync(packInputs, { recursive: true });
  writeFileSync(join(packInputs, 'handoff.json'), '{"stale":true}\n');

  registerProject(proj, packDir, ws, state, 'p', noop);
  assert.equal(readFileSync(join(inputs, 'handoff.json'), 'utf-8'), '{"frozen":true}\n');
  assert.equal(statSync(join(inputs, 'handoff.json')).mode & 0o777, 0o600);
  // Pack content is still fully replaced.
  assert.equal(existsSync(join(dest, 'old-hook.sh')), false);

  // A pack entry named tasks that is a file is skipped as well.
  rmSync(join(projSrc, 'tasks'), { recursive: true });
  writeFileSync(join(projSrc, 'tasks'), 'not a folder\n');
  registerProject(proj, packDir, ws, state, 'p', noop);
  assert.equal(existsSync(join(dest, 'project.json')), true);
  assert.equal(readFileSync(join(inputs, 'handoff.json'), 'utf-8'), '{"frozen":true}\n');

  // A linked project dir is replaced as a whole; nothing inside its target is deleted.
  const outside = join(root, 'outside');
  mkdirSync(outside);
  writeFileSync(join(outside, 'keep.txt'), 'keep');
  rmSync(dest, { recursive: true, force: true });
  symlinkSync(outside, dest);
  registerProject(proj, packDir, ws, state, 'p', noop);
  assert.equal(readFileSync(join(outside, 'keep.txt'), 'utf-8'), 'keep');
  assert.equal(statSync(dest).isDirectory() && !lstatSync(dest).isSymbolicLink(), true);
});

/** A git pack (tasks/ and learnings/ not ignored, like the terminal-backend pack) with one project. */
function resyncFixture(t: { after: (fn: () => void) => void }, prefix: string) {
  const root = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const ws: Workspace = workspaceAt(join(root, 'ws'));
  const packDir = join(root, 'pack');
  const src = join(packDir, 'projects', 'app-farm');
  gitPack(packDir, 'node_modules/\n');
  mkdirSync(join(src, 'templates'), { recursive: true });
  writeFileSync(join(src, 'project.json'), JSON.stringify({ name: 'app-farm' }));
  writeFileSync(join(src, 'templates', 'worker.md'), 'v1\n');
  const infos: string[] = [];
  const proj: PackProject = {
    dir: 'projects/app-farm',
    platform: 'cli',
    slots: 1,
    repo_url: 'https://example.invalid/app.git',
  };
  const state = stateWith({ p: { source: packDir, hash: '', projects: ['app-farm'], slots: [] } });
  const sync = () =>
    registerProject(proj, packDir, ws, state, 'p', { step: () => {}, info: (m) => infos.push(m) });
  const dest = join(ws.farmslotDir, 'projects', 'app-farm');
  return { root, ws, src, dest, infos, sync, proj, packDir, state };
}

test('a pack re-sync keeps operator project.defaults and merges new pack flows', (t) => {
  const f = resyncFixture(t, 'fs-defaults-');
  const packDefaults = { 'fix-bug': { runner: 'pack-runner', model: 'pack-model' } };
  writeFileSync(
    join(f.src, 'project.json'),
    JSON.stringify({ name: 'app-farm', defaults: packDefaults }),
  );
  f.sync();
  const installed = () => JSON.parse(readFileSync(join(f.dest, 'project.json'), 'utf-8'));
  // Untouched defaults install as the pack ships them, a re-sync backs nothing up and keeps
  // nothing worth reporting.
  f.sync();
  assert.deepEqual(installed().defaults, packDefaults);
  assert.equal(existsSync(join(f.ws.farmslotDir, PACK_SYNC_BACKUPS)), false);
  assert.equal(f.infos.filter((m) => m.startsWith('kept operator defaults')).length, 0);

  const operator = { runner: 'local', model: 'operator-model' };
  writeFileSync(
    join(f.dest, 'project.json'),
    JSON.stringify({ ...installed(), defaults: { 'fix-bug': operator } }),
  );
  // The pack ships a new flow, a changed pack-owned key and a changed template.
  writeFileSync(
    join(f.src, 'project.json'),
    JSON.stringify({
      name: 'app-farm',
      default_branch: 'next',
      defaults: { ...packDefaults, review: { runner: 'pack-runner', model: 'pack-model' } },
    }),
  );
  writeFileSync(join(f.src, 'templates', 'worker.md'), 'v2\n');
  const pack: PackJson = { name: 'p', projects: [f.proj] };
  const infos: string[] = [];
  syncPackProjects(pack, f.packDir, f.ws, f.state, { step: () => {}, info: (m) => infos.push(m) });
  // The kept override is named, so a model the pack has since retired stays visible.
  assert.ok(
    infos.includes(
      'kept operator defaults for fix-bug in projects/app-farm/project.json: the pack ships different or no defaults',
    ),
    infos.join('\n'),
  );

  const after = installed();
  assert.deepEqual(after.defaults, {
    'fix-bug': operator,
    review: { runner: 'pack-runner', model: 'pack-model' },
  });
  assert.equal(after.default_branch, 'next');
  assert.equal(after.repo_url, 'https://example.invalid/app.git');
  assert.equal(readFileSync(join(f.dest, 'templates', 'worker.md'), 'utf-8'), 'v2\n');
  // Idempotent: a second sync changes nothing and backs nothing more up.
  const before = readFileSync(join(f.dest, 'project.json'), 'utf-8');
  const backups = readdirSync(join(f.ws.farmslotDir, PACK_SYNC_BACKUPS, 'app-farm'));
  f.sync();
  assert.equal(readFileSync(join(f.dest, 'project.json'), 'utf-8'), before);
  assert.deepEqual(readdirSync(join(f.ws.farmslotDir, PACK_SYNC_BACKUPS, 'app-farm')), backups);
});

test('a pack that ships project.json as a link is refused before anything is replaced', (t) => {
  const f = resyncFixture(t, 'fs-json-link-');
  f.sync();
  // The installed copy carries the pack repo_url and an operator default.
  const installedPath = join(f.dest, 'project.json');
  const operator = { 'fix-bug': { runner: 'local', model: 'operator-model' } };
  const installed = { ...JSON.parse(readFileSync(installedPath, 'utf-8')), defaults: operator };
  writeFileSync(installedPath, JSON.stringify(installed));
  const before = readFileSync(installedPath);
  const target = join(f.root, 'shared.json');
  writeFileSync(target, JSON.stringify({ name: 'app-farm' }));
  rmSync(join(f.src, 'project.json'));
  symlinkSync(target, join(f.src, 'project.json'));
  writeFileSync(join(f.src, 'templates', 'worker.md'), 'v2\n');
  const pack: PackJson = { name: 'p', projects: [f.proj] };
  const sync = () =>
    syncPackProjects(pack, f.packDir, f.ws, f.state, { step: () => {}, info: () => {} });
  assert.throws(sync, /ships .*project\.json as a link/);
  // Nothing was staged, deleted or copied: the installed tree and the link target are untouched.
  assert.deepEqual(readFileSync(installedPath), before);
  assert.equal(readFileSync(join(f.dest, 'templates', 'worker.md'), 'utf-8'), 'v1\n');
  assert.equal(readFileSync(target, 'utf-8'), JSON.stringify({ name: 'app-farm' }));
  assert.equal(existsSync(join(f.ws.farmslotDir, PACK_SYNC_BACKUPS)), false);

  // A corrected pack syncs cleanly and keeps the operator default.
  rmSync(join(f.src, 'project.json'));
  writeFileSync(join(f.src, 'project.json'), JSON.stringify({ name: 'app-farm' }));
  sync();
  const after = JSON.parse(readFileSync(installedPath, 'utf-8'));
  assert.deepEqual(after.defaults, operator);
  assert.equal(after.repo_url, 'https://example.invalid/app.git');
  assert.equal(readFileSync(join(f.dest, 'templates', 'worker.md'), 'utf-8'), 'v2\n');
  assert.deepEqual(
    readdirSync(join(f.ws.farmslotDir, PACK_SYNC_BACKUPS, 'app-farm')).filter((e) =>
      e.endsWith('-preserved'),
    ),
    [],
  );
});

test('a pack re-sync keeps curated learnings', (t) => {
  const f = resyncFixture(t, 'fs-learnings-');
  f.sync();
  const learnings = join(f.dest, 'learnings', 'LEARNINGS.md');
  mkdirSync(join(f.dest, 'learnings'));
  writeFileSync(learnings, '- curated by hand\n');
  // The pack changes, and now ships learnings of its own.
  writeFileSync(join(f.src, 'templates', 'worker.md'), 'v2\n');
  mkdirSync(join(f.src, 'learnings'));
  writeFileSync(join(f.src, 'learnings', 'LEARNINGS.md'), '- from the pack\n');

  f.sync();
  assert.equal(readFileSync(learnings, 'utf-8'), '- curated by hand\n');
  assert.equal(readFileSync(join(f.dest, 'templates', 'worker.md'), 'utf-8'), 'v2\n');
  // A project without learnings of its own gets the pack's.
  rmSync(join(f.dest, 'learnings'), { recursive: true });
  f.sync();
  assert.equal(readFileSync(learnings, 'utf-8'), '- from the pack\n');
});

test('a pack re-sync backs up every file it replaces or removes', (t) => {
  const f = resyncFixture(t, 'fs-backup-');
  f.sync();
  // Unchanged files (project.json as installed, repo_url filled in) need no backup.
  f.sync();
  assert.equal(existsSync(join(f.ws.farmslotDir, PACK_SYNC_BACKUPS)), false);

  // An accepted improvement, a hand edit of project.json and a note the pack does not ship.
  writeFileSync(join(f.dest, 'templates', 'worker.md'), 'v1 plus an accepted improvement\n');
  const edited = { ...JSON.parse(readFileSync(join(f.dest, 'project.json'), 'utf-8')), x: 1 };
  writeFileSync(join(f.dest, 'project.json'), JSON.stringify(edited));
  writeFileSync(join(f.dest, 'notes.md'), 'mine\n');
  // Links (to a dir outside, and dangling), and a dir where the pack now ships a file.
  const outside = join(f.root, 'outside');
  mkdirSync(outside);
  writeFileSync(join(outside, 'keep.txt'), 'keep\n');
  symlinkSync(outside, join(f.dest, 'linked-dir'));
  symlinkSync('missing-target', join(f.dest, 'dangling'));
  mkdirSync(join(f.dest, 'extra'));
  writeFileSync(join(f.dest, 'extra', 'inner.txt'), 'inner\n');
  writeFileSync(join(f.src, 'extra'), 'now a file\n');
  writeFileSync(join(f.src, 'templates', 'worker.md'), 'v2\n');

  f.sync();
  // The pack wins...
  assert.equal(readFileSync(join(f.dest, 'templates', 'worker.md'), 'utf-8'), 'v2\n');
  assert.equal(existsSync(join(f.dest, 'notes.md')), false);
  assert.equal(JSON.parse(readFileSync(join(f.dest, 'project.json'), 'utf-8')).x, undefined);
  // ...and every local version is kept aside, with the count printed.
  const [stamp, ...more] = readdirSync(join(f.ws.farmslotDir, PACK_SYNC_BACKUPS, 'app-farm'));
  assert.deepEqual(more, []);
  const backup = join(f.ws.farmslotDir, PACK_SYNC_BACKUPS, 'app-farm', stamp);
  assert.equal(
    readFileSync(join(backup, 'templates', 'worker.md'), 'utf-8'),
    'v1 plus an accepted improvement\n',
  );
  assert.equal(JSON.parse(readFileSync(join(backup, 'project.json'), 'utf-8')).x, 1);
  assert.equal(readFileSync(join(backup, 'notes.md'), 'utf-8'), 'mine\n');
  assert.equal(readlinkSync(join(backup, 'linked-dir')), outside);
  assert.equal(readlinkSync(join(backup, 'dangling')), 'missing-target');
  assert.equal(readFileSync(join(backup, 'extra', 'inner.txt'), 'utf-8'), 'inner\n');
  assert.equal(readFileSync(join(f.dest, 'extra'), 'utf-8'), 'now a file\n');
  assert.equal(readFileSync(join(outside, 'keep.txt'), 'utf-8'), 'keep\n');
  assert.ok(
    f.infos.includes(
      `backed up 6 file(s) the pack sync replaced or removed in projects/app-farm to ${PACK_SYNC_BACKUPS}/app-farm/${stamp}`,
    ),
    f.infos.join('\n'),
  );
});

test('projectAdd --no-setup --project registers selected slots without setup/preflight', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'fs-add-deferred-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const ws: Workspace = workspaceAt(join(root, 'ws'));
  mkdirSync(ws.root, { recursive: true });
  mkdirSync(join(ws.farmslotDir, 'pool'), { recursive: true });
  mkdirSync(ws.reposDir, { recursive: true });
  writeFileSync(
    join(ws.farmslotDir, 'pool', 'm.json'),
    JSON.stringify({ machine: 'm', host: 'localhost', ssh_user: 'me', slots: [] }, null, 2),
  );
  writeFileSync(ws.statePath, JSON.stringify(stateWith({}), null, 2));

  const scriptsDir = join(ws.farmslotDir, 'scripts');
  mkdirSync(scriptsDir, { recursive: true });
  writeFileSync(
    join(scriptsDir, 'sync-fixtures.sh'),
    '#!/usr/bin/env bash\ntouch "$PWD/synced-$2"\n',
  );
  writeFileSync(
    join(scriptsDir, 'write-runtime-context.sh'),
    `#!/usr/bin/env bash
repo=""
runtime_dir="temp/runtime"
args="$*"
while [ "$#" -gt 0 ]; do
  case "$1" in
    --repo) repo="$2"; shift 2 ;;
    --runtime-dir) runtime_dir="$2"; shift 2 ;;
    *) shift ;;
  esac
done
mkdir -p "$repo/$runtime_dir"
printf '%s\\n' "$args" > "$repo/$runtime_dir/context.args"
printf '{}\\n' > "$repo/$runtime_dir/agentic-runtime.json"
`,
  );
  writeFileSync(
    join(scriptsDir, 'setup-slot.sh'),
    '#!/usr/bin/env bash\necho setup should not run >&2\nexit 42\n',
  );
  writeFileSync(
    join(scriptsDir, 'preflight-slot.sh'),
    '#!/usr/bin/env bash\necho preflight should not run >&2\nexit 43\n',
  );
  chmodSync(join(scriptsDir, 'sync-fixtures.sh'), 0o755);
  chmodSync(join(scriptsDir, 'write-runtime-context.sh'), 0o755);
  chmodSync(join(scriptsDir, 'setup-slot.sh'), 0o755);
  chmodSync(join(scriptsDir, 'preflight-slot.sh'), 0o755);

  const repo = join(root, 'repo');
  mkdirSync(repo, { recursive: true });
  // The pack's default_branch, so the cloned slot can check it out.
  spawnSync('git', ['init', '-q', '-b', 'master'], { cwd: repo });
  writeFileSync(join(repo, 'README.md'), 'fixture repo\n');
  spawnSync('git', ['add', '.'], { cwd: repo });
  spawnSync(
    'git',
    ['-c', 'user.email=a@example.com', '-c', 'user.name=A', 'commit', '-qm', 'init'],
    { cwd: repo },
  );

  const pack = join(root, 'pack');
  for (const name of ['app-farm', 'other-farm']) {
    const projectDir = join(pack, 'projects', name);
    mkdirSync(join(projectDir, 'setup'), { recursive: true });
    writeFileSync(
      join(projectDir, 'project.json'),
      JSON.stringify(
        {
          name,
          repo_url: repo,
          default_branch: 'master',
          qa: {
            default_profile: 'smoke',
            profiles: [{ id: 'smoke', title: 'Smoke', template_id: 'qa/default' }],
          },
          paths: { runtime_dir: 'temp/recipe/runtime' },
        },
        null,
        2,
      ),
    );
    writeFileSync(join(projectDir, 'setup', 'cli.sh'), '#!/usr/bin/env bash\n');
  }
  writeFileSync(
    join(pack, 'pack.json'),
    JSON.stringify(
      {
        name: 'team-pack',
        projects: [
          { dir: 'projects/app-farm', platform: 'cli', slots: 1, short: 'app' },
          { dir: 'projects/other-farm', platform: 'cli', slots: 1, short: 'other' },
        ],
      },
      null,
      2,
    ),
  );

  const result = projectAdd(
    pack,
    ws,
    { step: () => {}, info: () => {} },
    { noSetup: true, projects: ['app-farm'] },
  );
  assert.equal(result.deferredSetup, true);
  assert.deepEqual(result.slots, ['m-app-1']);
  assert.equal(existsSync(join(ws.reposDir, 'app-1', '.git')), true);
  assert.equal(existsSync(join(ws.reposDir, 'other-1', '.git')), false);
  assert.equal(existsSync(join(ws.farmslotDir, 'synced-m-app-1')), true);
  assert.equal(
    existsSync(join(ws.reposDir, 'app-1', 'temp/recipe/runtime/agentic-runtime.json')),
    true,
  );
  const contextArgs = readFileSync(
    join(ws.reposDir, 'app-1', 'temp/recipe/runtime/context.args'),
    'utf-8',
  );
  assert.match(contextArgs, /--slot-id m-app-1/);
  assert.match(contextArgs, /--machine m/);
  assert.match(contextArgs, /--project app-farm/);
  assert.match(contextArgs, /--watcher-port 9300/);
  assert.match(contextArgs, /--metro-port 9301/);
  assert.doesNotMatch(contextArgs, /--metro-port 9300/);
  assert.match(contextArgs, /--runtime-dir temp\/recipe\/runtime/);
  assert.doesNotMatch(contextArgs, /--simulator/);
  assert.doesNotMatch(contextArgs, /--adb-serial/);
  const runtimeDir = join(ws.reposDir, 'app-1', 'temp/recipe/runtime');
  writeFileSync(
    join(runtimeDir, 'agentic-runtime.json'),
    JSON.stringify({ simulator: 'prepared-sim', adb_serial: 'prepared-adb' }, null, 2),
  );
  writeFileSync(join(runtimeDir, 'context.args'), 'prepared context\n');

  let state = JSON.parse(readFileSync(ws.statePath, 'utf-8')) as WorkspaceState;
  const registeredPool = JSON.parse(
    readFileSync(join(ws.farmslotDir, 'pool', 'm.json'), 'utf-8'),
  ) as PoolConfig;
  assert.deepEqual(registeredPool.slots[0].resources?.['dev-server'], {
    port: 9300,
    metro_port: 9301,
  });
  assert.deepEqual(state.packs['team-pack'].projects, ['app-farm']);
  assert.deepEqual(state.packs['team-pack'].slots, ['m-app-1']);
  assert.equal(state.packs['team-pack'].hash, '');

  writeFileSync(join(scriptsDir, 'setup-slot.sh'), '#!/usr/bin/env bash\ntouch "$PWD/setup-$1"\n');
  writeFileSync(
    join(scriptsDir, 'preflight-slot.sh'),
    '#!/usr/bin/env bash\ntouch "$PWD/preflight-$1"\n',
  );
  chmodSync(join(scriptsDir, 'setup-slot.sh'), 0o755);
  chmodSync(join(scriptsDir, 'preflight-slot.sh'), 0o755);

  const fullSubset = projectAdd(
    pack,
    ws,
    { step: () => {}, info: () => {} },
    { projects: ['app-farm'] },
  );
  assert.equal(fullSubset.deferredSetup, false);
  assert.equal(existsSync(join(ws.farmslotDir, 'setup-m-app-1')), true);
  assert.equal(existsSync(join(ws.farmslotDir, 'preflight-m-app-1')), true);
  assert.deepEqual(JSON.parse(readFileSync(join(runtimeDir, 'agentic-runtime.json'), 'utf-8')), {
    simulator: 'prepared-sim',
    adb_serial: 'prepared-adb',
  });
  assert.equal(readFileSync(join(runtimeDir, 'context.args'), 'utf-8'), 'prepared context\n');
  state = JSON.parse(readFileSync(ws.statePath, 'utf-8')) as WorkspaceState;
  assert.equal(state.packs['team-pack'].hash, '');

  const fullPack = projectAdd(pack, ws, { step: () => {}, info: () => {} });
  assert.deepEqual(fullPack.slots, ['m-app-1', 'm-other-1']);
  state = JSON.parse(readFileSync(ws.statePath, 'utf-8')) as WorkspaceState;
  const completedHash = state.packs['team-pack'].hash;
  assert.notEqual(completedHash, '');

  rmSync(join(ws.reposDir, 'other-1'), { recursive: true });
  const subsetNoop = projectAdd(
    pack,
    ws,
    { step: () => {}, info: () => {} },
    { projects: ['app'] },
  );
  assert.equal(subsetNoop.action, 'noop');
  state = JSON.parse(readFileSync(ws.statePath, 'utf-8')) as WorkspaceState;
  assert.equal(state.packs['team-pack'].hash, completedHash);

  // An unchanged pack still verifies its slot repos: one narrowed after it was
  // added (a single-branch refspec) cannot prepare.
  spawnSync('git', [
    '-C',
    join(ws.reposDir, 'app-1'),
    'config',
    'remote.origin.fetch',
    '+refs/heads/feature:refs/remotes/origin/feature',
  ]);
  const narrowed = projectAdd(pack, ws, { step: () => {}, info: () => {} }, { projects: ['app'] });
  assert.equal(narrowed.action, 'noop');
  assert.match(narrowed.failures[0] ?? '', /does not fetch default branch 'master'/);
});

test('projectAdd refuses an existing single-branch slot clone that cannot check out main', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'fs-add-single-branch-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (cwd: string, ...args: string[]): void => {
    const result = spawnSync(
      'git',
      ['-c', 'user.email=a@example.com', '-c', 'user.name=A', ...args],
      { cwd, encoding: 'utf-8' },
    );
    assert.equal(result.status, 0, result.stderr);
  };

  const ws: Workspace = workspaceAt(join(root, 'ws'));
  mkdirSync(join(ws.farmslotDir, 'pool'), { recursive: true });
  mkdirSync(ws.reposDir, { recursive: true });
  writeFileSync(
    join(ws.farmslotDir, 'pool', 'm.json'),
    JSON.stringify({ machine: 'm', host: 'localhost', ssh_user: 'me', slots: [] }, null, 2),
  );
  writeFileSync(ws.statePath, JSON.stringify(stateWith({}), null, 2));

  const repo = join(root, 'repo');
  git(root, 'init', '-q', '-b', 'main', repo);
  git(repo, 'commit', '-q', '--allow-empty', '-m', 'main');
  git(repo, 'checkout', '-q', '-b', 'release/8.14.0');
  git(repo, 'commit', '-q', '--allow-empty', '-m', 'release');
  const slotRepo = join(ws.reposDir, 'app-1');
  git(root, 'clone', '-q', '--single-branch', '--branch', 'release/8.14.0', repo, slotRepo);

  const pack = join(root, 'pack');
  const projectDir = join(pack, 'projects', 'app-farm');
  mkdirSync(join(projectDir, 'setup'), { recursive: true });
  writeFileSync(
    join(projectDir, 'project.json'),
    JSON.stringify({
      name: 'app-farm',
      repo_url: repo,
      default_branch: 'main',
      qa: {
        default_profile: 'smoke',
        profiles: [{ id: 'smoke', title: 'Smoke', template_id: 'qa/default' }],
      },
    }),
  );
  writeFileSync(join(projectDir, 'setup', 'cli.sh'), '#!/usr/bin/env bash\n');
  writeFileSync(
    join(pack, 'pack.json'),
    JSON.stringify({
      name: 'team-pack',
      projects: [{ dir: 'projects/app-farm', platform: 'cli', slots: 1, short: 'app' }],
    }),
  );

  const result = projectAdd(pack, ws, { step: () => {}, info: () => {} }, { noSetup: true });
  assert.equal(result.failures.length, 1);
  assert.match(
    result.failures[0],
    /^app-farm: slot repo .*app-1: origin fetch refspec \+refs\/heads\/release\/8\.14\.0:refs\/remotes\/origin\/release\/8\.14\.0 does not fetch default branch 'main'/,
  );
});

test('registration preserves relative tool pins and repairs only previously converted owned links', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'fs-relative-pins-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const ws = workspaceAt(join(root, 'ws'));
  const packDir = join(root, 'pack');
  const proj: PackProject = { dir: 'projects/app-farm', platform: 'cli', slots: 1 };
  const src = join(packDir, proj.dir);
  mkdirSync(join(src, 'fixtures'), { recursive: true });
  mkdirSync(join(src, 'setup'));
  writeFileSync(
    join(src, 'project.json'),
    JSON.stringify({ repo_url: 'https://example.invalid/app.git' }),
  );
  writeFileSync(join(src, 'setup/node-tool-versions'), 'nodejs 22.22.1\n');
  symlinkSync('../setup/node-tool-versions', join(src, 'fixtures/.tool-versions'));
  const state = stateWith({
    p: { source: packDir, hash: 'same', projects: ['app-farm'], slots: [] },
  });
  const progress = { step: () => {}, info: () => {} };
  registerProject(proj, packDir, ws, state, 'p', progress);
  const dest = join(ws.farmslotDir, 'projects/app-farm');
  const pin = join(dest, 'fixtures/.tool-versions');
  assert.equal(readlinkSync(pin), '../setup/node-tool-versions');
  rmSync(dest, { recursive: true });
  cpSync(src, dest, { recursive: true });
  assert.ok(
    [
      join(src, 'setup/node-tool-versions'),
      realpathSync(join(src, 'setup/node-tool-versions')),
    ].includes(readlinkSync(pin)),
  );
  writeFileSync(join(dest, 'operator.private'), 'operator value');
  assert.equal(repairRegisteredProjectLinks(proj, packDir, ws, state, 'p'), 1);
  assert.equal(readlinkSync(pin), '../setup/node-tool-versions');
  assert.equal(readFileSync(join(dest, 'operator.private'), 'utf8'), 'operator value');
  assert.equal(repairRegisteredProjectLinks(proj, packDir, ws, state, 'p'), 0);
  rmSync(pin);
  symlinkSync(join(src, 'setup/node-tool-versions'), pin);
  assert.equal(repairRegisteredProjectLinks(proj, packDir, ws, state, 'p'), 1);
  assert.equal(readlinkSync(pin), '../setup/node-tool-versions');
  rmSync(pin);
  symlinkSync(join(root, 'operator-pin'), pin);
  assert.equal(repairRegisteredProjectLinks(proj, packDir, ws, state, 'p'), 0);
  assert.equal(readlinkSync(pin), join(root, 'operator-pin'));
});

test('projectAdd bootstraps state, adopts a checkout, clones the rest by reference and scaffolds samples', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'fs-add-adopt-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const ws: Workspace = workspaceAt(join(root, 'ws'));
  const scriptsDir = join(ws.farmslotDir, 'scripts');
  mkdirSync(scriptsDir, { recursive: true });
  for (const script of ['sync-fixtures.sh', 'setup-slot.sh', 'preflight-slot.sh']) {
    writeFileSync(join(scriptsDir, script), '#!/usr/bin/env bash\n');
    chmodSync(join(scriptsDir, script), 0o755);
  }
  const git = (...args: string[]) =>
    assert.equal(
      spawnSync('git', ['-c', 'user.email=a@example.com', '-c', 'user.name=A', ...args]).status,
      0,
    );
  const repo = join(root, 'repo.git');
  git('init', '-q', '-b', 'main', join(root, 'src'));
  writeFileSync(join(root, 'src', 'tracked.txt'), 'base\n');
  git('-C', join(root, 'src'), 'add', 'tracked.txt');
  git('-C', join(root, 'src'), 'commit', '-q', '-m', 'init');
  git('clone', '-q', '--bare', join(root, 'src'), repo);
  const teammate = join(root, 'teammate');
  git('clone', '-q', repo, teammate);

  const pack = join(root, 'pack');
  const projectDir = join(pack, 'projects', 'app-farm');
  mkdirSync(join(projectDir, 'setup'), { recursive: true });
  mkdirSync(join(projectDir, 'fixtures'));
  writeFileSync(join(projectDir, 'setup', 'cli.sh'), '#!/usr/bin/env bash\n');
  writeFileSync(join(projectDir, 'fixtures', '.env.sample'), 'TOKEN=changeme\n');
  // The pack ships this required file itself (a default the operator then edits).
  writeFileSync(join(projectDir, 'fixtures', 'settings.json'), '{"pack":true}\n');
  writeFileSync(
    join(projectDir, 'project.json'),
    JSON.stringify({
      name: 'app-farm',
      repo_url: repo,
      default_branch: 'main',
      qa: {
        default_profile: 'smoke',
        profiles: [{ id: 'smoke', title: 'Smoke', template_id: 'qa/default' }],
      },
      requires: {
        files: [
          { path: 'fixtures/.env', sample: 'fixtures/.env.sample', secret: true },
          { path: 'fixtures/settings.json' },
        ],
      },
    }),
  );
  writeFileSync(
    join(pack, 'pack.json'),
    JSON.stringify({
      name: 'team',
      projects: [{ dir: 'projects/app-farm', platform: 'cli', slots: 2, short: 'app' }],
    }),
  );

  assert.throws(
    () =>
      projectAdd(pack, ws, { step: () => {}, info: () => {} }, { noSetup: true, adopt: [root] }),
    /--adopt .*: not a git checkout/,
  );
  const add = () =>
    projectAdd(pack, ws, { step: () => {}, info: () => {} }, { noSetup: true, adopt: [teammate] });
  // Takeover refuses anything the slot lifecycle could discard, before any mutation.
  writeFileSync(join(teammate, 'notes.txt'), 'wip\n');
  assert.throws(add, /1 uncommitted or untracked path\(s\), e\.g\. notes\.txt/);
  rmSync(join(teammate, 'notes.txt'));
  git('-C', teammate, 'commit', '-q', '--allow-empty', '-m', 'local only');
  assert.throws(add, /local commits on main are on no remote/);
  git('-C', teammate, 'checkout', '-q', '--detach');
  git('-C', teammate, 'branch', '-q', '-f', 'main', 'origin/main');
  assert.throws(add, /the commit checked out at HEAD is on no remote/);
  git('-C', teammate, 'checkout', '-q', 'main');
  git('-C', teammate, 'update-index', '--skip-worktree', 'tracked.txt');
  writeFileSync(join(teammate, 'tracked.txt'), 'hidden edit\n');
  assert.throws(
    add,
    /1 path\(s\) are marked skip-worktree or assume-unchanged, e\.g\. tracked\.txt/,
  );
  git('-C', teammate, 'update-index', '--no-skip-worktree', 'tracked.txt');
  git('-C', teammate, 'update-index', '--assume-unchanged', 'tracked.txt');
  assert.throws(add, /1 path\(s\) are marked skip-worktree or assume-unchanged/);
  git('-C', teammate, 'update-index', '--no-assume-unchanged', 'tracked.txt');
  git('-C', teammate, 'checkout', '-q', '--', 'tracked.txt');
  git('-C', teammate, 'worktree', 'add', '-q', join(root, 'teammate-wt'), '-b', 'wt');
  assert.throws(add, /1 linked worktree\(s\) use this repository/);
  git('-C', teammate, 'worktree', 'remove', join(root, 'teammate-wt'));
  git('-C', teammate, 'branch', '-q', '-D', 'wt');
  assert.throws(
    () =>
      assertTakeoverSafe(realpathSync(teammate), 'm-app-1', {
        slots: [{ id: 'm-other-1', repo: teammate }],
      }),
    /slot m-other-1 already uses it/,
  );
  // Refusals happen before the pack claims anything.
  assert.deepEqual((JSON.parse(readFileSync(ws.statePath, 'utf-8')) as WorkspaceState).packs, {});
  const result = projectAdd(
    pack,
    ws,
    { step: () => {}, info: () => {} },
    { noSetup: true, adopt: [teammate] },
  );
  assert.deepEqual(result.failures, []);
  const state = JSON.parse(readFileSync(ws.statePath, 'utf-8')) as WorkspaceState;
  const pool = JSON.parse(
    readFileSync(join(ws.farmslotDir, state.pool_file), 'utf-8'),
  ) as PoolConfig;
  const repos = Object.fromEntries(
    pool.slots.map((slot) => [slot.id.split('-').slice(-2).join('-'), slot.repo]),
  );
  assert.equal(repos['app-1'], realpathSync(teammate));
  assert.equal(repos['app-2'], join(ws.reposDir, 'app-2'));
  assert.equal(
    existsSync(join(ws.reposDir, 'app-2', '.git', 'objects', 'info', 'alternates')),
    false,
  );
  const env = join(ws.projectsDir, 'app-farm', 'fixtures', '.env');
  assert.equal(readFileSync(env, 'utf-8'), 'TOKEN=changeme\n');
  assert.equal(statSync(env).mode & 0o777, 0o600);

  // The pack does not gitignore the filled file; requires.files still keeps it on a re-add,
  // and an edited required file the pack also ships keeps the operator's copy.
  const settings = join(ws.projectsDir, 'app-farm', 'fixtures', 'settings.json');
  assert.equal(readFileSync(settings, 'utf-8'), '{"pack":true}\n');
  writeFileSync(env, 'TOKEN=real\n');
  writeFileSync(settings, '{"operator":true}\n');
  projectAdd(pack, ws, { step: () => {}, info: () => {} }, { noSetup: true, adopt: [teammate] });
  assert.equal(readFileSync(env, 'utf-8'), 'TOKEN=real\n');
  assert.equal(readFileSync(settings, 'utf-8'), '{"operator":true}\n');
});

test('assertTakeoverSafe reads git listings larger than the 1 MiB spawnSync default', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'fs-adopt-big-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const git = (...args: string[]): void => {
    assert.equal(spawnSync('git', ['-C', dir, ...args]).status, 0, `git ${args.join(' ')}`);
  };
  git('init', '-q', '-b', 'main');
  // 1.5k tracked paths of ~900 chars: `git ls-files -v` prints ~1.3 MiB.
  const deep = join(dir, 'a'.repeat(220), 'b'.repeat(220), 'c'.repeat(220));
  mkdirSync(deep, { recursive: true });
  for (let i = 0; i < 1500; i++) writeFileSync(join(deep, `${i}-${'x'.repeat(220)}`), '');
  git('add', '-A');
  git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'big');
  git('update-ref', 'refs/remotes/origin/main', 'HEAD');
  const listing = spawnSync('git', ['-C', dir, 'ls-files', '-v'], { maxBuffer: 1 << 30 });
  assert.ok(listing.stdout.length > 1.2 * 1024 * 1024, `${listing.stdout.length} bytes`);
  assert.doesNotThrow(() => assertTakeoverSafe(realpathSync(dir), 'm-app-1', { slots: [] }));
});

test('projectAdd clones blobless instead of borrowing from a shallow --reference checkout', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'fs-add-shallow-ref-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const ws: Workspace = workspaceAt(join(root, 'ws'));
  const scriptsDir = join(ws.farmslotDir, 'scripts');
  mkdirSync(scriptsDir, { recursive: true });
  for (const script of ['sync-fixtures.sh', 'setup-slot.sh', 'preflight-slot.sh']) {
    writeFileSync(join(scriptsDir, script), '#!/usr/bin/env bash\n');
    chmodSync(join(scriptsDir, script), 0o755);
  }
  const git = (...args: string[]) => {
    const result = spawnSync(
      'git',
      ['-c', 'user.email=a@example.com', '-c', 'user.name=A', ...args],
      {
        encoding: 'utf-8',
      },
    );
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  git('init', '-q', '-b', 'main', join(root, 'src'));
  for (const n of [1, 2]) {
    writeFileSync(join(root, 'src', 'tracked.txt'), `rev ${n}\n`);
    git('-C', join(root, 'src'), 'add', 'tracked.txt');
    git('-C', join(root, 'src'), 'commit', '-q', '-m', `rev ${n}`);
  }
  const repo = join(root, 'repo.git');
  git('clone', '-q', '--bare', join(root, 'src'), repo);
  git('-C', repo, 'config', 'uploadpack.allowFilter', 'true');
  const shallowRef = join(root, 'shallow-ref');
  git('clone', '-q', '--depth', '1', `file://${repo}`, shallowRef);
  assert.equal(git('-C', shallowRef, 'rev-parse', '--is-shallow-repository'), 'true');

  const pack = join(root, 'pack');
  const projectDir = join(pack, 'projects', 'app-farm');
  mkdirSync(join(projectDir, 'setup'), { recursive: true });
  writeFileSync(join(projectDir, 'setup', 'cli.sh'), '#!/usr/bin/env bash\n');
  writeFileSync(
    join(projectDir, 'project.json'),
    JSON.stringify({
      name: 'app-farm',
      repo_url: repo,
      default_branch: 'main',
      qa: {
        default_profile: 'smoke',
        profiles: [{ id: 'smoke', title: 'Smoke', template_id: 'qa/default' }],
      },
    }),
  );
  writeFileSync(
    join(pack, 'pack.json'),
    JSON.stringify({
      name: 'team',
      projects: [{ dir: 'projects/app-farm', platform: 'cli', slots: 1, short: 'app' }],
    }),
  );

  const infos: string[] = [];
  projectAdd(
    pack,
    ws,
    { step: () => {}, info: (line) => infos.push(line) },
    { noSetup: true, reference: shallowRef },
  );

  const slotRepo = join(ws.reposDir, readdirSync(ws.reposDir).find((d) => d.startsWith('app'))!);
  assert.ok(
    infos.some((line) => line.includes(`reference ${shallowRef} is a shallow clone`)),
    'the shallow reference is reported',
  );
  assert.equal(git('-C', slotRepo, 'config', 'remote.origin.partialclonefilter'), 'blob:none');
  assert.ok(
    !existsSync(join(slotRepo, '.git', 'objects', 'info', 'alternates')),
    'no alternates on the shallow reference',
  );
  assert.equal(git('-C', slotRepo, 'rev-parse', '--is-shallow-repository'), 'false');
  assert.equal(readFileSync(join(slotRepo, 'tracked.txt'), 'utf-8'), 'rev 2\n');
});

test('runGitClone gates --progress on TTY while always emitting pre-clone status for inherit stdio and staying --quiet otherwise', () => {
  const target = slotCloneTarget(
    'https://token:ghp_SecretTokenNeverLog@example.test/repo.git',
    '/tmp/dest',
  );
  const ttyEvents: string[] = [];
  runGitClone(
    'inherit',
    target,
    '/',
    (cmd, args, opts) => {
      ttyEvents.push(`exec:${cmd}:${args.join(' ')}:${String(opts.stdio)}`);
    },
    (msg) => {
      ttyEvents.push(`info:${msg}`);
    },
    true,
  );
  assert.deepEqual(ttyEvents, [
    'info:cloning repo into /tmp/dest (blobless)',
    'exec:git:clone --progress --filter=blob:none https://token:ghp_SecretTokenNeverLog@example.test/repo.git /tmp/dest:inherit',
  ]);
  assert.equal(ttyEvents[0]?.includes('ghp_SecretTokenNeverLog'), false);

  const nonTtyEvents: string[] = [];
  runGitClone(
    'inherit',
    target,
    '/',
    (cmd, args, opts) => {
      nonTtyEvents.push(`exec:${cmd}:${args.join(' ')}:${String(opts.stdio)}`);
    },
    (msg) => {
      nonTtyEvents.push(`info:${msg}`);
    },
    false,
  );
  assert.deepEqual(nonTtyEvents, [
    'info:cloning repo into /tmp/dest (blobless)',
    'exec:git:clone --quiet --filter=blob:none https://token:ghp_SecretTokenNeverLog@example.test/repo.git /tmp/dest:inherit',
  ]);
  assert.equal(
    packCloneTarget('https://token:ghp_SecretTokenNeverLog@example.test/pack.git', '/tmp/pack')
      .statusLine,
    'cloning pack into /tmp/pack',
  );

  for (const isTty of [true, false]) {
    const quietEvents: string[] = [];
    runGitClone(
      [0, 2, 2],
      packCloneTarget('https://example.com/pack.git', '/tmp/pack'),
      '/tmp',
      (cmd, args) => {
        quietEvents.push(`exec:${cmd}:${args.join(' ')}`);
      },
      (msg) => {
        quietEvents.push(`info:${msg}`);
      },
      isTty,
    );
    assert.deepEqual(quietEvents, [
      'exec:git:clone --quiet https://example.com/pack.git /tmp/pack',
    ]);
    assert.equal(buildGitClonePlan([0, 2, 2], target, isTty).statusLine, undefined);
  }
});

function createCloneProgressFixture(t: test.TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'fs-add-clone-progress-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const realGit = spawnSync('which', ['git'], { encoding: 'utf-8' }).stdout.trim();
  assert.ok(realGit, 'git must be available on PATH');
  const git = (...args: string[]) => {
    const result = spawnSync(
      realGit,
      ['-c', 'user.email=a@example.com', '-c', 'user.name=A', ...args],
      { encoding: 'utf-8' },
    );
    assert.equal(result.status, 0, result.stderr);
  };
  git('init', '-q', '-b', 'main', join(root, 'src'));
  writeFileSync(join(root, 'src', 'file.txt'), 'hello\n');
  git('-C', join(root, 'src'), 'add', 'file.txt');
  git('-C', join(root, 'src'), 'commit', '-q', '-m', 'init');
  const bareRepo = join(root, 'repo.git');
  git('clone', '-q', '--bare', join(root, 'src'), bareRepo);
  git('-C', bareRepo, 'config', 'uploadpack.allowFilter', 'true');
  const fullRef = join(root, 'full-ref');
  git('clone', '-q', `file://${bareRepo}`, fullRef);

  const packSrc = join(root, 'pack-src');
  mkdirSync(join(packSrc, 'projects', 'app-farm', 'setup'), { recursive: true });
  writeFileSync(join(packSrc, 'projects', 'app-farm', 'setup', 'cli.sh'), '#!/usr/bin/env bash\n');
  writeFileSync(
    join(packSrc, 'projects', 'app-farm', 'project.json'),
    JSON.stringify({
      name: 'app-farm',
      repo_url: bareRepo,
      default_branch: 'main',
      qa: {
        default_profile: 'smoke',
        profiles: [{ id: 'smoke', title: 'Smoke', template_id: 'qa/default' }],
      },
    }),
  );
  writeFileSync(
    join(packSrc, 'pack.json'),
    JSON.stringify({
      name: 'team',
      projects: [{ dir: 'projects/app-farm', platform: 'cli', slots: 1, short: 'app' }],
    }),
  );
  git('init', '-q', '-b', 'main', packSrc);
  git('-C', packSrc, 'add', '-A');
  git('-C', packSrc, 'commit', '-q', '-m', 'pack');
  const barePack = join(root, 'team-pack.git');
  git('clone', '-q', '--bare', packSrc, barePack);

  const packUrl = 'https://example.test/team-pack.git';
  const shimDir = join(root, 'bin');
  const logFile = join(root, 'git-clone.log');
  mkdirSync(shimDir, { recursive: true });
  writeFileSync(
    join(shimDir, 'git'),
    `#!/usr/bin/env bash\nif [ "\${1:-}" = "clone" ]; then printf '%s\\n' "$*" >> "${logFile}"; fi\nexec "${realGit}" -c "url.file://${barePack}.insteadOf=${packUrl}" "$@"\n`,
  );
  chmodSync(join(shimDir, 'git'), 0o755);

  const prevPath = process.env.PATH ?? '';
  process.env.PATH = `${shimDir}:${prevPath}`;
  t.after(() => {
    process.env.PATH = prevPath;
  });

  const makeWs = (name: string): Workspace => {
    const ws = workspaceAt(join(root, name));
    const scriptsDir = join(ws.farmslotDir, 'scripts');
    mkdirSync(scriptsDir, { recursive: true });
    for (const script of ['sync-fixtures.sh', 'setup-slot.sh', 'preflight-slot.sh']) {
      writeFileSync(join(scriptsDir, script), '#!/usr/bin/env bash\n');
      chmodSync(join(scriptsDir, script), 0o755);
    }
    return ws;
  };
  return { packSrc, packUrl, fullRef, logFile, makeWs };
}

test('projectAdd and resolvePackSource emit pre-clone info and gate --progress on stderr TTY in human mode', (t) => {
  const { packSrc, packUrl, fullRef, logFile, makeWs } = createCloneProgressFixture(t);
  const humanInfos: string[] = [];
  resolvePackSource(packUrl, makeWs('ws-human-pack'), 'inherit', (msg) => humanInfos.push(msg));
  projectAdd(
    packSrc,
    makeWs('ws-human-blobless'),
    { step: () => {}, info: (msg) => humanInfos.push(msg) },
    { noSetup: true },
  );
  projectAdd(
    packSrc,
    makeWs('ws-human-ref'),
    { step: () => {}, info: (msg) => humanInfos.push(msg) },
    { noSetup: true, reference: fullRef },
  );
  const humanLines = readFileSync(logFile, 'utf-8').trim().split('\n');
  const expectedFlag = process.stderr.isTTY ? '--progress' : '--quiet';
  const forbiddenFlag = process.stderr.isTTY ? '--quiet' : '--progress';
  assert.equal(humanLines.length, 3);
  assert.ok(humanLines.every((line) => line.startsWith(`clone ${expectedFlag} `)));
  assert.ok(humanLines.every((line) => !line.includes(forbiddenFlag)));
  assert.ok(humanInfos.some((msg) => msg.includes('cloning pack into ')));
  assert.ok(humanInfos.every((msg) => !msg.includes(packUrl)));
  assert.ok(
    humanInfos.some((msg) => msg.includes('cloning repo into ') && msg.includes('(blobless)')),
  );
  assert.ok(
    humanInfos.some(
      (msg) => msg.includes('cloning repo into ') && msg.includes(`(reference ${fullRef})`),
    ),
  );
});

test('projectAdd and resolvePackSource stay --quiet without pre-clone info in JSON mode', (t) => {
  const { packSrc, packUrl, fullRef, logFile, makeWs } = createCloneProgressFixture(t);
  const jsonInfos: string[] = [];
  resolvePackSource(packUrl, makeWs('ws-json-pack'), [0, 2, 2], (msg) => jsonInfos.push(msg));
  projectAdd(
    packSrc,
    makeWs('ws-json-blobless'),
    { step: () => {}, info: (msg) => jsonInfos.push(msg), childOutputToStderr: true },
    { noSetup: true },
  );
  projectAdd(
    packSrc,
    makeWs('ws-json-ref'),
    { step: () => {}, info: (msg) => jsonInfos.push(msg), childOutputToStderr: true },
    { noSetup: true, reference: fullRef },
  );
  const jsonLines = readFileSync(logFile, 'utf-8').trim().split('\n');
  assert.equal(jsonLines.length, 3);
  assert.ok(jsonLines.every((line) => line.startsWith('clone --quiet ')));
  assert.ok(jsonLines.every((line) => !line.includes('--progress')));
  assert.equal(
    jsonInfos.some((msg) => msg.startsWith('cloning ')),
    false,
  );
});
