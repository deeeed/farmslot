import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, lstatSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';

import {
  buildTempScratchDeleteCommand,
  buildTempScrubCommand,
  buildTempTaskDirListCommand,
  parseTempScratchDeleteOutput,
  parseTempScrubOutput,
} from './temp-scrub.js';

const execFileAsync = promisify(execFile);

async function slotWith(files: string[]) {
  const parent = await realpath(await mkdtemp(path.join(tmpdir(), 'farmslot-temp-scrub-')));
  const repo = path.join(parent, 'slot');
  for (const rel of files) {
    await mkdir(path.dirname(path.join(repo, rel)), { recursive: true });
    await writeFile(path.join(repo, rel), 'answer');
  }
  await mkdir(path.join(repo, 'temp'), { recursive: true });
  return { parent, repo };
}

const gitEnv = {
  ...process.env,
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 'Fixture',
  GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
  GIT_COMMITTER_NAME: 'Fixture',
  GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
};
const run = async (command: string) =>
  (await execFileAsync('bash', ['-c', command], { env: gitEnv })).stdout;
const git = async (cwd: string, ...args: string[]) =>
  (await execFileAsync('git', ['-C', cwd, ...args], { env: gitEnv })).stdout.trim();
const scrub = async (repo: string, keep: string[]) =>
  parseTempScrubOutput(await run(buildTempScrubCommand({ repo, keep, taskRoot: 'temp/tasks' })));

test('temp/ is cleared of every run leftover except farm state and the kept task dirs', async (t) => {
  const { parent, repo } = await slotWith([
    'temp/farmslot/deps.lock-hash',
    'temp/recipe/harness/state.json',
    'temp/recipe/runtime/terminal/browser.pid',
    'temp/recipe/runs/tat-4505/trace.json',
    'temp/tasks/feat/tat-4752-1123-101010/TASK.md',
    'temp/tasks/fix/tat-4591-1111-173307/TASK.md',
    'temp/tasks/feat/current-1125-090000/TASK.md',
    'temp/scratch-tat4752/fix-notes.md',
    'temp/LEAD-STEER-4505-core.md',
    'outside/secret.md',
  ]);
  t.after(() => rm(parent, { recursive: true, force: true }));
  await symlink(path.join(repo, 'outside'), path.join(repo, 'temp/linked-outside'));

  const result = await scrub(repo, [
    'temp/farmslot',
    'temp/recipe/harness',
    'temp/recipe/runtime/terminal',
    'temp/tasks/feat/current-1125-090000',
  ]);

  assert.deepEqual(result.refused, []);
  for (const kept of [
    'temp/farmslot/deps.lock-hash',
    'temp/recipe/harness/state.json',
    'temp/recipe/runtime/terminal/browser.pid',
    'temp/tasks/feat/current-1125-090000/TASK.md',
    'outside/secret.md',
  ])
    assert.equal(existsSync(path.join(repo, kept)), true, kept);
  for (const gone of [
    'temp/recipe/runs',
    'temp/tasks/feat/tat-4752-1123-101010',
    'temp/tasks/fix',
    'temp/scratch-tat4752',
    'temp/LEAD-STEER-4505-core.md',
  ])
    assert.equal(existsSync(path.join(repo, gone)), false, gone);
  assert.throws(() => lstatSync(path.join(repo, 'temp/linked-outside')), 'the link is unlinked');
  const removed = result.removed.map(({ path: p }) => p);
  assert.ok(removed.includes('temp/tasks/fix/tat-4591-1111-173307'), 'each task dir is named');
  assert.ok(removed.includes('temp/tasks/fix'), 'an emptied flow folder goes too');
  assert.equal(result.removed.find(({ path: p }) => p === 'temp/linked-outside')?.kind, 'link');
});

