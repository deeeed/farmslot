import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { nativeWorkspaceChanges, nativeWorkspaceList } from './workspace.js';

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
