import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import type { execOnSlot } from '../core/exec.js';
import { makeVars } from '../runners/test-fixtures.js';

import {
  executeParkedGitMutation,
  parkGitWork,
  pruneParkedGitWork,
  readParkedGitWork,
} from './parked-work.js';

const localExec: typeof execOnSlot = (_vars, command) =>
  new Promise((resolve, reject) => {
    execFile('bash', ['-c', command], (error, stdout, stderr) => {
      if (error && typeof error.code !== 'number') reject(error);
      else resolve({ stdout, stderr, exitCode: Number(error?.code ?? 0) });
    });
  });

/** The capture before this fix: it force-added these unignored parents and kept no marker. */
const sweepingExec =
  (...parents: string[]): typeof execOnSlot =>
  (vars, command) => {
    const swept = command
      .replace(
        'new Set(exposedIgnoredPaths(targets))',
        `new Set(${JSON.stringify(parents)}.filter(file => exists(path.join(repo,file))))`,
      )
      .replace('keepsIgnored:collisionPaths.size>0', 'keepsIgnored:false');
    assert.notEqual(swept, command);
    return localExec(vars, swept);
  };

const RULES = '.agents/skills/*\n';

async function fixture(t: test.TestContext, rules = RULES) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'park-ignored-'));
  t.after(() => rm(root, { force: true, recursive: true }));
  const repo = path.join(root, 'repo');
  const git = (...args: string[]) =>
    execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim();
  const write = async (file: string, content = `${file}\n`) => {
    await mkdir(path.dirname(path.join(repo, file)), { recursive: true });
    await writeFile(path.join(repo, file), content);
  };
  const commit = (message: string) => {
    git('add', '--all');
    git('commit', '-qm', message);
    return git('rev-parse', 'HEAD');
  };
  execFileSync('git', ['init', '-q', '-b', 'main', repo]);
  git('config', 'user.name', 'Proof');
  git('config', 'user.email', 'proof@example.com');
  git('config', 'commit.gpgsign', 'false');
  git('config', 'core.excludesFile', '/dev/null');
  await write('tracked');
  await write('.gitignore', rules);
  commit('base');
  const remote = path.join(root, 'remote.git');
  execFileSync('git', ['init', '-q', '--bare', remote]);
  git('remote', 'add', 'origin', remote);
  git('push', '-q', 'origin', 'main');
  const vars = makeVars({ slotId: 'proof', remoteRepo: repo, repo });
  const park = async (exec = localExec, targetTrees: string[] = []) => {
    const capture = await parkGitWork(
      vars,
      {
        slotId: 'proof',
        operationKey: `run-${(await inventory()).length}`,
        defaultBranch: 'main',
        purpose: 'prior-work',
        at: '2026-12-01T00:00:00Z',
        onlyThreatened: true,
        notRevs: ['origin/main'],
        targetTrees,
      },
      exec,
    );
    return { capture, receipt: capture.receipts[0] };
  };
  const inventory = async () =>
    (await readParkedGitWork(vars, 'proof', localExec)).receipts.map((entry) => entry.ref);
  const prune = async (protectedRefs: string[] = []) => {
    const { receipts } = await readParkedGitWork(vars, 'proof', localExec);
    const pruned = await pruneParkedGitWork(
      vars,
      'proof',
      receipts,
      protectedRefs,
      '2026-11-20T00:00:00Z',
      '2026-12-02T00:00:00Z',
      'main',
      localExec,
    );
    return pruned.map((entry) => [entry.ref, entry.pruneReason]);
  };
  /** Files a snapshot changes against the commit it was taken on. */
  const saved = (ref: string) =>
    git('diff-tree', '-r', '--no-renames', '--name-only', `${ref}^1`, ref)
      .split('\n')
      .filter(Boolean);
  return { repo, vars, git, write, commit, park, inventory, prune, saved };
}

test('ignored files alone in an unignored parent are not parked, reset after reset', async (t) => {
  const { repo, vars, write, park, inventory } = await fixture(t);
  await write('.agents/skills/one/SKILL.md');
  await write('.agents/skills/two/deep/notes.md');
  // Husky writes a .gitignore that ignores its own directory; no commit tracks it.
  await write('.husky/_/.gitignore', '*\n');
  await write('.husky/_/husky.sh');
  for (let round = 0; round < 2; round++) {
    const { capture } = await park(localExec, ['origin/main']);
    assert.deepEqual(capture.receipts, []);
    const result = await executeParkedGitMutation(
      vars,
      { slotId: 'proof', targetTrees: ['origin/main'] },
      capture,
      'git reset --hard origin/main && git clean -fd',
      localExec,
    );
    assert.equal(result.exitCode, 0, result.stderr);
  }
  assert.deepEqual(await inventory(), []);
  for (const file of ['.agents/skills/two/deep/notes.md', '.husky/_/husky.sh'])
    assert.equal(await readFile(path.join(repo, file), 'utf8'), `${file}\n`, 'clean leaves it');
});

test('an untracked file beside ignored ones is parked without them', async (t) => {
  const { write, park, saved, git } = await fixture(t);
  await write('.agents/skills/one/SKILL.md');
  await write('.agents/notes.md');
  await write('.agents/plans/next.md');
  const { receipt } = await park();
  assert.deepEqual(saved(receipt.ref), ['.agents/notes.md', '.agents/plans/next.md']);
  assert.equal(git('show', `${receipt.ref}:.agents/notes.md`), '.agents/notes.md');
  assert.equal(receipt.keepsIgnored, undefined);
});