test('nested clones and bare repos are deleted outright and named with their kind', async (t) => {
  const { parent, repo } = await slotWith([
    'temp/tasks/feat/tat-4800/TASK.md',
    'temp/tasks/goal3-clone/src/answer.ts',
    'temp/scratch-x/notes.md',
  ]);
  t.after(() => rm(parent, { recursive: true, force: true }));
  // A clone directly under the task root and one in a task dir, plus a bare repo in scratch.
  await git(repo, 'init', '-q', path.join(repo, 'temp/tasks/goal3-clone'));
  await git(repo, 'init', '-q', path.join(repo, 'temp/tasks/feat/tat-4800/clone'));
  await git(repo, 'init', '-q', '--bare', path.join(repo, 'temp/scratch-x/bare.git'));

  const result = await scrub(repo, []);

  assert.deepEqual(result.refused, []);
  assert.deepEqual(
    result.removed
      .filter(({ kind }) => !['file', 'dir', 'link'].includes(kind))
      .sort((a, b) => a.path.localeCompare(b.path)),
    [
      { path: 'temp/scratch-x/bare.git', kind: 'bare' },
      { path: 'temp/tasks/feat/tat-4800/clone', kind: 'clone' },
      { path: 'temp/tasks/goal3-clone', kind: 'clone' },
    ],
  );
  for (const gone of ['temp/tasks/goal3-clone', 'temp/tasks/feat', 'temp/scratch-x'])
    assert.equal(existsSync(path.join(repo, gone)), false, gone);
});

test('a linked worktree goes through worktree remove; its sibling outside temp/ keeps its admin', async (t) => {
  const { parent, repo } = await slotWith(['temp/tasks/feat/wt-task/TASK.md']);
  t.after(() => rm(parent, { recursive: true, force: true }));
  const origin = path.join(parent, 'origin-clone');
  await git(parent, 'init', '-q', '-b', 'main', origin);
  await git(origin, 'commit', '-q', '--allow-empty', '-m', 'base');
  const inside = path.join(repo, 'temp/tasks/feat/wt-task/wt');
  const outside = path.join(parent, 'outside-wt');
  await git(origin, 'worktree', 'add', '-q', '-b', 'inside', inside);
  await git(origin, 'worktree', 'add', '-q', '-b', 'outside', outside);
  await writeFile(path.join(outside, 'draft.md'), 'kept\n');
  // An unmounted volume looks like a missing worktree to prune; remove must not touch it.
  const missing = path.join(parent, 'unmounted-wt');
  await git(origin, 'worktree', 'add', '-q', '-b', 'unmounted', missing);
  await rm(missing, { recursive: true });

  const result = await scrub(repo, []);

  assert.deepEqual(result.refused, []);
  assert.deepEqual(
    result.removed.find(({ path: p }) => p === 'temp/tasks/feat/wt-task/wt'),
    { path: 'temp/tasks/feat/wt-task/wt', kind: 'linked worktree (branch inside kept)' },
  );
  const listed = await git(origin, 'worktree', 'list', '--porcelain');
  assert.doesNotMatch(listed, /wt-task/, "the removed worktree's admin data is gone");
  assert.match(listed, /outside-wt/, 'the sibling stays registered');
  assert.match(listed, /unmounted-wt/, 'a missing sibling is not pruned');
  assert.equal(await git(outside, 'status', '--porcelain'), '?? draft.md');
});

test('a checkout holding a kept path is refused, not deleted whole', async (t) => {
  const { parent, repo } = await slotWith(['temp/recipe/harness/state.json']);
  t.after(() => rm(parent, { recursive: true, force: true }));
  await git(repo, 'init', '-q', path.join(repo, 'temp/recipe'));

  const result = await scrub(repo, ['temp/recipe/harness']);

  assert.deepEqual(result.refused, [
    { path: 'temp/recipe', reason: 'a Git checkout holding a kept path' },
  ]);
  assert.equal(existsSync(path.join(repo, 'temp/recipe/harness/state.json')), true);
});

