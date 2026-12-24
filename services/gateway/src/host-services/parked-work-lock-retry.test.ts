import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';

import '../core/hermetic-git.test-support.js';

import type { execOnSlot } from '../core/exec.js';
import { shellQuote } from '../core/tmux.js';
import { makeVars } from '../runners/test-fixtures.js';

import {
  executeParkedGitMutation,
  executeSavedGitMutation,
  parkGitWork,
  restoreParkedGitWork,
} from './parked-work.js';
import { PARKED_WORK_PROGRAM } from './parked-work-program.js';

// Another Git process takes index.lock after the guard saw it free and before the guarded command
// writes: the race that failed a replay right after slot.release.
const exec: typeof execOnSlot = async (_vars, command) => {
  const result = spawnSync('bash', ['-c', command], { encoding: 'utf8' });
  return { stdout: result.stdout, stderr: result.stderr, exitCode: result.status ?? 1 };
};

const identity = ['-c', 'user.name=Proof', '-c', 'user.email=proof@example.invalid'];

function fixture(t: test.TestContext) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'park-lock-'));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const repo = path.join(root, 'repo');
  const git = (...args: string[]) =>
    execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim();
  execFileSync('git', ['init', '-q', '-b', 'main', repo]);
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

test('a target that moved during the wait is not reset to by the retry', async (t) => {
  const { vars, git, options, raced, attempts } = fixture(t);
  const capture = await parkGitWork(vars, options, exec);
  const slot = { slotId: 'proof' };
  const { state } = await executeParkedGitMutation(vars, slot, capture, 'true', exec);
  const target = 'refs/remotes/origin/main';
  const before = git('rev-parse', 'HEAD');
  // A sibling worktree's fetch moves the shared remote ref while this command waits.
  const moved = git(...identity, 'commit-tree', '-m', 'moved', git('mktree', '--missing'));
  const result = await executeSavedGitMutation(
    vars,
    { ...slot, expectedTrees: { [target]: git('rev-parse', `${target}^{tree}`) } },
    capture,
    state,
    raced(
      `[ "$(git rev-parse ${target})" = ${moved} ] || git update-ref ${target} ${moved}\ngit reset -q --hard ${target}`,
      0.3,
    ),
    exec,
  );
  assert.notEqual(result.exitCode, 0);
  assert.equal(attempts(), 1);
  assert.equal(git('rev-parse', 'HEAD'), before);
});