test('only the files a target stops ignoring are parked from an ignored directory', async (t) => {
  const { repo, vars, git, write, commit, park, prune, saved } = await fixture(
    t,
    '.agents/skills/\n',
  );
  git('checkout', '-qb', 'target');
  await write('.gitignore', '.agents/skills/*\n!.agents/skills/kept/\n');
  commit('target ignores less');
  git('checkout', '-q', 'main');
  await write('.agents/skills/one/SKILL.md');
  await write('.agents/skills/kept/work.md');
  const { capture, receipt } = await park(localExec, ['target']);
  assert.deepEqual(saved(receipt.ref), ['.agents/skills/kept/work.md']);
  assert.equal(receipt.keepsIgnored, true);
  const result = await executeParkedGitMutation(
    vars,
    { slotId: 'proof', targetTrees: ['target'] },
    capture,
    'git reset --hard target && git clean -fd',
    localExec,
  );
  assert.equal(result.exitCode, 0, result.stderr);
  assert.equal(
    existsSync(path.join(repo, '.agents/skills/kept/work.md')),
    false,
    'clean removed it',
  );
  assert.equal(existsSync(path.join(repo, '.agents/skills/one/SKILL.md')), true);
  assert.deepEqual(await prune(), [], 'ignored files saved on purpose are kept');
});

const sweep = sweepingExec('.agents/', '.husky/_/');

test('retention drops a swept snapshot once it is unprotected and its commit is published', async (t) => {
  const { git, write, park, inventory, prune, saved } = await fixture(t);
  await write('.agents/skills/one/SKILL.md');
  await write('.husky/_/.gitignore', '*\n');
  await write('.husky/_/husky.sh');
  const swept = (await park(sweep)).receipt.ref;
  assert.deepEqual(saved(swept), [
    '.agents/skills/one/SKILL.md',
    '.husky/_/.gitignore',
    '.husky/_/husky.sh',
  ]);
  git('checkout', '-qb', 'ticket');
  git('commit', '-qm', 'unpublished', '--allow-empty');
  const unpublished = (await park(sweep)).receipt.ref;

  assert.deepEqual(await prune([swept]), [], 'a protected snapshot stays');
  assert.deepEqual(await prune(), [[swept, 'ignored']]);
  assert.deepEqual(await inventory(), [unpublished], 'it alone keeps its commit reachable');
  git('push', '-q', 'origin', 'ticket');
  assert.deepEqual(await prune(), [[unpublished, 'ignored']]);
  assert.deepEqual(await inventory(), []);
});

const otherWork: Record<string, (f: Awaited<ReturnType<typeof fixture>>) => Promise<unknown>> = {
  'an untracked file': (f) => f.write('.agents/notes.md'),
  'an edited file': (f) => f.write('tracked', 'edited\n'),
  'a staged change the working file no longer shows': async (f) => {
    await f.write('tracked', 'edited\n');
    f.git('add', 'tracked');
    await f.write('tracked');
  },
  'a deleted file': (f) => rm(path.join(f.repo, 'tracked')),
};
for (const [name, change] of Object.entries(otherWork))
  test(`retention keeps a swept snapshot that also holds ${name}`, async (t) => {
    const f = await fixture(t);
    await f.write('.agents/skills/one/SKILL.md');
    await change(f);
    const { ref } = (await f.park(sweep)).receipt;
    assert.ok(f.saved(ref).includes('.agents/skills/one/SKILL.md'));
    assert.deepEqual(await f.prune(), []);
    assert.deepEqual(await f.inventory(), [ref]);
  });

test('retention keeps ignored files the base tracks, exposes, or only local excludes cover', async (t) => {
  const { repo, git, write, commit, park, inventory, prune } = await fixture(t);
  git('checkout', '-qb', 'ticket');
  git('push', '-q', 'origin', 'ticket');
  git('checkout', '-q', 'main');
  await write('.agents/skills/one/SKILL.md', 'tracked by main\n');
  git('add', '--force', '.agents');
  commit('main tracks a skill');
  git('push', '-q', 'origin', 'main');
  git('checkout', '-q', 'ticket');
  await write('.agents/skills/one/SKILL.md', 'local copy\n');
  await park(sweep);

  git('checkout', '-qf', 'main');
  git('rm', '-rq', '.agents');
  await write('.gitignore', '');
  commit('main ignores nothing');
  git('push', '-q', 'origin', 'main');
  git('checkout', '-q', 'ticket');
  await write('.agents/skills/two/SKILL.md');
  await park(sweep);

  git('checkout', '-q', 'main');
  await rm(path.join(repo, '.agents'), { recursive: true });
  await writeFile(path.join(repo, '.git/info/exclude'), 'notes.md\n');
  await write('.agents/local/notes.md');
  await park(sweep);

  const all = await inventory();
  assert.equal(all.length, 3);
  assert.deepEqual(await prune(), []);
  assert.deepEqual(await inventory(), all);
});

test('retention keeps files the snapshot itself did not ignore, or ignored with their directory', async (t) => {
  const { git, write, commit, park, inventory, prune } = await fixture(t);
  git('checkout', '-qb', 'ticket');
  await write('.gitignore', '');
  commit('ticket ignores nothing');
  git('push', '-q', 'origin', 'ticket');
  await write('.agents/skills/one/SKILL.md', 'work on this branch\n');
  await park(sweep);

  // The old capture never swept an ignored directory: a reset target asked for this one.
  git('checkout', '-q', 'main');
  await write('.gitignore', '.agents/\n');
  commit('main ignores the directory');
  git('push', '-q', 'origin', 'main');
  await park(sweep);

  const all = await inventory();
  assert.equal(all.length, 2);
  assert.deepEqual(await prune(), []);
  assert.deepEqual(await inventory(), all);
});