test('release deletes temp/tasks-layout scratch, leaves task dirs and refuses checkouts', async (t) => {
  const { parent, repo } = await slotWith([
    'temp/scratch-tat4752/fix-notes.md',
    'temp/tasks/scratch-probe/baseline-run.json',
    'temp/tasks/feat/scratch-tat-4753/probe.mts',
    // A SCRATCH-12 Jira key names a real task dir scratch-12-<date>; TASK.md keeps it in place.
    'temp/tasks/fix/scratch-12-1123-101010/TASK.md',
    'temp/tasks/manual-notes/scratch-export/notes.md',
    'temp/tasks/scratch-locked/x.json',
  ]);
  await git(repo, 'init', '-q', path.join(repo, 'temp/tasks/scratch-clone/repo'));
  const locked = path.join(repo, 'temp/tasks/scratch-locked/inner');
  await mkdir(locked);
  await chmod(locked, 0o000);
  t.after(async () => {
    await chmod(locked, 0o755);
    await rm(parent, { recursive: true, force: true });
  });

  const result = parseTempScratchDeleteOutput(await run(buildTempScratchDeleteCommand({ repo })));

  const rel = (p: string) => path.relative(repo, p);
  assert.deepEqual(result.deleted.map(rel).sort(), [
    'temp/scratch-tat4752',
    'temp/tasks/feat/scratch-tat-4753',
    'temp/tasks/scratch-probe',
  ]);
  assert.deepEqual(result.refused.map((entry) => rel(entry.path)).sort(), [
    'temp/tasks/scratch-clone',
    'temp/tasks/scratch-locked',
  ]);
  for (const kept of [
    'temp/tasks/fix/scratch-12-1123-101010/TASK.md',
    'temp/tasks/manual-notes/scratch-export/notes.md',
    'temp/tasks/scratch-clone/repo/.git',
    'temp/tasks/scratch-locked/x.json',
  ])
    assert.equal(existsSync(path.join(repo, kept)), true, kept);
});

test('a symlinked ancestor of a kept path is left, and a symlinked temp/ is refused', async (t) => {
  const { parent, repo } = await slotWith(['elsewhere/runtime/terminal/browser.pid']);
  t.after(() => rm(parent, { recursive: true, force: true }));
  await symlink(path.join(repo, 'elsewhere'), path.join(repo, 'temp/recipe'));

  const kept = await scrub(repo, ['temp/recipe/runtime/terminal']);
  assert.deepEqual(kept.removed, []);
  assert.deepEqual(kept.kept, [{ path: 'temp/recipe', reason: 'a symlink holding a kept path' }]);
  assert.equal(existsSync(path.join(repo, 'temp/recipe/runtime/terminal/browser.pid')), true);

  await rm(path.join(repo, 'temp'), { recursive: true });
  await symlink(path.join(repo, 'elsewhere'), path.join(repo, 'temp'));
  const refused = await scrub(repo, []);
  assert.equal(refused.refused.length, 1);
  assert.match(refused.refused[0]!.reason, /not a plain directory/);
  assert.equal(existsSync(path.join(repo, 'elsewhere/runtime/terminal/browser.pid')), true);
});

// macOS nodes run slot commands with `zsh -f -c`, where an unmatched shell glob aborts; CI
// (Ubuntu) has no zsh, so the same checks also run under bash.
for (const [shell, args] of [
  ['/bin/zsh', ['-f', '-c']],
  ['/bin/bash', ['-c']],
] as const)
  test(
    `the task-dir listing runs under ${shell} with no task root, an empty one or empty flows`,
    { skip: !existsSync(shell) && `${shell} is not installed` },
    async (t) => {
      const { parent, repo } = await slotWith(['outside/feat/x/TASK.md']);
      t.after(() => rm(parent, { recursive: true, force: true }));
      const inShell = async (command: string) =>
        (await execFileAsync(shell, [...args, command], { env: gitEnv })).stdout;
      const list = () => inShell(buildTempTaskDirListCommand({ repo, taskRoot: 'temp/tasks' }));
      assert.equal(await list(), '', 'no temp/tasks');
      await mkdir(path.join(repo, 'temp/tasks/feat'), { recursive: true });
      assert.equal(await list(), '', 'only an empty flow folder');
      await mkdir(path.join(repo, 'temp/tasks/fix/tat-1'), { recursive: true });
      await writeFile(path.join(repo, 'temp/tasks/fix/tat-1/TASK.md'), 'x');
      await mkdir(path.join(repo, 'temp/tasks/goal3-x'), { recursive: true });
      await writeFile(path.join(repo, 'temp/tasks/goal3-x/TASK.md'), 'x');
      // A symlinked flow folder is not entered: its task dirs are not this slot's.
      await symlink(path.join(repo, 'outside/feat'), path.join(repo, 'temp/tasks/linked'));
      assert.deepEqual((await list()).split('\n').filter(Boolean), [
        'temp/tasks/fix/tat-1',
        'temp/tasks/goal3-x',
      ]);
      const scrubbed = parseTempScrubOutput(
        await inShell(buildTempScrubCommand({ repo, keep: [], taskRoot: 'temp/tasks' })),
      );
      assert.deepEqual(scrubbed.refused, [], `the scrub runs under ${shell} too`);
    },
  );

