import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';

import '../core/hermetic-git.test-support.js';

import type { execOnSlot } from '../core/exec.js';
import { shellQuote } from '../core/tmux.js';
import { makeVars } from '../runners/test-fixtures.js';

import { executeParkedGitMutation, executeSavedGitMutation, parkGitWork } from './parked-work.js';
import { PARKED_WORK_PROGRAM } from './parked-work-program.js';

// Another Git process takes index.lock after the guard saw it free and before the guarded command
// writes: the race that failed a replay right after slot.release.
const exec: typeof execOnSlot = async (_vars, command) => {
  const result = spawnSync('bash', ['-c', command], { encoding: 'utf8' });
  return { stdout: result.stdout, stderr: result.stderr, exitCode: result.status ?? 1 };
};

function fixture(t: test.TestContext) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'park-lock-'));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const repo = path.join(root, 'repo');
  const git = (...args: string[]) =>
    execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim();
  execFileSync('git', ['init', '-q', '-b', 'main', repo]);
  const identity = ['-c', 'user.name=Proof', '-c', 'user.email=proof@example.invalid'];
  writeFileSync(path.join(repo, 'tracked'), 'base\n');
  git('add', '.');
  git(...identity, 'commit', '-qm', 'base');
  git('update-ref', 'refs/remotes/origin/main', 'HEAD');
  git('checkout', '-qb', 'ticket');
  const lock = path.join(repo, '.git/index.lock');
  const attempts = path.join(root, 'attempts');
  writeFileSync(attempts, '');
  /** `command`, whose first attempt meets a lock; the lock goes after `heldFor` seconds, if ever. */
  const raced = (command: string, heldFor?: number) =>
    [
      `if [ ! -s ${shellQuote(attempts)} ]; then : > ${shellQuote(lock)}`,
      ...(heldFor ? [`(sleep ${heldFor}; rm -f ${shellQuote(lock)}) >/dev/null 2>&1 &`] : []),
      'fi',
      `echo run >> ${shellQuote(attempts)}`,
      command,
    ].join('\n');
  return {
    repo,
    git,
    lock,
    raced,
    attempts: () => readFileSync(attempts, 'utf8').split('\n').length - 1,
    resetAttempts: () => writeFileSync(attempts, ''),
    vars: makeVars({ slotId: 'proof', remoteRepo: repo, repo }),
    options: {
      slotId: 'proof',
      operationKey: 'run-proof',
      defaultBranch: 'main',
      purpose: 'prior-work' as const,
      at: '2026-12-23T00:00:00Z',
    },
  };
}

test('a guarded Git command waits out a lock taken just before it and runs again', async (t) => {
  const { vars, git, options, raced, attempts, resetAttempts } = fixture(t);
  const capture = await parkGitWork(vars, options, exec);
  const slot = { slotId: 'proof' };
  const first = await executeParkedGitMutation(
    vars,
    slot,
    capture,
    raced('git checkout -q main', 0.3),
    exec,
  );
  assert.equal(first.exitCode, 0, first.stderr);
  assert.equal(git('branch', '--show-current'), 'main');
  assert.equal(attempts(), 2);

  resetAttempts();
  const saved = await executeSavedGitMutation(
    vars,
    slot,
    capture,
    first.state,
    raced('git checkout -q -b replay', 0.3),
    exec,
  );
  assert.equal(saved.exitCode, 0, saved.stderr);
  assert.equal(git('branch', '--show-current'), 'replay');
  assert.equal(attempts(), 2);
});

test('a command that changed something before it met the lock is reported, not repeated', async (t) => {
  const { vars, git, options, raced, attempts } = fixture(t);
  const capture = await parkGitWork(vars, options, exec);
  const slot = { slotId: 'proof' };
  const { state } = await executeParkedGitMutation(vars, slot, capture, 'true', exec);
  const result = await executeSavedGitMutation(
    vars,
    slot,
    capture,
    state,
    raced('git branch side && git checkout -q main', 0.3),
    exec,
  );
  assert.notEqual(result.exitCode, 0);
  assert.match(result.stderr, /index\.lock': File exists/);
  assert.equal(attempts(), 1);
  assert.equal(git('branch', '--show-current'), 'ticket');
});

test('a lock that stays ends in GIT_BUSY within the bound and is left in place', async (t) => {
  const { vars, repo, git, lock, options, raced, attempts } = fixture(t);
  const capture = await parkGitWork(vars, options, exec);
  let clock = 0;
  let output = '';
  class ClockDate extends Date {
    static now() {
      return clock;
    }
  }
  vm.runInNewContext(PARKED_WORK_PROGRAM, {
    require: createRequire(import.meta.url),
    Buffer,
    Date: ClockDate,
    Atomics: {
      wait: (_array: Int32Array, _index: number, _value: number, delay: number) => {
        clock += delay;
        return 'timed-out';
      },
    },
    process: {
      argv: [
        'node',
        JSON.stringify({
          ...options,
          repo,
          op: 'mutate',
          expectedFingerprint: capture.fingerprint,
          saved: capture.receipts,
          command: raced('git checkout -q main'),
        }),
      ],
      env: process.env,
      stdout: { write: (text: string) => (output += text) },
      stderr: { write: () => {} },
    },
  });
  assert.match(output, /"ok":false,"code":"GIT_BUSY".*index\.lock did not settle/);
  assert.ok(clock > 1_000 && clock <= 15_000, `waited ${clock}ms`);
  assert.equal(attempts(), 1);
  assert.ok(existsSync(lock), 'an unproven lock is never removed');
  assert.equal(git('branch', '--show-current'), 'ticket');
});
