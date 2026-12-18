import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { nativeWorkspaceChanges, nativeWorkspaceDiff, nativeWorkspaceList } from './workspace.js';
import { nativeWorkspaceMethod } from './workspace-method.js';
import { parseWorkspaceScopeParams } from './workspace-scope.js';

test('a non-git native cwd has an explicit empty changes state and still lists files', async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), 'native-no-git-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  await writeFile(join(cwd, 'notes.txt'), 'kept');
  assert.deepEqual(await nativeWorkspaceChanges(cwd), { files: [], repository: false });
  const listing = await nativeWorkspaceList(cwd, '.');
  assert.deepEqual(
    listing.entries.map((e) => e.name),
    ['notes.txt'],
  );
  assert.equal(listing.entries[0]?.ignored, undefined);
});

test('nativeWorkspaceList marks gitignored files, directories, and nested children without hiding them', async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), 'native-gitignored-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  execFileSync('git', ['init', '-q', cwd]);
  await writeFile(join(cwd, '.gitignore'), 'dist/\n.task/\n*.log\ntracked.log\n');
  await mkdir(join(cwd, 'dist', 'nested'), { recursive: true });
  await mkdir(join(cwd, '.task'), { recursive: true });
  await mkdir(join(cwd, 'src'), { recursive: true });
  await writeFile(join(cwd, 'dist', 'bundle.js'), 'export {};');
  await writeFile(join(cwd, 'dist', 'nested', 'chunk.js'), 'export {};');
  await writeFile(join(cwd, '.task', 'state.json'), '{}');
  await writeFile(join(cwd, 'src', 'index.ts'), 'export const x = 1;');
  await writeFile(join(cwd, 'debug.log'), 'log');
  await writeFile(join(cwd, 'space file.log'), 'log');
  await writeFile(join(cwd, 'tracked.log'), 'tracked');
  await writeFile(join(cwd, 'README.md'), '# hello');
  execFileSync('git', ['add', '-f', 'tracked.log', 'src/index.ts'], { cwd });

  const root = await nativeWorkspaceList(cwd, '.');
  const byName = new Map(root.entries.map((entry) => [entry.name, entry]));
  assert.equal(byName.get('dist')?.ignored, true);
  assert.equal(byName.get('.task')?.ignored, true);
  assert.equal(byName.get('debug.log')?.ignored, true);
  assert.equal(byName.get('space file.log')?.ignored, true);
  assert.equal(byName.get('src')?.ignored, undefined);
  assert.equal(byName.get('README.md')?.ignored, undefined);
  assert.equal(byName.get('tracked.log')?.ignored, undefined);

  // Listing inside an already-ignored directory marks its children as ignored too.
  const distListing = await nativeWorkspaceList(cwd, 'dist');
  assert.equal(distListing.entries.find((e) => e.name === 'bundle.js')?.ignored, true);
  assert.equal(distListing.entries.find((e) => e.name === 'nested')?.ignored, true);

  const nestedListing = await nativeWorkspaceList(cwd, 'dist/nested');
  assert.equal(nestedListing.entries.find((e) => e.name === 'chunk.js')?.ignored, true);

  // Listing from a subdirectory cwd resolves ignore rules relative to that cwd.
  const subListing = await nativeWorkspaceList(join(cwd, 'dist'), '.');
  assert.equal(subListing.entries.find((e) => e.name === 'bundle.js')?.ignored, true);
  assert.equal(subListing.entries.find((e) => e.name === 'nested')?.ignored, true);
});

test('git native cwd still lists dirty files and a broken repository stays an error', async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), 'native-has-git-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  execFileSync('git', ['init', '-q', cwd]);
  await writeFile(join(cwd, 'notes.txt'), 'kept');
  assert.deepEqual((await nativeWorkspaceChanges(cwd)).files, [
    { path: 'notes.txt', status: '??' },
  ]);
  const broken = join(cwd, 'broken');
  await mkdir(broken);
  await writeFile(join(broken, '.git'), 'invalid git file');
  await assert.rejects(nativeWorkspaceChanges(broken), { code: 128 });
  await writeFile(join(broken, '.git'), 'gitdir: /nonexistent/native-approval-missing-gitdir\n');
  // Git versions use different diagnostics for a broken pointer. Both must retain the Git failure.
  await assert.rejects(nativeWorkspaceChanges(broken), { code: 128 });
});