test('a locked or unregistered worktree is deleted; a clone owning one outside temp/ is refused', async (t) => {
  const { parent, repo } = await slotWith([]);
  t.after(() => rm(parent, { recursive: true, force: true }));
  const origin = path.join(parent, 'origin-clone');
  await git(parent, 'init', '-q', '-b', 'main', origin);
  await git(origin, 'commit', '-q', '--allow-empty', '-m', 'base');
  const locked = path.join(repo, 'temp/tasks/locked-wt');
  await git(origin, 'worktree', 'add', '-q', '-b', 'locked', locked);
  await git(origin, 'worktree', 'lock', locked);
  // A `.git` file Git does not list at this path: a copied worktree.
  const copied = path.join(repo, 'temp/scratch-copy');
  await mkdir(copied, { recursive: true });
  await writeFile(
    path.join(copied, '.git'),
    `gitdir: ${path.join(origin, '.git/worktrees/locked-wt')}\n`,
  );
  // A clone inside temp/ whose own worktree lives outside it.
  const clone = path.join(repo, 'temp/tasks/owner-clone');
  await git(parent, 'init', '-q', '-b', 'main', clone);
  await git(clone, 'commit', '-q', '--allow-empty', '-m', 'base');
  await git(clone, 'worktree', 'add', '-q', '-b', 'away', path.join(parent, 'away-wt'));

  const result = await scrub(repo, []);

  assert.deepEqual(
    result.removed
      .filter(({ kind }) => kind !== 'dir')
      .map(({ path: p, kind }) => [p, kind])
      .sort(),
    [
      ['temp/scratch-copy', 'clone'],
      ['temp/tasks/locked-wt', 'linked worktree (branch locked kept)'],
    ],
  );
  assert.doesNotMatch(await git(origin, 'worktree', 'list'), /locked-wt/);
  assert.deepEqual(result.refused, [
    {
      path: 'temp/tasks/owner-clone',
      reason: `a repository whose worktree ${path.relative(repo, path.join(parent, 'away-wt'))} is outside temp/ or kept`,
    },
  ]);
  assert.equal(existsSync(path.join(parent, 'away-wt/.git')), true);
});

test('a cut-off last line of a stopped scrub drops only itself; a clean exit parses every line', () => {
  const stdout = [
    JSON.stringify({ kind: 'removed', path: 'temp/a', detail: 'dir' }),
    JSON.stringify({ kind: 'removed', path: 'temp/b', detail: 'clone' }),
    '{"kind": "removed", "path": "temp/c", "de',
  ].join('\n');
  assert.deepEqual(parseTempScrubOutput(stdout, true).removed, [
    { path: 'temp/a', kind: 'dir' },
    { path: 'temp/b', kind: 'clone' },
  ]);
  assert.throws(() => parseTempScrubOutput(stdout), SyntaxError);
});

