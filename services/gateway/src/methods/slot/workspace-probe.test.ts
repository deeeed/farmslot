import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { workspaceProbeCommand } from './workspace-probe.js';

test('the workspace probe leaves a stat-dirty index untouched', (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'workspace-probe-index-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, 'repo');
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'commit.gpgsign=false', '-C', repo, ...args], { encoding: 'utf8' });
  execFileSync('git', ['init', '-q', '-b', 'main', repo]);
  writeFileSync(path.join(repo, 'a.txt'), 'a\n');
  writeFileSync(path.join(repo, 'b.bin'), Buffer.from([0, 1, 2]));
  git('add', '.');
  git('-c', 'user.name=F', '-c', 'user.email=f@example.invalid', 'commit', '-qm', 'seed');
  git('remote', 'add', 'origin', repo);

  const probe = () =>
    JSON.parse(
      execFileSync('bash', ['-c', workspaceProbeCommand({ remoteRepo: repo }, {}, 'main')], {
        encoding: 'utf8',
      }),
    );
  const clean = probe();
  // Same bytes, different mtime: a worktree `git diff` refreshes the index here.
  for (const file of ['a.txt', 'b.bin'])
    utimesSync(path.join(repo, file), new Date(0), new Date(0));
  const index = path.join(repo, '.git/index');
  const before = readFileSync(index);
  const touched = probe();

  assert.deepEqual(readFileSync(index), before, 'the probe must not rewrite the index');
  assert.equal(touched.dirtyFingerprint, clean.dirtyFingerprint);
  assert.equal(touched.dirtyCount, 0);
});

test('the workspace probe hashes submodule edits without touching the submodule index', (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'workspace-probe-submodule-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (dir: string, ...args: string[]) =>
    execFileSync(
      'git',
      [
        ...['-c', 'commit.gpgsign=false', '-c', 'protocol.file.allow=always'],
        ...['-c', 'user.name=F', '-c', 'user.email=f@example.invalid'],
        ...['-C', dir, ...args],
      ],
      { encoding: 'utf8' },
    ).trim();
  const source = path.join(root, 'source');
  const repo = path.join(root, 'repo');
  for (const dir of [source, repo]) git(root, 'init', '-q', '-b', 'main', dir);
  writeFileSync(path.join(source, 'same.txt'), 'same\n');
  writeFileSync(path.join(source, 'edited.txt'), 'one\n');
  git(source, 'add', '.');
  git(source, 'commit', '-qm', 'seed');
  git(repo, 'submodule', 'add', '-q', source, 'sub');
  git(repo, 'commit', '-qm', 'add submodule');
  git(repo, 'remote', 'add', 'origin', repo);
  git(repo, 'config', 'diff.submodule', 'diff');
  const sub = path.join(repo, 'sub');
  writeFileSync(path.join(sub, 'edited.txt'), 'two\n');
  utimesSync(path.join(sub, 'same.txt'), new Date(0), new Date(0));
  const index = path.join(git(sub, 'rev-parse', '--absolute-git-dir'), 'index');
  const before = readFileSync(index);
  const command = workspaceProbeCommand({ remoteRepo: repo }, {}, 'main');
  const fingerprint = () =>
    JSON.parse(execFileSync('bash', ['-c', command], { encoding: 'utf8' })).dirtyFingerprint;
  const first = fingerprint();
  writeFileSync(path.join(sub, 'edited.txt'), 'three\n');
  assert.notEqual(fingerprint(), first, 'a further submodule edit is a change');
  assert.deepEqual(readFileSync(index), before);
});