function gitCommit(cwd: string, message: string): void {
  execFileSync('git', ['add', '-A'], { cwd, stdio: 'pipe' });
  execFileSync(
    'git',
    [
      '-c',
      'user.name=Fixture',
      '-c',
      'user.email=fixture@example.test',
      'commit',
      '-q',
      '-m',
      message,
    ],
    { cwd, stdio: 'pipe' },
  );
}

test('branch diff scope compares merge-base against working tree + untracked, supports custom baseRef and detached HEAD', async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), 'native-branch-diff-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  execFileSync('git', ['init', '-q', '-b', 'main', cwd]);
  await mkdir(join(cwd, 'sub'), { recursive: true });
  await writeFile(join(cwd, 'base.txt'), 'line1\n');
  await writeFile(join(cwd, 'sub', 'keep.txt'), 'v1\n');
  gitCommit(cwd, 'initial on main');

  execFileSync('git', ['checkout', '-q', '-b', 'release/v1'], { cwd });
  await writeFile(join(cwd, 'release.txt'), 'rel\n');
  gitCommit(cwd, 'release commit');

  execFileSync('git', ['checkout', '-q', '-b', 'feat/demo', 'main'], { cwd });
  await writeFile(join(cwd, 'base.txt'), 'line1\nbranch-edit\n');
  await writeFile(join(cwd, 'sub', 'committed.txt'), 'added-in-branch\n');
  gitCommit(cwd, 'feature commit');

  // Clean working tree has empty working-tree changes, but branch scope shows committed diff vs main.
  const cleanWorking = await nativeWorkspaceChanges(cwd);
  assert.deepEqual(cleanWorking.files, []);
  assert.equal(cleanWorking.scope, 'working-tree');
  assert.ok(cleanWorking.availableBaseRefs?.includes('main'));

  const branchOnly = await nativeWorkspaceChanges(cwd, '.', { scope: 'branch' });
  assert.equal(branchOnly.scope, 'branch');
  assert.equal(branchOnly.baseRef, 'main');
  assert.deepEqual(
    branchOnly.files.map((f) => [f.path, f.status]),
    [
      ['base.txt', 'M'],
      ['sub/committed.txt', 'A'],
    ],
  );
  assert.match(await nativeWorkspaceDiff(cwd, 'base.txt', { scope: 'branch' }), /\+branch-edit/);
  assert.match(
    await nativeWorkspaceDiff(cwd, 'sub/committed.txt', { scope: 'branch' }),
    /\+added-in-branch/,
  );

  // Add uncommitted edit + untracked file inside subdirectory; branch scope includes both.
  await writeFile(join(cwd, 'sub', 'keep.txt'), 'v2-wip\n');
  await writeFile(join(cwd, 'sub', 'untracked.csv'), 'a,b\n1,2\n');
  const subBranch = await nativeWorkspaceChanges(join(cwd, 'sub'), '.', {
    scope: 'branch',
    baseRef: 'main',
  });
  assert.deepEqual(
    subBranch.files.map((f) => [f.path, f.status]),
    [
      ['committed.txt', 'A'],
      ['keep.txt', 'M'],
      ['untracked.csv', '??'],
    ],
  );
  assert.match(
    await nativeWorkspaceDiff(join(cwd, 'sub'), 'untracked.csv', {
      scope: 'branch',
      baseRef: 'main',
    }),
    /\+a,b/,
  );

  // Custom baseRef compares against merge-base(release/v1, HEAD) cleanly.
  const vsRelease = await nativeWorkspaceChanges(cwd, '.', {
    scope: 'branch',
    baseRef: 'release/v1',
  });
  assert.equal(vsRelease.baseRef, 'release/v1');
  assert.ok(vsRelease.files.some((f) => f.path === 'base.txt'));

  // Detached HEAD works cleanly without leaking git errors.
  execFileSync('git', ['checkout', '-q', '--detach', 'HEAD'], { cwd });
  const detached = await nativeWorkspaceChanges(cwd, '.', { scope: 'branch', baseRef: 'main' });
  assert.ok(detached.files.some((f) => f.path === 'base.txt'));
});