test('a clone whose worktree is kept, unmounted, recorded relatively or unreadable is refused', async (t) => {
  const { parent, repo } = await slotWith(['temp/tasks/feat/parked-task/TASK.md']);
  t.after(() => rm(parent, { recursive: true, force: true }));
  const clone = async (name: string) => {
    const dir = path.join(repo, 'temp/tasks', name);
    await git(parent, 'init', '-q', '-b', 'main', dir);
    await git(dir, 'commit', '-q', '--allow-empty', '-m', 'base');
    return dir;
  };
  // A worktree in a parked run's kept task dir.
  const keeper = await clone('ref-clone');
  await git(
    keeper,
    'worktree',
    'add',
    '-q',
    '-b',
    'kept',
    path.join(repo, 'temp/tasks/feat/parked-task/wt'),
  );
  // A worktree on a volume that is not mounted now.
  const mounted = await clone('mount-clone');
  await git(mounted, 'worktree', 'add', '-q', '-b', 'away', path.join(parent, 'volume/wt'));
  await rm(path.join(parent, 'volume'), { recursive: true });
  // worktree.useRelativePaths: the record is relative to its admin dir, not the process cwd. Its
  // worktree is inside temp/ (sorted after the clone), so the clone may go.
  const relative = await clone('relative-clone');
  const inside = path.join(repo, 'temp/zz-rel-wt');
  await git(relative, 'worktree', 'add', '-q', '-b', 'rel', inside);
  const admin = path.join(relative, '.git/worktrees/zz-rel-wt');
  await writeFile(
    path.join(admin, 'gitdir'),
    `${path.relative(admin, path.join(inside, '.git'))}\n`,
  );
  // A record that cannot be read is not a missing one: refused, not deleted.
  const unreadable = await clone('unreadable-clone');
  await git(unreadable, 'worktree', 'add', '-q', '-b', 'locked-record', path.join(parent, 'u-wt'));
  const record = path.join(unreadable, '.git/worktrees/u-wt/gitdir');
  await chmod(record, 0o000);

  const result = await scrub(repo, ['temp/tasks/feat/parked-task']);

  assert.deepEqual(result.refused.map(({ path: p }) => p).sort(), [
    'temp/tasks/mount-clone',
    'temp/tasks/ref-clone',
    'temp/tasks/unreadable-clone',
  ]);
  assert.equal(existsSync(path.join(repo, 'temp/tasks/relative-clone')), false);
  for (const kept of ['ref-clone/.git', 'mount-clone/.git', 'unreadable-clone/.git'])
    assert.equal(existsSync(path.join(repo, 'temp/tasks', kept)), true, kept);
});

test('prepare clears read-only module caches without changing link targets or farm state', async (t) => {
  const cache = 'temp/go-toolchain/gopath/pkg/mod/example.org/mod@v1';
  const { parent, repo } = await slotWith([
    `${cache}/go.mod`,
    'outside/file',
    'temp/farmslot/lock',
  ]);
  const dir = path.join(repo, cache);
  const outside = path.join(repo, 'outside');
  const kept = path.join(repo, 'temp/farmslot');
  t.after(async () => {
    for (const p of [path.dirname(dir), dir, outside, kept])
      if (existsSync(p)) await chmod(p, 0o755);
    await rm(parent, { recursive: true, force: true });
  });
  await symlink(outside, path.join(dir, 'link'));
  await symlink(path.join(outside, 'file'), path.join(dir, 'file-link'));
  await chmod(path.join(outside, 'file'), 0o444);
  await chmod(path.join(dir, 'go.mod'), 0o444);
  for (const p of [dir, path.dirname(dir), outside, kept]) await chmod(p, 0o555);

  const result = await scrub(repo, ['temp/farmslot']);
  assert.deepEqual(result.refused, []);
  assert.deepEqual(result.removed, [{ path: 'temp/go-toolchain', kind: 'dir' }]);
  assert.equal(existsSync(path.join(repo, 'temp/go-toolchain')), false);
  assert.equal(lstatSync(outside).mode & 0o777, 0o555);
  assert.equal(lstatSync(path.join(outside, 'file')).mode & 0o777, 0o444);
  assert.equal(lstatSync(kept).mode & 0o777, 0o555);
  assert.ok(existsSync(path.join(kept, 'lock')));
});

