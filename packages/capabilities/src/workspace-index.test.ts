import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';

import { WorkspaceIndexer } from './workspace-index.js';

async function workspace(t: TestContext, files: string[], git = true): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), 'workspace-index-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  if (git) execFileSync('git', ['init', '-q'], { cwd: root });
  await Promise.all(files.map((file) => put(root, file)));
  return root;
}
async function put(root: string, file: string): Promise<void> {
  await mkdir(path.dirname(path.join(root, file)), { recursive: true });
  await writeFile(path.join(root, file), file);
}
const identity = [
  '-c',
  'user.name=t',
  '-c',
  'user.email=t@example.org',
  '-c',
  'commit.gpgsign=false',
];
const git = (root: string, ...args: string[]) =>
  execFileSync('git', [...identity, ...args], { cwd: root });

test('Git lists tracked and new files, names as they are, without ignored or deleted ones', async (t) => {
  const root = await workspace(t, ['.gitignore', 'a.ts', 'gone.ts', 'sub/é 文.md', 'out/x.js']);
  await writeFile(path.join(root, '.gitignore'), 'out/\n.task/\n');
  git(root, 'add', '-A');
  await rm(path.join(root, 'gone.ts'));
  await put(root, 'new.ts');
  await put(root, '.task/run/TASK.md');
  await put(root, '.task/run/artifacts/shot.png');
  await put(root, '.task/other/TASK.md');

  const plain = await new WorkspaceIndexer().read({ root });
  assert.equal(plain.source, 'git');
  assert.deepEqual(plain.full, ['.gitignore', 'a.ts', 'new.ts', 'sub/é 文.md']);

  const taskDir = path.join(root, '.task/run');
  const withTask = await new WorkspaceIndexer().read({ root, taskDir });
  assert.deepEqual(withTask.full, [
    '.gitignore',
    '.task/run/TASK.md',
    '.task/run/artifacts/shot.png',
    'a.ts',
    'new.ts',
    'sub/é 文.md',
  ]);
  const outside = await new WorkspaceIndexer().read({ root, taskDir: path.dirname(root) });
  assert.deepEqual(outside.full, plain.full);
  assert.equal(outside.truncated, false);
});

test('outside Git, ripgrep lists; without ripgrep a walk does', async (t) => {
  const root = await workspace(t, ['a.ts', '.env', 'src/b.ts', 'node_modules/x/i.js'], false);
  await symlink(path.join(root, 'src'), path.join(root, 'loop'));
  const bin = await mkdtemp(path.join(tmpdir(), 'workspace-index-bin-'));
  t.after(() => rm(bin, { recursive: true, force: true }));
  // Stands in for ripgrep, and proves the flags reach it from the workspace.
  await writeFile(
    path.join(bin, 'rg'),
    '#!/bin/sh\n[ "$1 $2 $3 $4 $5" = "--no-config --files --hidden --null --no-require-git" ] || exit 2\nprintf "src/b.ts\\0a.ts\\0"\n',
    { mode: 0o755 },
  );
  const { PATH } = process.env;
  t.after(() => {
    process.env.PATH = PATH;
  });
  process.env.PATH = `${bin}:${PATH}`;
  const ripgrep = await new WorkspaceIndexer().read({ root });
  assert.deepEqual([ripgrep.source, ripgrep.full], ['rg', ['a.ts', 'src/b.ts']]);

  // Neither tool: a machine without Git is not an error either.
  process.env.PATH = path.join(bin, 'nothing');
  const walked = await new WorkspaceIndexer().read({ root });
  assert.deepEqual([walked.source, walked.full], ['walk', ['.env', 'a.ts', 'src/b.ts']]);
  await assert.rejects(new WorkspaceIndexer().read({ root: path.join(root, 'missing') }), {
    code: 'ENOENT',
  });
});