/** Runs slot commands with a `git` that runs a shell `case` arm before or after the real one. */
function execWithGitHook(repo: string, hook: { before?: string; after?: string }) {
  const real = execFileSync('bash', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
  const bin = path.join(path.dirname(repo), 'bin');
  mkdirSync(bin);
  const arm = (body?: string) => (body ? `case " $* " in ${body} esac` : ':');
  writeFileSync(
    path.join(bin, 'git'),
    `#!/bin/bash\n${arm(hook.before)}\n${shellQuote(real)} "$@"; status=$?\n${arm(hook.after)}\nexit $status\n`,
    { mode: 0o755 },
  );
  const hooked: typeof execOnSlot = (target, command) =>
    exec(target, `export PATH=${shellQuote(bin)}:"$PATH"\n${command}`);
  return hooked;
}

test('restoring parked work waits out a lock another process takes between its steps', async (t) => {
  const { vars, repo, git, lock, options } = fixture(t);
  writeFileSync(path.join(repo, 'tracked'), 'edited\n');
  const saved = await parkGitWork(vars, options, exec);
  const receipt = saved.receipts[0]!;
  // Its own `git clean` is the last step before the first index write: lock the index there.
  const racedExec = execWithGitHook(repo, {
    after: `*" clean -fd "*) : > ${shellQuote(lock)}; (sleep 0.3; rm -f ${shellQuote(lock)}) >/dev/null 2>&1 & ;;`,
  });
  const restored = await restoreParkedGitWork(vars, { slotId: 'proof' }, saved, receipt, racedExec);
  assert.equal(git('branch', '--show-current'), restored.branch);
  assert.equal(readFileSync(path.join(repo, 'tracked'), 'utf8'), 'edited\n');
});

test('a restore that waited does not overwrite an ignored file written meanwhile', async (t) => {
  const { vars, repo, git, lock, options } = fixture(t);
  // The parked commit tracks a file that the branch the slot is on now ignores.
  mkdirSync(path.join(repo, 'out'));
  writeFileSync(path.join(repo, 'out/data'), 'parked\n');
  git('add', '.');
  git(...identity, 'commit', '-qm', 'tracks out');
  const receipt = (await parkGitWork(vars, options, exec)).receipts[0]!;
  git('checkout', '-q', 'main');
  writeFileSync(path.join(repo, '.gitignore'), 'out\n');
  git('add', '.');
  git(...identity, 'commit', '-qm', 'ignores out');
  const targets = { targetTrees: [receipt.headSha] };
  const current = await parkGitWork(vars, { ...options, ...targets }, exec);
  const file = path.join(repo, 'out/data');
  const racedExec = execWithGitHook(repo, {
    before: `*" checkout -b "*) if [ ! -e ${shellQuote(file)} ]; then mkdir -p ${shellQuote(path.dirname(file))}; echo new > ${shellQuote(file)}; : > ${shellQuote(lock)}; (sleep 0.3; rm -f ${shellQuote(lock)}) >/dev/null 2>&1 & fi ;;`,
  });
  await assert.rejects(
    restoreParkedGitWork(vars, { slotId: 'proof', ...targets }, current, receipt, racedExec),
    /index\.lock': File exists/,
  );
  assert.equal(readFileSync(file, 'utf8'), 'new\n');
  assert.equal(git('branch', '--show-current'), 'main');
});

test('no retry starts too close to the time limit of the slot command', async (t) => {
  const { repo, git, options, raced, attempts, vars } = fixture(t);
  const capture = await parkGitWork(vars, options, exec);
  const input = {
    ...options,
    repo,
    op: 'mutate',
    budgetMs: 25_000,
    expectedFingerprint: capture.fingerprint,
    saved: capture.receipts,
    command: raced('git checkout -q main', 0.1),
  };
  const result = spawnSync(process.execPath, ['-e', PARKED_WORK_PROGRAM, JSON.stringify(input)], {
    encoding: 'utf8',
  });
  assert.match(result.stdout, /"exitCode":(?!0)/);
  assert.equal(attempts(), 1);
  assert.equal(git('branch', '--show-current'), 'ticket');
});

/** Runs the slot program on a clock that only waits and `onSpawn` move. */
function runClocked(
  input: Record<string, unknown>,
  hooks: {
    onWait?: () => void;
    onSpawn?: (file: string, args: string[], timeout: number | undefined, now: number) => number;
  } = {},
) {
  let clock = 0;
  let output = '';
  class ClockDate extends Date {
    static now() {
      return clock;
    }
  }
  const load = createRequire(import.meta.url);
  const spawn = (file: string, args: string[], options: { timeout?: number }) => {
    clock += hooks.onSpawn?.(file, args, options.timeout, clock) ?? 0;
    return spawnSync(file, args, options);
  };
  vm.runInNewContext(PARKED_WORK_PROGRAM, {
    require: (id: string) => (id === 'node:child_process' ? { spawnSync: spawn } : load(id)),
    Buffer,
    Date: ClockDate,
    Atomics: {
      wait: (_array: Int32Array, _index: number, _value: number, delay: number) => {
        clock += delay;
        hooks.onWait?.();
        return 'timed-out';
      },
    },
    process: {
      argv: ['node', JSON.stringify(input)],
      env: process.env,
      stdout: { write: (text: string) => (output += text) },
      stderr: { write: () => {} },
    },
  });
  return { clock, output };
}

test('a lock that stays ends in GIT_BUSY within the bound and is left in place', async (t) => {
  const { vars, repo, git, lock, options, raced, attempts } = fixture(t);
  const capture = await parkGitWork(vars, options, exec);
  const { clock, output } = runClocked({
    ...options,
    repo,
    op: 'mutate',
    expectedFingerprint: capture.fingerprint,
    saved: capture.receipts,
    command: raced('git checkout -q main'),
  });
  assert.match(output, /"ok":false,"code":"GIT_BUSY".*index\.lock did not settle/);
  assert.ok(clock > 1_000 && clock <= 15_000, `waited ${clock}ms`);
  assert.equal(attempts(), 1);
  assert.ok(existsSync(lock), 'an unproven lock is never removed');
  assert.equal(git('branch', '--show-current'), 'ticket');
});

test('a retry gets the time left after its checks, not the time left before them', async (t) => {
  const { vars, repo, git, lock, options, raced } = fixture(t);
  const capture = await parkGitWork(vars, options, exec);
  const command = raced('git checkout -q main');
  const runs: Array<{ timeout: number | undefined; now: number }> = [];
  const { output } = runClocked(
    {
      ...options,
      repo,
      op: 'mutate',
      expectedFingerprint: capture.fingerprint,
      saved: capture.receipts,
      command,
    },
    {
      onWait: () => rmSync(lock, { force: true }),
      onSpawn: (file, args, timeout, now) => {
        if (file === 'bash' && args[1] === command) runs.push({ timeout, now });
        return file === 'git' ? 100 : 0;
      },
    },
  );
  assert.match(output, /"exitCode":0/);
  assert.equal(git('branch', '--show-current'), 'main');
  assert.equal(runs.length, 2);
  assert.equal(runs[0]!.timeout, undefined);
  assert.ok(runs[1]!.now - runs[0]!.now > 1_000, 'the checks before the retry took time');
  assert.equal(runs[1]!.timeout, 110_000 - runs[1]!.now);
});

test('a nested checkout is offered for moving only while nothing has changed', async (t) => {
  const { repo, vars, options, raced, attempts } = fixture(t);
  const capture = await parkGitWork(vars, options, exec);
  const clone = `git clone -q ${shellQuote(repo)} nested`;
  // It appears during the command, so the refusal comes after a first attempt.
  await assert.rejects(
    executeParkedGitMutation(
      vars,
      { slotId: 'proof' },
      capture,
      raced(`${clone}; git checkout -q main`, 0.3),
      exec,
    ),
    { code: 'PARKED_WORK_NESTED_WORKSPACE', nestedCheckouts: [] },
  );
  assert.equal(attempts(), 1);
  await assert.rejects(parkGitWork(vars, options, exec), {
    code: 'PARKED_WORK_NESTED_WORKSPACE',
    nestedCheckouts: ['nested'],
  });
});