test('scratch cleanup restores the retained parent mode after unlinking a symlink', async (t) => {
  const { parent, repo } = await slotWith(['temp/scratch-cache/x', 'outside/file']);
  const temp = path.join(repo, 'temp');
  const cache = path.join(temp, 'scratch-cache');
  t.after(async () => {
    for (const p of [temp, cache]) if (existsSync(p)) await chmod(p, 0o755);
    await rm(parent, { recursive: true, force: true });
  });
  await symlink(path.join(repo, 'outside'), path.join(cache, 'link'));
  await chmod(cache, 0o555);
  await chmod(temp, 0o555);
  const result = parseTempScratchDeleteOutput(await run(buildTempScratchDeleteCommand({ repo })));
  assert.deepEqual(result, { deleted: [cache], refused: [] });
  assert.equal(lstatSync(temp).mode & 0o777, 0o555);
  assert.ok(existsSync(path.join(repo, 'outside/file')));
});

test('old task dirs are atomically moved into temp/.trash and reaped asynchronously in the background', async (t) => {
  const { parent, repo } = await slotWith([
    'temp/farmslot/deps.lock-hash',
    'temp/tasks/feat/old-task-1/TASK.md',
    'temp/tasks/feat/old-task-1/artifacts/frame-1.png',
    'temp/tasks/feat/old-task-1/artifacts/frame-2.png',
    'temp/tasks/feat/current-task/TASK.md',
    'temp/.trash/stale-leftover/old.txt',
  ]);
  t.after(() => rm(parent, { recursive: true, force: true }));
  // Nested checkout inside an old task dir is still checked and removed cleanly before trashing.
  await git(repo, 'init', '-q', path.join(repo, 'temp/tasks/feat/old-task-1/nested-clone'));

  const result = await scrub(repo, ['temp/farmslot', 'temp/tasks/feat/current-task']);

  assert.deepEqual(result.refused, []);
  assert.equal(existsSync(path.join(repo, 'temp/tasks/feat/old-task-1')), false);
  assert.equal(existsSync(path.join(repo, 'temp/tasks/feat/current-task/TASK.md')), true);
  assert.equal(existsSync(path.join(repo, 'temp/farmslot/deps.lock-hash')), true);
  assert.ok(
    result.removed.some(
      ({ path: p, kind }) => p === 'temp/tasks/feat/old-task-1/nested-clone' && kind === 'clone',
    ),
  );
  assert.ok(
    result.removed.some(
      ({ path: p, kind }) => p === 'temp/tasks/feat/old-task-1' && kind === 'dir',
    ),
  );
  assert.ok(
    !result.removed.some(({ path: p }) => p.startsWith('temp/.trash')),
    'internal temp/.trash staging dir is never reported as a task removal',
  );

  // Wait briefly for the detached background reaper to finish removing temp/.trash.
  const deadline = Date.now() + 3_000;
  while (existsSync(path.join(repo, 'temp/.trash')) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.equal(
    existsSync(path.join(repo, 'temp/.trash')),
    false,
    'background reaper cleans up temp/.trash asynchronously',
  );
});

test('temp/.trash refuses symlinks, preexisting repos with external worktrees, and surfaces prior reap errors', async (t) => {
  // 1. Symlinked temp/.trash is refused and never redirects renames outside the checkout.
  const symCase = await slotWith(['temp/tasks/feat/t1/TASK.md', 'outside/keep.txt']);
  t.after(() => rm(symCase.parent, { recursive: true, force: true }));
  await symlink(path.join(symCase.repo, 'outside'), path.join(symCase.repo, 'temp/.trash'));
  const symRes = await scrub(symCase.repo, []);
  assert.ok(
    symRes.refused.some((r) => r.path === 'temp/.trash' && /not a plain directory/.test(r.reason)),
  );
  assert.equal(existsSync(path.join(symCase.repo, 'outside/keep.txt')), true);

  // 2. Preexisting git repo inside temp/.trash owning an external worktree is refused, not blindly deleted.
  const wtCase = await slotWith(['temp/tasks/feat/t2/TASK.md']);
  t.after(() => rm(wtCase.parent, { recursive: true, force: true }));
  const rogueRepo = path.join(wtCase.repo, 'temp/.trash/rogue-repo');
  await mkdir(path.dirname(rogueRepo), { recursive: true });
  await git(wtCase.parent, 'init', '-q', '-b', 'main', rogueRepo);
  await git(rogueRepo, 'commit', '-q', '--allow-empty', '-m', 'base');
  const externalWt = path.join(wtCase.parent, 'external-wt');
  await git(rogueRepo, 'worktree', 'add', '-q', '-b', 'ext', externalWt);
  const wtRes = await scrub(wtCase.repo, []);
  assert.ok(
    wtRes.refused.some(
      (r) => r.path === 'temp/.trash/rogue-repo' && /unexpected Git checkout/.test(r.reason),
    ),
  );
  assert.equal(existsSync(path.join(externalWt, '.git')), true);

  // 3. Prior background reap error sentinel is surfaced as refused once, then consumed so retry recovers.
  const errCase = await slotWith(['temp/.trash/.reap-error']);
  t.after(() => rm(errCase.parent, { recursive: true, force: true }));
  await writeFile(path.join(errCase.repo, 'temp/.trash/.reap-error'), 'uuid1: EACCES');
  const errRes = await scrub(errCase.repo, []);
  assert.ok(
    errRes.refused.some(
      (r) => r.path === 'temp/.trash' && /prior background reap failed.*EACCES/.test(r.reason),
    ),
  );
  const retryRes = await scrub(errCase.repo, []);
  assert.deepEqual(
    retryRes.refused,
    [],
    'consuming .reap-error allows subsequent scrub to recover',
  );

  // 4. Bare git repo rooted directly at temp/.trash owning an external worktree is refused without mutation.
  const bareTrashCase = await slotWith([]);
  t.after(() => rm(bareTrashCase.parent, { recursive: true, force: true }));
  const bareTrash = path.join(bareTrashCase.repo, 'temp/.trash');
  await git(bareTrashCase.parent, 'init', '-q', '--bare', '-b', 'main', bareTrash);
  const seed = path.join(bareTrashCase.parent, 'seed');
  await git(bareTrashCase.parent, 'clone', '-q', bareTrash, seed);
  await git(seed, 'commit', '-q', '--allow-empty', '-m', 'init');
  await git(seed, 'push', '-q', 'origin', 'HEAD:refs/heads/main');
  const bareExtWt = path.join(bareTrashCase.parent, 'bare-ext-wt');
  await git(bareTrash, 'worktree', 'add', '-q', '-b', 'ext2', bareExtWt, 'main');
  const bareRes = await scrub(bareTrashCase.repo, []);
  assert.ok(
    bareRes.refused.some(
      (r) => r.path === 'temp/.trash' && /unexpected Git checkout/.test(r.reason),
    ),
  );
  assert.equal(existsSync(path.join(bareExtWt, '.git')), true);
});

test('FD-pinned trash removal ignores temp/.trash swaps after enumeration and refuses unexpected checkouts without mutation', async (t) => {
  const { parent, repo } = await slotWith([
    'temp/.trash/victim/sub/answer.txt',
    'decoy/victim/sub/keep.txt',
    'temp/tasks/feat/ro-task/ro-dir/file.txt',
  ]);
  const roDir = path.join(repo, 'temp/tasks/feat/ro-task/ro-dir');
  const roFile = path.join(roDir, 'file.txt');
  const origSub = path.join(repo, 'temp/.trash/victim/sub');
  const trashRepo = path.join(repo, 'temp/.trash/unexpected-repo');
  const decoyRepo = path.join(repo, 'decoy/unexpected-repo');
  await git(parent, 'init', '-q', trashRepo);
  await git(parent, 'init', '-q', decoyRepo);
  await writeFile(path.join(decoyRepo, 'keep.txt'), 'decoy-checkout\n');
  t.after(async () => {
    for (const p of [roDir, origSub, path.join(repo, 'temp/.trash-moved/victim/sub')]) {
      if (existsSync(p)) await chmod(p, 0o755);
    }
    await rm(parent, { recursive: true, force: true });
  });

  // Make the original entry inside .trash read-only so permission-retry via pinned fd is exercised.
  await chmod(path.join(origSub, 'answer.txt'), 0o444);
  await chmod(origSub, 0o555);

  // Execute the real prepare_trash_root logic from buildTempScrubCommand, injecting a swap of
  // temp/.trash -> temp/.trash-moved and decoy -> temp/.trash right after enumerating fd.
  const baseCmd = buildTempScrubCommand({ repo, keep: [], taskRoot: 'temp/tasks' });
  const pyStart = baseCmd.indexOf('import json,');
  const pyEnd = baseCmd.lastIndexOf('\nPY');
  const pyBody = baseCmd.slice(pyStart, pyEnd);
  assert.ok(
    pyBody.includes('for name in sorted(os.listdir(fd)):'),
    'expected FD-pinned trash enumeration loop in buildTempScrubCommand',
  );
  const injectedPy = pyBody.replace(
    '    for name in sorted(os.listdir(fd)):',
    [
      '    _names = sorted(os.listdir(fd))',
      '    os.rename(trash_root, os.path.join(temp, ".trash-moved"))',
      '    os.rename(os.path.join(repo, "decoy"), trash_root)',
      '    for name in _names:',
    ].join('\n'),
  );
  // Stop after prepare_trash_root() so we assert its exact FD-pinned + checkout-refusal behavior.
  const prepareOnlyPy = injectedPy.replace(
    '        scrub(temp)\n        finish_trash_reap()',
    '        pass',
  );
  const swapOut = (
    await execFileAsync(
      'python3',
      ['-c', prepareOnlyPy, JSON.stringify({ repo, keep: [], taskRoot: 'temp/tasks' })],
      { env: gitEnv },
    )
  ).stdout;
  const swapRes = parseTempScrubOutput(swapOut);

  assert.equal(
    existsSync(path.join(repo, 'temp/.trash/victim/sub/keep.txt')),
    true,
    'decoy plain dir swapped into temp/.trash after enumeration must remain untouched',
  );
  assert.equal(
    existsSync(path.join(repo, 'temp/.trash/unexpected-repo/keep.txt')),
    true,
    'decoy checkout swapped into temp/.trash after enumeration must remain untouched',
  );
  assert.equal(
    existsSync(path.join(repo, 'temp/.trash-moved/victim')),
    false,
    'original read-only entry inside the pinned fd must be deleted and not survive under the renamed dir',
  );
  assert.ok(
    swapRes.refused.some(
      (r) => r.path === 'temp/.trash/unexpected-repo' && /unexpected Git checkout/.test(r.reason),
    ),
    'unexpected checkout inside pinned trash is refused before mutation',
  );

  // Also verify prepare_trash_root and spawn_trash_reaper never call remove_tree or remove_checkout,
  // and cleanly reap a read-only old task directory asynchronously.
  await rm(path.join(repo, 'temp/.trash'), { recursive: true, force: true });
  await rm(path.join(repo, 'temp/.trash-moved'), { recursive: true, force: true });
  await chmod(roFile, 0o444);
  await chmod(roDir, 0o555);
  const trashHelperSection = baseCmd.slice(
    baseCmd.indexOf('def prepare_trash_root():'),
    baseCmd.indexOf('def remove_scrubbed_dir(path):'),
  );
  assert.equal(
    trashHelperSection.includes('remove_tree('),
    false,
    'prepare_trash_root and spawn_trash_reaper must not call path-based remove_tree',
  );
  assert.equal(
    trashHelperSection.includes('remove_checkout('),
    false,
    'prepare_trash_root and spawn_trash_reaper must not call path-based remove_checkout',
  );
  const roRes = parseTempScrubOutput(await run(baseCmd));
  assert.deepEqual(roRes.refused, []);
  const deadline = Date.now() + 3_000;
  while (existsSync(path.join(repo, 'temp/.trash')) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.equal(existsSync(path.join(repo, 'temp/.trash')), false);
});