test('readers of the last four revisions get a delta, older ones the whole list', async (t) => {
  const root = await workspace(t, ['a']);
  const indexer = new WorkspaceIndexer();
  const revisions = [(await indexer.read({ root })).revision];
  for (const name of ['b', 'c', 'd', 'e']) {
    await put(root, name);
    revisions.push((await indexer.read({ root, summary: true })).revision);
  }
  const accept = revisions[4];
  const read = (since: string) => indexer.read({ root, since, accept });
  assert.deepEqual((await read(revisions[1])).delta, {
    from: revisions[1],
    added: ['c', 'd', 'e'],
    removed: [],
  });
  assert.deepEqual((await read(revisions[0])).full, ['a', 'b', 'c', 'd', 'e']);
  assert.deepEqual((await read(revisions[4])).delta, {
    from: revisions[4],
    added: [],
    removed: [],
  });

  // A file that came and went leaves nothing, and the list has its earlier revision again.
  await put(root, 'f');
  await indexer.read({ root, summary: true });
  await rm(path.join(root, 'f'));
  await rm(path.join(root, 'e'));
  const last = await indexer.read({ root, since: accept });
  assert.equal(last.revision, revisions[3]);
  assert.deepEqual(last.delta, { from: accept, added: [], removed: ['e'] });
});

test('an accepted revision and an unchanged unwatched workspace are answered without listing', async (t) => {
  const root = await workspace(t, ['a']);
  git(root, 'add', '-A');
  const indexer = new WorkspaceIndexer();
  const { revision } = await indexer.read({ root, unwatched: true });
  assert.equal(indexer.listed, 1);
  await indexer.read({ root, accept: revision });
  await indexer.read({ root, unwatched: true });
  assert.equal(indexer.listed, 1);

  // An untracked file moves neither HEAD nor the index: only age finds it.
  await put(root, 'b');
  await indexer.read({ root, unwatched: true });
  assert.equal(indexer.listed, 1);
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 30_500 });
  assert.deepEqual((await indexer.read({ root, unwatched: true })).full, ['a', 'b']);
  assert.equal(indexer.listed, 2);

  git(root, 'add', '-A');
  await indexer.read({ root, unwatched: true });
  assert.equal(indexer.listed, 3, 'the index moved');
  git(root, 'symbolic-ref', 'HEAD', 'refs/heads/other');
  await indexer.read({ root, unwatched: true });
  assert.equal(indexer.listed, 4, 'HEAD moved');
  await indexer.read({ root, accept: 'unknown' });
  assert.equal(indexer.listed, 5);
});

test('without a watcher, a commit that leaves the index alone is noticed', async (t) => {
  const main = await workspace(t, ['a.ts']);
  git(main, 'add', '-A');
  git(main, 'commit', '-q', '-m', 'first');
  const linked = path.join(main, 'linked');
  git(main, 'worktree', 'add', '-q', '-b', 'other', linked);
  for (const root of [main, linked]) {
    const indexer = new WorkspaceIndexer();
    await indexer.read({ root, unwatched: true });
    await indexer.read({ root, unwatched: true });
    assert.equal(indexer.listed, 1);
    git(
      root,
      'update-ref',
      'HEAD',
      git(root, 'commit-tree', '-m', 'x', 'HEAD^{tree}').toString().trim(),
    );
    await indexer.read({ root, unwatched: true });
    assert.equal(indexer.listed, 2, root);
    git(root, 'pack-refs', '--all');
    await indexer.read({ root, unwatched: true });
    const packed = indexer.listed;
    await indexer.read({ root, unwatched: true });
    assert.equal(indexer.listed, packed);
  }
});

test('commits are noticed without a watcher where branches live in a reftable', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'workspace-index-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  try {
    git(root, 'init', '-q', '--ref-format=reftable');
  } catch {
    // Git before 2.45 knows no reftable, so no such repository exists on this machine.
    return t.skip('this Git has no reftable');
  }
  git(root, 'commit', '-q', '--allow-empty', '-m', 'x');
  const indexer = new WorkspaceIndexer();
  await indexer.read({ root, unwatched: true });
  await indexer.read({ root, unwatched: true });
  assert.equal(indexer.listed, 1);
  git(root, 'commit', '-q', '--allow-empty', '-m', 'y');
  await indexer.read({ root, unwatched: true });
  assert.equal(indexer.listed, 2);
});
