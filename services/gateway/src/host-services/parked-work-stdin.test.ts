import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import '../core/hermetic-git.test-support.js';

import type { execOnSlot } from '../core/exec.js';
import { shellQuote } from '../core/tmux.js';
import { makeVars } from '../runners/test-fixtures.js';

import { executeParkedGitMutation, parkGitWork } from './parked-work.js';

// On macOS a Git child reading a large spawnSync input from Node's socket sometimes never saw
// EOF and used up the whole parked-work budget. The loss is rare, so the test checks its cause:
// no Git step may read from a socket or a pipe.
test('parked-work Git steps read their input from a file, never a socket', async (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'park-stdin-'));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const repo = path.join(root, 'repo');
  const bin = path.join(root, 'bin');
  const log = path.join(root, 'stdin.log');
  const realGit = execFileSync('bash', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
  const git = (...args: string[]) =>
    execFileSync(realGit, ['-C', repo, ...args], { encoding: 'utf8' }).trim();
  execFileSync(realGit, ['init', '-q', '-b', 'main', repo]);
  writeFileSync(path.join(repo, 'tracked'), 'base\n');
  git('add', '.');
  git('-c', 'user.name=Proof', '-c', 'user.email=proof@example.invalid', 'commit', '-qm', 'base');
  git('update-ref', 'refs/remotes/origin/main', 'HEAD');
  writeFileSync(path.join(repo, 'tracked'), 'edited\n');
  writeFileSync(path.join(repo, 'untracked'), 'new\n');

  mkdirSync(bin);
  writeFileSync(
    path.join(bin, 'git'),
    [
      '#!/bin/bash',
      'if [ -S /dev/stdin ] || [ -p /dev/stdin ]; then kind=stream; elif [ -f /dev/stdin ]; then kind=file; else kind=none; fi',
      `printf '%s %s\\n' "$kind" "$*" >> ${shellQuote(log)}`,
      `exec ${shellQuote(realGit)} "$@"`,
      '',
    ].join('\n'),
    { mode: 0o755 },
  );
  const exec: typeof execOnSlot = async (_vars, command) => {
    const result = spawnSync('bash', ['-c', command], {
      encoding: 'utf8',
      env: { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH ?? ''}` },
    });
    return { stdout: result.stdout, stderr: result.stderr, exitCode: result.status ?? 1 };
  };

  const vars = makeVars({ slotId: 'proof', remoteRepo: repo, repo });
  const capture = await parkGitWork(
    vars,
    {
      slotId: 'proof',
      operationKey: 'run-proof',
      defaultBranch: 'main',
      purpose: 'prior-work',
      at: '2026-12-26T00:00:00Z',
    },
    exec,
  );
  const [saved] = capture.receipts;
  assert.ok(saved?.indexArchiveSha);
  // The archived index is byte-complete: Git can list it.
  const archived = path.join(root, 'archived-index');
  writeFileSync(
    archived,
    execFileSync(realGit, ['-C', repo, 'show', `${saved.indexArchiveSha}:index`]),
  );
  assert.equal(
    execFileSync(realGit, ['-C', repo, 'ls-files'], {
      encoding: 'utf8',
      env: { ...process.env, GIT_INDEX_FILE: archived },
    }),
    'tracked\n',
  );
  assert.equal(git('show', `${saved.headSha}:untracked`), 'new');

  const reset = await executeParkedGitMutation(
    vars,
    { slotId: 'proof' },
    capture,
    'git reset -q --hard && git clean -fdq',
    exec,
  );
  assert.equal(reset.exitCode, 0, reset.stderr);

  // The program's own steps; the caller's reset and clean read no input.
  const steps = readFileSync(log, 'utf8')
    .trim()
    .split('\n')
    .filter((step) => step.includes(` -C ${repo} `));
  assert.deepEqual(
    steps.filter((step) => step.startsWith('stream ')),
    [],
  );
  assert.ok(steps.some((step) => step.startsWith('file ') && step.includes('hash-object')));
});
