import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { GIT_DIFF_COMMAND } from '@farmslot/agent-runtime/scripts/git-diff.cjs';
import { reviewSnapshotIdentityText } from '@farmslot/protocol';

import { projectSourceDiffPathspecs } from '../run-engine/diff-artifacts.js';
import { makeVars } from '../runners/test-fixtures.js';

import { reviewDeltaSinceReviewedHead } from './interdiff.js';
import {
  captureCurrentReviewSnapshot,
  parseReviewSnapshotArtifact,
  parseUntrackedFileManifest,
  preferredRemoteReviewBaseRef,
  reviewAttemptFromResult,
  tmuxListReviewWindowIdsSnippet,
} from './snapshots.js';

test('untracked manifest binds paths, modes, and blob identities into the review diff', () => {
  const emptyBlob = 'e69de29bb2d1d6434b8b29ae775ad8c2e48c5391';
  const files = parseUntrackedFileManifest(
    [
      '100644',
      emptyBlob,
      'empty file.ts',
      '100755',
      'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      'src/a.ts',
      '',
    ].join('\0'),
  );

  assert.deepEqual(files, [
    { path: 'empty file.ts', blobSha: emptyBlob, mode: '100644' },
    { path: 'src/a.ts', blobSha: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', mode: '100755' },
  ]);
  const diff = reviewSnapshotIdentityText('', files);
  assert.match(diff, new RegExp(emptyBlob));
  assert.match(diff, /"empty file\.ts"/);
  assert.notEqual(
    diff,
    reviewSnapshotIdentityText('', [{ path: 'renamed.ts', blobSha: emptyBlob, mode: '100644' }]),
  );
  assert.notEqual(
    diff,
    reviewSnapshotIdentityText('', [
      { path: 'empty file.ts', blobSha: emptyBlob, mode: '100755' },
      { path: 'src/a.ts', blobSha: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', mode: '100755' },
    ]),
  );
});

test('untracked manifest rejects truncated entries', () => {
  assert.throws(
    () => parseUntrackedFileManifest('100644\0aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\0'),
    /field count/i,
  );
  assert.throws(() => parseUntrackedFileManifest('100644\0'), /field count/i);
});

test('parseReviewSnapshotArtifact rejects a missing or invalid launch snapshot', () => {
  assert.equal(parseReviewSnapshotArtifact(''), null);
  assert.equal(
    parseReviewSnapshotArtifact(
      JSON.stringify({ source: 'local-git', capturedAt: '2026-08-03T00:00:00.000Z' }),
    ),
    null,
  );
  assert.equal(
    parseReviewSnapshotArtifact(
      JSON.stringify({
        source: 'local-git',
        capturedAt: '2026-08-03T00:00:00.000Z',
        headSha: 'deadbeef',
      }),
    )?.headSha,
    'deadbeef',
  );
});

test('tmuxListReviewWindowIdsSnippet lists review windows by id, not ambiguous name target', () => {
  const snippet = tmuxListReviewWindowIdsSnippet('mme-1');

  assert.match(snippet, /list-windows -t 'mme-1'/);
  assert.match(snippet, /window_id/);
  assert.match(snippet, /window_name/);
  assert.match(snippet, /review/);
  assert.doesNotMatch(snippet, /list-panes -t .*:review/);
  assert.doesNotMatch(snippet, /kill-window/);
});

test('preferredRemoteReviewBaseRef refreshes remote branches without rewriting explicit refs', () => {
  assert.equal(preferredRemoteReviewBaseRef('main'), 'origin/main');
  assert.equal(preferredRemoteReviewBaseRef('release/1.2'), 'origin/release/1.2');
  assert.equal(preferredRemoteReviewBaseRef('origin/main'), 'origin/main');
  assert.equal(preferredRemoteReviewBaseRef('refs/heads/main'), null);
});

test('incomplete reviewer output records a skipped attempt, never a pass', () => {
  const attempt = reviewAttemptFromResult({ verdict: 'pass', issues: [], incomplete: true }, 3);
  assert.equal(attempt.verdict, 'skipped');
  assert.equal(attempt.unresolvedCount, 0);
  assert.deepEqual(attempt.artifactPaths, []);
  assert.ok(attempt.completedAt);
});

test('COLD captures the full immutable PR range; WARM uses exactly the verified prior head', async () => {
  const commands: string[] = [];
  const head = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
  const base = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  const prior = 'cccccccccccccccccccccccccccccccccccccccc';
  const deps: NonNullable<Parameters<typeof captureCurrentReviewSnapshot>[2]> = {
    resolveContext: async () => ({ baseRef: 'origin/main', pathspecs: ['.', ':(exclude)tasks'] }),
    exec: async (_vars, command) => {
      commands.push(command);
      let stdout = '';
      if (command.includes(' "$_fs_node" -e '))
        stdout = JSON.stringify({ comparedRanges: [`${prior}..${head}`] });
      else if (command === 'git rev-parse HEAD') stdout = head;
      else if (
        command.startsWith('git --no-replace-objects merge-base') &&
        !command.includes('--is-ancestor')
      )
        stdout = base;
      else if (command.includes('--abbrev-ref')) stdout = 'feature';
      else if (command.includes('--numstat')) stdout = '1\t1\tsrc/a.ts';
      else if (command.includes(' diff ')) stdout = 'diff --git a/src/a.ts b/src/a.ts';
      return { exitCode: 0, stdout, stderr: '' };
    },
  };
  const cold = await captureCurrentReviewSnapshot(makeVars(), { mode: 'cold' }, deps);
  assert.equal(cold.snapshot.baseSha, base);
  assert.equal(cold.snapshot.headSha, head);
  assert.ok(
    commands
      .filter((command) => command.includes(' diff '))
      .every((command) => command.includes(base) && command.includes(head)),
  );
  assert.ok(!commands.some((command) => command.includes('ls-files')));
  commands.length = 0;
  const warm = await captureCurrentReviewSnapshot(
    makeVars(),
    { mode: 'warm', lastReviewedHeadSha: prior },
    deps,
  );
  assert.equal(warm.snapshot.baseSha, prior);
  assert.equal(warm.snapshot.headSha, head);
  assert.equal(
    commands.filter((command) => command.includes(' "$_fs_node" -e ')).length,
    1,
    'one batched immutable scope inspection',
  );
  assert.ok(
    commands
      .filter((command) => command.includes(' diff '))
      .every((command) => command.includes(prior) && command.includes(head)),
  );
  const invalid = await captureCurrentReviewSnapshot(
    makeVars(),
    { mode: 'warm', lastReviewedHeadSha: prior },
    {
      ...deps,
      exec: async (...args) =>
        args[1].includes('--is-ancestor')
          ? { exitCode: 1, stdout: '', stderr: '' }
          : deps.exec(...args),
    },
  );
  assert.equal(invalid.snapshot.source, 'unavailable');
  assert.match(invalid.snapshot.error ?? '', /interdiff/);
});

// A real diff proves that source-only filters cannot hide changed documentation.
test('immutable review ranges include committed text and docs excluded by source filters', async () => {
  const repo = await mkdtemp(path.join(tmpdir(), 'review-whole-diff-'));
  const git = (...args: string[]) =>
    execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
  try {
    git('init', '-q');
    await writeFile(path.join(repo, 'README.md'), 'old guide\n');
    await writeFile(path.join(repo, 'message.txt'), 'old message\n');
    git('add', '.');
    git(
      '-c',
      'user.name=Fixture',
      '-c',
      'user.email=fixture@example.invalid',
      'commit',
      '-qm',
      'test: seed',
    );
    const prior = git('rev-parse', 'HEAD');
    await writeFile(path.join(repo, 'README.md'), 'new guide\n');
    await writeFile(path.join(repo, 'message.txt'), 'new message\n');
    git('add', '.');
    git(
      '-c',
      'user.name=Fixture',
      '-c',
      'user.email=fixture@example.invalid',
      'commit',
      '-qm',
      'test: change',
    );
    const deps: NonNullable<Parameters<typeof captureCurrentReviewSnapshot>[2]> = {
      resolveContext: async () => ({ baseRef: prior, pathspecs: ['*.ts'] }),
      exec: async (_vars, command) => ({
        exitCode: 0,
        stdout: execFileSync('bash', ['-c', command], { cwd: repo, encoding: 'utf8' }),
        stderr: '',
      }),
    };
    for (const range of [
      { mode: 'cold' as const },
      { mode: 'warm' as const, lastReviewedHeadSha: prior },
    ]) {
      const captured = await captureCurrentReviewSnapshot(makeVars(), range, deps);
      assert.equal(captured.snapshot.diffStat?.files, 2);
      assert.match(captured.diffText!, /README\.md/);
      assert.match(captured.diffText!, /message\.txt/);
    }
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});

// F250: a podspec is outside the default source filter, but it is part of the
// published change, so the package and a COLD review of the same HEAD must agree.
async function podspecChange(t: test.TestContext) {
  const repo = await mkdtemp(path.join(tmpdir(), 'package-review-diff-'));
  t.after(() => rm(repo, { recursive: true, force: true }));
  const commit = `git -c commit.gpgsign=false -c user.name=Fixture -c user.email=fixture@example.invalid commit -qm`;
  execFileSync(
    'bash',
    [
      '-c',
      [
        'set -e',
        'git init -q',
        "printf '# Changelog\\n' > CHANGELOG.md",
        'printf "s.version = \'1.0\'\\n" > Moonshine.podspec',
        `git add . && ${commit} seed && git update-ref refs/fixture/base HEAD`,
        "printf '# Changelog\\n\\n- Fix the build phase.\\n' > CHANGELOG.md",
        'printf "s.version = \'1.1\'\\n" > Moonshine.podspec',
        `git add CHANGELOG.md Moonshine.podspec && ${commit} fix`,
      ].join('\n'),
    ],
    { cwd: repo },
  );
  const deps: NonNullable<Parameters<typeof captureCurrentReviewSnapshot>[2]> = {
    resolveContext: async () => ({
      baseRef: 'refs/fixture/base',
      pathspecs: projectSourceDiffPathspecs(null),
    }),
    exec: async (_vars, command) => ({
      exitCode: 0,
      stdout: execFileSync('bash', ['-c', command], { cwd: repo, encoding: 'utf8' }),
      stderr: '',
    }),
  };
  const capture = async (range: Parameters<typeof captureCurrentReviewSnapshot>[1]) =>
    (await captureCurrentReviewSnapshot(makeVars(), range, deps)).snapshot;
  return { repo, capture };
}

test('a clean package fingerprints the committed change a cold review of its HEAD certifies', async (t) => {
  const { capture } = await podspecChange(t);
  const cold = await capture({ mode: 'cold' });
  const pkg = await capture({ baseRef: 'refs/fixture/base' });
  assert.equal(pkg.diffHash, cold.diffHash);
  assert.deepEqual(pkg.diffStat, { files: 2, additions: 3, deletions: 1 });
});

test('an uncommitted source edit still separates a package from the review of its HEAD', async (t) => {
  const { repo, capture } = await podspecChange(t);
  const cold = await capture({ mode: 'cold' });
  await writeFile(path.join(repo, 'CHANGELOG.md'), '# Changelog\n\n- Uncommitted.\n');
  assert.notEqual((await capture({ baseRef: 'refs/fixture/base' })).diffHash, cold.diffHash);
});

// ADR-063 Amendment 5: after a rebase the delta is the branch's own change at both heads.
test('a rebased lineage delta compares its own change with range-diff and leaves base-only changes out', async (t) => {
  const repo = await mkdtemp(path.join(tmpdir(), 'review-range-diff-'));
  t.after(() => rm(repo, { recursive: true, force: true }));
  const git = (...args: string[]) =>
    execFileSync(
      'git',
      [
        '-c',
        'user.name=Fixture',
        '-c',
        'user.email=fixture@example.invalid',
        '-c',
        'commit.gpgsign=false',
        ...args,
      ],
      { cwd: repo, encoding: 'utf8' },
    ).trim();
  const commit = async (file: string, text: string, message: string) => {
    await writeFile(path.join(repo, file), text);
    git('add', '.');
    git('commit', '-qm', message);
    return git('rev-parse', 'HEAD');
  };
  git('init', '-q', '-b', 'main');
  const forkPoint = await commit('base.txt', 'base\n', 'test: base');
  git('checkout', '-qb', 'feature');
  const reviewed = await commit('feature.txt', 'first\n', 'feat: reviewed change');
  git('checkout', '-q', 'main');
  const mainHead = await commit('main-only.txt', 'from the base branch\n', 'chore: base only');
  git('checkout', '-q', 'feature');
  git('rebase', '-q', 'main');
  const rebased = git('rev-parse', 'HEAD');
  const current = await commit('feature.txt', 'fixed\n', 'fix: address finding');
  const exec = async (command: string) => {
    try {
      return {
        exitCode: 0,
        stdout: execFileSync('bash', ['-c', command], { cwd: repo, encoding: 'utf8' }),
        stderr: '',
      };
    } catch (error) {
      const failed = error as { status?: number; stdout?: string; stderr?: string };
      return {
        exitCode: failed.status ?? 1,
        stdout: failed.stdout ?? '',
        stderr: failed.stderr ?? '',
      };
    }
  };

  const delta = await reviewDeltaSinceReviewedHead(exec, {
    lastReviewedHeadSha: reviewed,
    headSha: current,
    baseRef: 'main',
  });
  assert.deepEqual(delta.comparedRanges, [`${forkPoint}..${reviewed}`, `${mainHead}..${current}`]);
  // The reviewed commit carried over unchanged; the fix is the only new commit.
  assert.match(delta.rangeDiff ?? '', /= 1: +[0-9a-f]+ feat: reviewed change/);
  assert.match(delta.rangeDiff ?? '', /> 2: +[0-9a-f]+ fix: address finding/);
  assert.doesNotMatch(delta.rangeDiff ?? '', /main-only|from the base branch|chore: base only/);
  // While the head descends from the reviewed head, the delta is last..head.
  assert.deepEqual(
    await reviewDeltaSinceReviewedHead(exec, {
      lastReviewedHeadSha: rebased,
      headSha: current,
      baseRef: 'main',
    }),
    { comparedRanges: [`${rebased}..${current}`] },
  );
});

test('working-tree review counts tracked and real untracked identities without patch rows', async (t) => {
  const repo = await mkdtemp(path.join(tmpdir(), 'review-numstat-'));
  t.after(() => rm(repo, { recursive: true, force: true }));
  const git = (...args: string[]) =>
    execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
  git('init', '-q');
  await writeFile(path.join(repo, 'tracked.ts'), 'export const value = 1;\n');
  git('add', '.');
  git(
    '-c',
    'commit.gpgsign=false',
    '-c',
    'user.name=Fixture',
    '-c',
    'user.email=fixture@example.invalid',
    'commit',
    '-qm',
    'test: seed',
  );
  const base = git('rev-parse', 'HEAD');
  await writeFile(path.join(repo, 'tracked.ts'), 'export const value = 2;\n');
  await writeFile(path.join(repo, 'new file.ts'), 'export const added = true;\n');
  await writeFile(path.join(repo, 'empty.ts'), '');
  const deps: NonNullable<Parameters<typeof captureCurrentReviewSnapshot>[2]> = {
    resolveContext: async () => ({ baseRef: base, pathspecs: [] }),
    exec: async (_vars, command) => ({
      exitCode: 0,
      stdout: execFileSync('bash', ['-c', command], { cwd: repo, encoding: 'utf8' }),
      stderr: '',
    }),
  };
  const captured = await captureCurrentReviewSnapshot(makeVars(), undefined, deps);
  assert.deepEqual(captured.snapshot.diffStat, { files: 3, additions: 2, deletions: 1 });
  assert.deepEqual(
    captured.snapshot.untrackedFiles?.map(({ path }) => path),
    ['empty.ts', 'new file.ts'],
  );
  assert.match(captured.diffText ?? '', /diff --git/);
  assert(captured.snapshot.diffHash);
});

test('a base-only override preserves source pathspecs and untracked identities', async () => {
  const commands: string[] = [];
  const base = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  const head = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
  const blob = 'cccccccccccccccccccccccccccccccccccccccc';
  const result = await captureCurrentReviewSnapshot(
    makeVars(),
    { baseRef: 'feature/parent' },
    {
      resolveContext: async (_vars, requestedBase) => {
        assert.equal(requestedBase, 'feature/parent');
        return { baseRef: 'origin/feature/parent', pathspecs: ['src'] };
      },
      exec: async (_vars, command) => {
        commands.push(command);
        const stdout =
          command === 'git rev-parse HEAD'
            ? head
            : command.startsWith('git --no-replace-objects merge-base')
              ? base
              : command.includes('--abbrev-ref')
                ? 'fix/child'
                : command.includes('--numstat')
                  ? '1\t0\tsrc/changed.ts\n'
                  : command.includes('ls-files')
                    ? `100644\0${blob}\0src/new.ts\0`
                    : 'diff --git a/src/changed.ts b/src/changed.ts\n';
        return { exitCode: 0, stdout, stderr: '' };
      },
    },
  );
  assert.equal(result.snapshot.baseRef, 'origin/feature/parent');
  assert.equal(result.snapshot.baseSha, base);
  assert.deepEqual(result.snapshot.untrackedFiles, [
    { path: 'src/new.ts', blobSha: blob, mode: '100644' },
  ]);
  assert.ok(commands.some((command) => command.includes('ls-files')));
  // The committed range is whole; only the worktree's own edits keep the source filter.
  const diffs = commands.filter(
    (command) => command.includes('--numstat') || command.includes('--full-index'),
  );
  assert.ok(diffs.some((command) => command.includes(`${base}' '${head}' -- '.'`)));
  assert.ok(
    diffs
      .filter((command) => !command.includes(base))
      .every((command) => command.includes("'src'")),
  );
});

test('a committed maintenance range never resolves or reads mutable endpoints', async () => {
  const base = 'a'.repeat(40);
  const head = 'b'.repeat(40);
  const commands: string[] = [];
  const result = await captureCurrentReviewSnapshot(
    makeVars(),
    {
      baseRef: 'parent',
      committedBaseSha: base,
      committedHeadSha: head,
    },
    {
      resolveContext: async () => {
        throw new Error('Mutable base resolution must not run');
      },
      exec: async (_vars, command) => {
        commands.push(command);
        const stdout = command.includes('--abbrev-ref')
          ? 'child'
          : command.includes('--numstat')
            ? '1\t0\towned.txt\n'
            : 'verified committed diff\n';
        return { exitCode: 0, stdout, stderr: '' };
      },
    },
  );
  assert.equal(result.snapshot.baseSha, base);
  assert.equal(result.snapshot.headSha, head);
  assert.equal(result.snapshot.baseRef, 'parent');
  assert.ok(commands.some((command) => command.includes(`'${base}' '${head}' -- '.'`)));
  assert.ok(commands.every((command) => !/merge-base|rev-parse HEAD|ls-files/.test(command)));
});

test('captureCurrentReviewSnapshot retries a known-settled RESULT_EXPIRED error once and never retries unconfirmed execution', async () => {
  const { NodeLinkFailure } = await import('@farmslot/protocol');
  const { NodeExecUnconfirmedError } = await import('../fleet/node-rpc.js');
  const base = 'a'.repeat(40);
  const head = 'b'.repeat(40);
  let diffAttempts = 0;
  const result = await captureCurrentReviewSnapshot(
    makeVars(),
    {
      baseRef: 'origin/main',
      committedBaseSha: base,
      committedHeadSha: head,
    },
    {
      resolveContext: async () => ({ baseRef: 'origin/main', pathspecs: ['.'] }),
      exec: async (_vars, command) => {
        if (command.includes('--abbrev-ref'))
          return { exitCode: 0, stdout: 'feat/test', stderr: '' };
        if (command.includes('--numstat')) return { exitCode: 0, stdout: '1\t0\tx\n', stderr: '' };
        diffAttempts++;
        if (diffAttempts === 1) {
          throw new NodeLinkFailure(
            'RESULT_EXPIRED',
            'Output window is incomplete; reconcile the known outcome without replay.',
          );
        }
        return { exitCode: 0, stdout: 'diff --git a/x b/x\n', stderr: '' };
      },
    },
  );
  assert.equal(diffAttempts, 2);
  assert.equal(result.snapshot.source, 'local-git');
  assert.equal(result.snapshot.baseSha, base);
  assert.equal(result.snapshot.headSha, head);

  let unconfirmedAttempts = 0;
  const unconfirmed = await captureCurrentReviewSnapshot(
    makeVars(),
    {
      baseRef: 'origin/main',
      committedBaseSha: base,
      committedHeadSha: head,
    },
    {
      resolveContext: async () => ({ baseRef: 'origin/main', pathspecs: ['.'] }),
      exec: async (_vars, command) => {
        if (command.includes('--abbrev-ref'))
          return { exitCode: 0, stdout: 'feat/test', stderr: '' };
        if (command.includes('--numstat')) return { exitCode: 0, stdout: '1\t0\tx\n', stderr: '' };
        unconfirmedAttempts++;
        throw new NodeExecUnconfirmedError('mini', 'cmd-1', 'timeout');
      },
    },
  );
  assert.equal(unconfirmedAttempts, 1, 'unconfirmed node-link execution must never be replayed');
  assert.equal(unconfirmed.snapshot.source, 'unavailable');
  assert.equal(unconfirmed.snapshot.missingReason, 'slot-exec-error');

  // On an unpinned capture, retrying a late diff glitch must reuse the already-resolved
  // base/head SHAs and never re-run resolveContext (git fetch) or git rev-parse HEAD.
  // merge-base must also target the captured head SHA rather than live HEAD.
  let resolveContextCalls = 0;
  let headCalls = 0;
  let mergeBaseCalls = 0;
  const mergeBaseCommands: string[] = [];
  let unpinnedDiffAttempts = 0;
  const unpinned = await captureCurrentReviewSnapshot(
    makeVars(),
    { mode: 'cold' },
    {
      resolveContext: async () => {
        resolveContextCalls++;
        return { baseRef: 'origin/main', pathspecs: ['.'] };
      },
      exec: async (_vars, command) => {
        if (command === 'git rev-parse HEAD') {
          headCalls++;
          return { exitCode: 0, stdout: head, stderr: '' };
        }
        if (command.startsWith('git --no-replace-objects merge-base')) {
          mergeBaseCalls++;
          mergeBaseCommands.push(command);
          if (mergeBaseCalls === 1) {
            throw new NodeLinkFailure(
              'RESULT_EXPIRED',
              'Output window is incomplete; reconcile the known outcome without replay.',
            );
          }
          return { exitCode: 0, stdout: base, stderr: '' };
        }
        if (command.includes('--abbrev-ref')) {
          return { exitCode: 0, stdout: 'feat/test', stderr: '' };
        }
        if (command.includes('--numstat')) {
          return { exitCode: 0, stdout: '1\t0\tx\n', stderr: '' };
        }
        if (command.includes(' diff ') && !command.includes('--numstat')) {
          unpinnedDiffAttempts++;
          if (unpinnedDiffAttempts === 1) {
            throw new NodeLinkFailure(
              'RESULT_EXPIRED',
              'Output window is incomplete; reconcile the known outcome without replay.',
            );
          }
          return { exitCode: 0, stdout: 'diff --git a/x b/x\n', stderr: '' };
        }
        return { exitCode: 0, stdout: '', stderr: '' };
      },
    },
  );
  assert.equal(resolveContextCalls, 1, 'late diff retry must not re-run resolveContext / fetch');
  assert.equal(headCalls, 1, 'late diff retry must not re-read mutable HEAD');
  assert.equal(mergeBaseCalls, 2, 'failed merge-base retries once against the captured head');
  assert.ok(
    mergeBaseCommands.every(
      (command) => command.includes(`'${head}'`) && !command.includes(' HEAD '),
    ),
    `merge-base must use captured head SHA, got: ${mergeBaseCommands.join('; ')}`,
  );
  assert.equal(unpinnedDiffAttempts, 2, 'only the failed read-only diff command is retried');
  assert.equal(unpinned.snapshot.source, 'local-git');
  assert.equal(unpinned.snapshot.baseSha, base);
  assert.equal(unpinned.snapshot.headSha, head);

  // Preserved structured errorCause lets the review classifier distinguish transient
  // node-link failures from permanent refusals like POLICY_REFUSED.
  const { isRecoverableReviewInfrastructureError, ReviewSnapshotUnavailableError } =
    await import('./terminal-result.js');
  const policyRefused = await captureCurrentReviewSnapshot(
    makeVars(),
    { baseRef: 'origin/main', committedBaseSha: base, committedHeadSha: head },
    {
      resolveContext: async () => ({ baseRef: 'origin/main', pathspecs: ['.'] }),
      exec: async () => {
        throw new NodeLinkFailure('POLICY_REFUSED', 'Denied by node policy');
      },
    },
  );
  assert.equal(policyRefused.snapshot.source, 'unavailable');
  assert.equal(policyRefused.snapshot.missingReason, 'slot-exec-error');
  assert.ok(policyRefused.errorCause instanceof NodeLinkFailure);
  assert.equal(
    isRecoverableReviewInfrastructureError(
      new ReviewSnapshotUnavailableError(
        policyRefused.snapshot.missingReason,
        policyRefused.snapshot.error,
        policyRefused.errorCause,
      ),
    ),
    false,
    'POLICY_REFUSED during snapshot capture must not hold the slot',
  );
  assert.equal(
    isRecoverableReviewInfrastructureError(
      new ReviewSnapshotUnavailableError(
        unconfirmed.snapshot.missingReason,
        unconfirmed.snapshot.error,
        unconfirmed.errorCause,
      ),
    ),
    true,
    'unconfirmed node-link exec during snapshot capture must hold the slot for replay',
  );

  // readPersistedReviewSnapshot tags unconfirmed read closeouts as read-only
  // ReviewSnapshotUnavailableError without retrying the unconfirmed command.
  const { readPersistedReviewSnapshot } = await import('./snapshots.js');
  let persistedReadCalls = 0;
  let persistedReadError: unknown;
  await assert.rejects(
    readPersistedReviewSnapshot(makeVars(), 'tasks/review', 1, null, async () => {
      persistedReadCalls += 1;
      throw new NodeExecUnconfirmedError('node-1', 'cmd-persisted-read', 'disconnected');
    }),
    (error: unknown) => {
      persistedReadError = error;
      return (
        error instanceof ReviewSnapshotUnavailableError &&
        error.missingReason === 'slot-exec-error' &&
        error.cause instanceof NodeExecUnconfirmedError
      );
    },
  );
  assert.equal(persistedReadCalls, 1, 'unconfirmed persisted snapshot read must not retry');
  assert.equal(
    isRecoverableReviewInfrastructureError(persistedReadError),
    true,
    'unconfirmed persisted snapshot read must classify as recoverable read-only snapshot error',
  );

  // Legacy RPC timeout during readPersistedReviewSnapshot also wraps into recoverable
  // ReviewSnapshotUnavailableError instead of escaping as an ambiguous transport failure.
  const { NodeRpcTimeoutError } = await import('../fleet/node-rpc.js');
  let persistedTimeoutError: unknown;
  await assert.rejects(
    readPersistedReviewSnapshot(makeVars(), 'tasks/review', 1, null, async () => {
      throw new NodeRpcTimeoutError('node-1', 10_000, ' during cat');
    }),
    (error: unknown) => {
      persistedTimeoutError = error;
      return (
        error instanceof ReviewSnapshotUnavailableError &&
        error.missingReason === 'slot-exec-error' &&
        error.cause instanceof NodeRpcTimeoutError
      );
    },
  );
  assert.equal(
    isRecoverableReviewInfrastructureError(persistedTimeoutError),
    true,
    'readPersistedReviewSnapshot NodeRpcTimeoutError must classify as recoverable read-only error',
  );

  // NodeLinkFailure OUTCOME_UNKNOWN on read-only persisted snapshot read also wraps into
  // ReviewSnapshotUnavailableError so read-only snapshot recovery holds instead of failing.
  let persistedOutcomeUnknownError: unknown;
  await assert.rejects(
    readPersistedReviewSnapshot(makeVars(), 'tasks/review', 1, null, async () => {
      throw new NodeLinkFailure('OUTCOME_UNKNOWN', 'Outcome unknown during cat');
    }),
    (error: unknown) => {
      persistedOutcomeUnknownError = error;
      return (
        error instanceof ReviewSnapshotUnavailableError &&
        error.missingReason === 'slot-exec-error' &&
        error.cause instanceof NodeLinkFailure &&
        error.cause.code === 'OUTCOME_UNKNOWN'
      );
    },
  );
  assert.equal(
    isRecoverableReviewInfrastructureError(persistedOutcomeUnknownError),
    true,
    'readPersistedReviewSnapshot OUTCOME_UNKNOWN must classify as recoverable read-only error',
  );
});

test('captureCurrentReviewSnapshot records mergeBaseProven true on git merge-base and false on tip fallback', async () => {
  const head = 'a'.repeat(40);
  const mergeBase = 'b'.repeat(40);
  const tipFallback = 'c'.repeat(40);

  const runCapture = async (baseStdout: string) =>
    captureCurrentReviewSnapshot(
      makeVars(),
      { baseRef: 'main' },
      {
        resolveContext: async () => ({ baseRef: 'origin/main', pathspecs: ['.'] }),
        exec: async (_vars, command) => {
          if (command === 'git rev-parse HEAD')
            return { exitCode: 0, stdout: `${head}\n`, stderr: '' };
          if (command.startsWith('git --no-replace-objects merge-base')) {
            return { exitCode: 0, stdout: baseStdout, stderr: '' };
          }
          if (command.startsWith('git rev-parse --abbrev-ref HEAD')) {
            return { exitCode: 0, stdout: 'feat/test\n', stderr: '' };
          }
          return { exitCode: 0, stdout: '', stderr: '' };
        },
      },
    );

  const proven = await runCapture(`${mergeBase}\n`);
  assert.equal(proven.snapshot.source, 'local-git');
  assert.equal(proven.snapshot.baseSha, mergeBase);
  assert.equal(proven.snapshot.mergeBaseProven, true);

  const fallback = await runCapture(`FARMSLOT_MERGE_BASE_TIP_FALLBACK\n${tipFallback}\n`);
  assert.equal(fallback.snapshot.source, 'local-git');
  assert.equal(fallback.snapshot.baseSha, tipFallback);
  assert.equal(fallback.snapshot.mergeBaseProven, false);
});

test('captureCurrentReviewSnapshot captures immutable base/head/diffHash for multi-MB commits without overflowing stdout', async (t) => {
  const { spawnSync } = await import('node:child_process');
  const { reviewDiffHash } = await import('@farmslot/protocol');
  const { coldReviewScope } = await import('./convergence-guidance.js');

  const repo = await mkdtemp(path.join(tmpdir(), 'review-large-commit-'));
  t.after(() => rm(repo, { recursive: true, force: true }));
  const git = (...args: string[]) =>
    execFileSync(
      'git',
      [
        '-c',
        'commit.gpgsign=false',
        '-c',
        'user.name=Fixture',
        '-c',
        'user.email=fixture@example.invalid',
        ...args,
      ],
      { cwd: repo, encoding: 'utf8' },
    ).trim();

  git('init', '-q');
  await writeFile(
    path.join(repo, 'bundle.standalone.html'),
    `<html>${'A'.repeat(3 * 1024 * 1024)}</html>\n`,
  );
  await writeFile(path.join(repo, 'app.ts'), 'export const version = 1;\n');
  git('add', '.');
  git('commit', '-qm', 'seed');
  const baseSha = git('rev-parse', 'HEAD');

  await writeFile(
    path.join(repo, 'bundle.standalone.html'),
    `<html>${'B'.repeat(3 * 1024 * 1024)}</html>\n`,
  );
  await writeFile(path.join(repo, 'app.ts'), 'export const version = 2;\n');
  git('add', '.');
  git('commit', '-qm', 'update multi-MB standalone asset');
  const headSha = git('rev-parse', 'HEAD');

  const fullDiff = execFileSync('bash', ['-c', `${GIT_DIFF_COMMAND} ${baseSha} ${headSha} -- .`], {
    cwd: repo,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  });
  assert.ok(Buffer.byteLength(fullDiff) > 6 * 1024 * 1024);

  const observedStdoutBytes: number[] = [];
  const deps: NonNullable<Parameters<typeof captureCurrentReviewSnapshot>[2]> = {
    resolveContext: async () => ({ baseRef: baseSha, pathspecs: projectSourceDiffPathspecs(null) }),
    exec: async (_vars, command) => {
      const result = spawnSync('bash', ['-c', command], {
        cwd: repo,
        encoding: 'utf8',
        maxBuffer: 5 * 1024 * 1024 + 64 * 1024,
      });
      observedStdoutBytes.push(Buffer.byteLength(result.stdout));
      return { exitCode: result.status ?? 1, stdout: result.stdout, stderr: result.stderr };
    },
  };

  const cold = await captureCurrentReviewSnapshot(makeVars(), { mode: 'cold' }, deps);
  assert.equal(cold.snapshot.source, 'local-git');
  assert.equal(cold.snapshot.baseSha, baseSha);
  assert.equal(cold.snapshot.headSha, headSha);
  assert.equal(cold.snapshot.diffHash, reviewDiffHash(fullDiff));
  assert.deepEqual(cold.snapshot.diffStat, { files: 2, additions: 2, deletions: 2 });
  assert.equal(cold.diffText, undefined, 'oversized diff must omit inline diffText');
  assert.ok(
    observedStdoutBytes.every((bytes) => bytes < 1024),
    `all snapshot commands must stay compact for multi-MB commits, got sizes: ${observedStdoutBytes.join(', ')}`,
  );

  // Clean package capture matches the COLD review diffHash identically.
  const pkg = await captureCurrentReviewSnapshot(makeVars(), { baseRef: baseSha }, deps);
  assert.equal(pkg.snapshot.source, 'local-git');
  assert.equal(pkg.snapshot.diffHash, cold.snapshot.diffHash);
  assert.equal(pkg.diffText, undefined);

  // An uncommitted source edit changes the package diffHash even when the committed diff is > 5 MiB.
  await writeFile(path.join(repo, 'app.ts'), 'export const version = 3;\n');
  const dirtyPkg = await captureCurrentReviewSnapshot(makeVars(), { baseRef: baseSha }, deps);
  assert.equal(dirtyPkg.snapshot.source, 'local-git');
  assert.notEqual(dirtyPkg.snapshot.diffHash, cold.snapshot.diffHash);

  // coldReviewScope renders git instructions without `undefined` when diffPath is omitted.
  const scope = coldReviewScope({ baseSha, headSha, diffPath: null });
  assert.doesNotMatch(scope, /undefined/);
  assert.match(scope, new RegExp(`Review the complete PR diff ${baseSha}\\.\\.${headSha} in git`));
});