test('branch diff scope handles unborn branches gracefully and rejects unsafe or missing baseRefs', async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), 'native-branch-unborn-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  execFileSync('git', ['init', '-q', '-b', 'main', cwd]);
  await writeFile(join(cwd, 'draft.txt'), 'draft\n');

  const unborn = await nativeWorkspaceChanges(cwd, '.', { scope: 'branch' });
  assert.deepEqual(unborn.files, []);
  assert.equal(unborn.scope, 'branch');
  assert.equal(await nativeWorkspaceDiff(cwd, 'draft.txt', { scope: 'branch' }), '');

  for (const unsafe of [
    '-upload-pack',
    '../main',
    'main..HEAD',
    'bad ref',
    'main;id',
    '',
    'a\nb',
  ]) {
    await assert.rejects(
      nativeWorkspaceChanges(cwd, '.', { scope: 'branch', baseRef: unsafe }),
      /INVALID_PARAMS|baseRef|Invalid Git/,
    );
    await assert.rejects(
      nativeWorkspaceDiff(cwd, 'draft.txt', { scope: 'branch', baseRef: unsafe }),
      /INVALID_PARAMS|baseRef|Invalid Git/,
    );
  }

  gitCommit(cwd, 'first commit');
  await assert.rejects(
    nativeWorkspaceChanges(cwd, '.', { scope: 'branch', baseRef: 'nonexistent-branch-xyz' }),
    /was not found in this repository/,
  );

  assert.throws(() => parseWorkspaceScopeParams({ scope: 'invalid' }), /working-tree/);
  assert.throws(() => parseWorkspaceScopeParams({ baseRef: 'main' }), /requires scope/);
  assert.deepEqual(parseWorkspaceScopeParams({ scope: 'branch', baseRef: 'origin/main' }), {
    scope: 'branch',
    baseRef: 'origin/main',
  });
});

test('base-ref discovery resolves origin/HEAD -> origin/main even with >64 local archive branches and includes numstat', async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), 'native-many-branches-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));

  execFileSync('git', ['init', '-q', '-b', 'main', cwd]);
  await writeFile(join(cwd, 'a.txt'), 'line1\nline2\n');
  gitCommit(cwd, 'initial');

  // Create origin/main plus 70 archive/* local branches that sort before main and origin/main alphabetically.
  const headOid = execFileSync('git', ['rev-parse', 'HEAD'], { cwd, encoding: 'utf8' }).trim();
  const refUpdates = [
    `create refs/remotes/origin/main ${headOid}`,
    ...Array.from(
      { length: 70 },
      (_, i) => `create refs/heads/archive/branch-${String(i).padStart(3, '0')} ${headOid}`,
    ),
  ].join('\n');
  execFileSync('git', ['update-ref', '--stdin'], { cwd, input: `${refUpdates}\n` });
  execFileSync('git', ['symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main'], {
    cwd,
  });

  execFileSync('git', ['checkout', '-q', '-b', 'feat/work'], { cwd });
  await writeFile(join(cwd, 'a.txt'), 'line1\nline2-edited\nline3\n');
  gitCommit(cwd, 'feature edit');

  const working = await nativeWorkspaceChanges(cwd);
  assert.equal(working.availableBaseRefs?.[0], 'origin/main');
  assert.ok(working.availableBaseRefs?.includes('main'));
  assert.equal(working.availableBaseRefs?.includes('origin'), false, 'bare origin must not leak');
  assert.equal(
    working.availableBaseRefs?.some((ref) => ref.startsWith('archive/')),
    false,
  );

  // Exercise nativeWorkspaceMethod RPC dispatcher directly with real Git repo.
  const session = { cwd } as Parameters<typeof nativeWorkspaceMethod>[4];
  const client = {} as Parameters<typeof nativeWorkspaceMethod>[0];
  const dispatched = (await nativeWorkspaceMethod(
    client,
    'owner',
    'native.session.workspace.changes',
    { scope: 'branch' },
    session,
  )) as Awaited<ReturnType<typeof nativeWorkspaceChanges>>;
  assert.equal(dispatched.baseRef, 'origin/main');
  assert.deepEqual(dispatched.files, [{ path: 'a.txt', status: 'M', additions: 2, deletions: 1 }]);

  const dispatchedDiff = (await nativeWorkspaceMethod(
    client,
    'owner',
    'native.session.workspace.diff',
    { path: 'a.txt', scope: 'branch', baseRef: 'origin/main' },
    session,
  )) as { path: string; diff: string };
  assert.match(dispatchedDiff.diff, /\+line3/);

  // A pure staged move must report 0/0 numstat (matching git status rename detection, not inflated adds).
  execFileSync('git', ['mv', 'a.txt', 'renamed.txt'], { cwd });
  const movedWorking = await nativeWorkspaceChanges(cwd);
  assert.deepEqual(movedWorking.files, [
    { path: 'renamed.txt', status: 'R ', additions: 0, deletions: 0 },
  ]);
});
