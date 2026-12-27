import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { mock, test } from 'node:test';

import { type ExecResult, NodeLinkFailure, type ReviewDiffSnapshot } from '@farmslot/protocol';

const core = await import('../core/exec.js');
const config = await import('../core/config.js');
const slotWrites = await import('../methods/dispatch/slot-file-write.js');
const gitMethods = await import('../methods/git.js');

let repo = '';
const writtenDiffs = new Map<string, string>();
let failFirstInterdiff = false;
let interdiffCalls = 0;
let injectInterdiffError: Error | null = null;
let projectJson: Record<string, unknown> = {};
mock.module('../core/config.js', {
  namedExports: { ...config, loadProjectVars: async () => ({ projectJson }) },
});
mock.module('../core/exec.js', {
  namedExports: {
    ...core,
    execOnSlot: async (_vars: unknown, command: string): Promise<ExecResult> => {
      if (command.includes(' "$_fs_node" -e ')) {
        interdiffCalls++;
        if (injectInterdiffError) throw injectInterdiffError;
        if (failFirstInterdiff && interdiffCalls === 1) {
          throw new NodeLinkFailure(
            'RESULT_EXPIRED',
            'Output window is incomplete; reconcile the known outcome without replay.',
          );
        }
      }
      const result = spawnSync('bash', ['-c', command], {
        cwd: repo,
        encoding: 'utf8',
        maxBuffer: 64 * 1024 * 1024,
      });
      return { exitCode: result.status ?? 1, stdout: result.stdout, stderr: result.stderr };
    },
  },
});
mock.module('../methods/dispatch/slot-file-write.js', {
  namedExports: {
    ...slotWrites,
    writeTextFileOnSlot: async () => undefined,
    writeLargeTextFileOnSlot: async (_vars: unknown, file: string, text: string) => {
      writtenDiffs.set(file, text);
    },
  },
});
mock.module('../methods/git.js', {
  namedExports: { ...gitMethods, refreshRemoteBaseRef: async () => undefined },
});

const { captureReviewDeltaSnapshot, captureReviewSnapshot } = await import('./snapshots.js');
const { captureRereviewSnapshot } = await import('./rereview-snapshot.js');
const { reviewFinalSnapshotMatchesPreparedPackage } = await import('../run-engine/gate-policy.js');
const { makeVars } = await import('../runners/test-fixtures.js');

function git(...args: string[]): string {
  return execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
}

async function commit(file: string, text: string): Promise<string> {
  await writeFile(path.join(repo, file), text);
  git('add', file);
  git('commit', '-q', '-m', file);
  return git('rev-parse', 'HEAD');
}

test('a WARM re-review with no requested base records the base branch, so a pass on the package head counts', async (t) => {
  repo = await mkdtemp(path.join(tmpdir(), 'warm-delta-base-'));
  t.after(() => rm(repo, { recursive: true, force: true }));
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'Test');
  git('config', 'commit.gpgsign', 'false');
  await commit('base.ts', 'export const base = 1;\n');
  git('update-ref', 'refs/remotes/origin/main', 'HEAD');
  git('checkout', '-q', '-b', 'feature');
  await commit('feature.ts', 'export const feature = 1;\n');
  // Run 26c4343a's shape: the reviewer already passed this head, and a requested
  // WARM review re-checks it with no stacked or repeat-review base.
  const head = await commit('fix.ts', 'export const fix = 1;\n');
  const vars = makeVars({ dispatchCmd: '' });

  const delta = await captureReviewDeltaSnapshot(vars, 'temp/task', 4, null, {
    lastReviewedHeadSha: head,
  });
  const prepared = await captureReviewSnapshot(vars, 'temp/task', 0, null, { mode: 'cold' });

  assert.equal(prepared.snapshot.baseRef, 'origin/main');
  assert.equal(delta.snapshot.baseRef, 'origin/main');
  assert.equal(delta.snapshot.baseSha, head);
  assert.equal(delta.snapshot.headSha, head);
  const session = {
    mode: 'warm' as const,
    continuity: 'resumed' as const,
    reviewId: 'pipeline-review-run',
    sessionId: 'reviewer-session',
    lastReviewedHeadSha: head,
  };
  const review = {
    id: 'pipeline-review-run',
    source: 'human-gate' as const,
    loopNumber: 1,
    verdict: 'pass' as const,
    unresolvedCount: 0,
    mode: 'warm' as const,
    reviewerSessionId: 'reviewer-session',
    reviewedHeadSha: head,
    session,
    reviewSnapshot: delta.snapshot,
  };
  const preparedPackage = {
    headSha: head,
    reviewSnapshot: prepared.snapshot satisfies ReviewDiffSnapshot,
  };
  assert.equal(reviewFinalSnapshotMatchesPreparedPackage(review, preparedPackage), true);

  // A transient RESULT_EXPIRED during native re-review interdiff inspection retries once.
  failFirstInterdiff = true;
  interdiffCalls = 0;
  try {
    const retried = await captureReviewDeltaSnapshot(vars, 'temp/task', 5, null, {
      lastReviewedHeadSha: head,
    });
    assert.equal(interdiffCalls, 2);
    assert.equal(retried.snapshot.source, 'local-git');
    assert.equal(retried.snapshot.headSha, head);
  } finally {
    failFirstInterdiff = false;
  }

  // An unconfirmed closeout during warm delta read is tagged as ReviewSnapshotUnavailableError
  // without retrying the unconfirmed execution, so review holds for replay safely.
  const { NodeExecUnconfirmedError } = await import('../fleet/node-rpc.js');
  const { isRecoverableReviewInfrastructureError, ReviewSnapshotUnavailableError } =
    await import('./terminal-result.js');
  interdiffCalls = 0;
  injectInterdiffError = new NodeExecUnconfirmedError('mini', 'cmd-delta-1', 'timeout');
  try {
    let thrown: unknown;
    await assert.rejects(
      captureReviewDeltaSnapshot(vars, 'temp/task', 6, null, { lastReviewedHeadSha: head }),
      (err: unknown) => {
        thrown = err;
        return (
          err instanceof ReviewSnapshotUnavailableError && err.missingReason === 'slot-exec-error'
        );
      },
    );
    assert.equal(interdiffCalls, 1, 'unconfirmed delta read must never be retried');
    assert.equal(isRecoverableReviewInfrastructureError(thrown), true);
  } finally {
    injectInterdiffError = null;
  }
});

test('a blind trial re-review records its uncommitted fix; a committed re-review still ignores one', async (t) => {
  repo = await mkdtemp(path.join(tmpdir(), 'warm-blind-tree-'));
  t.after(() => rm(repo, { recursive: true, force: true }));
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'Test');
  git('config', 'commit.gpgsign', 'false');
  const baseSha = await commit('app.ts', 'export const app = 1;\n');
  git('update-ref', 'refs/remotes/origin/main', 'HEAD');
  const vars = makeVars({ dispatchCmd: '' });
  const evalExperiment = {
    experimentId: 'experiment',
    experimentKey: 'key',
    experimentManifestPath: '/tmp/experiment.json',
    packagePath: '/tmp/package.json',
    candidateStrategyFingerprint: 'candidate',
    trialId: 'trial-1',
    blind: {
      version: 1 as const,
      baseSha,
      problemDigest: 'problem',
      referenceCommits: [],
      referencePatchId: 'reference',
      forbiddenInputs: [],
    },
  };
  const reReview = (loop: number, run: Parameters<typeof captureRereviewSnapshot>[0]) =>
    captureRereviewSnapshot(run, vars, 'temp/task', loop, null, { lastReviewedHeadSha: baseSha });
  const blindRun = { engineState: { evalExperiment } };

  // Round 1's output, then the fix round's: one edited and one new file, nothing committed.
  await writeFile(path.join(repo, 'app.ts'), 'export const app = 2;\n');
  const first = await reReview(2, blindRun);
  await writeFile(path.join(repo, 'app.ts'), 'export const app = 3;\n');
  await writeFile(path.join(repo, 'fix.ts'), 'export const fix = 1;\nexport const more = 2;\n');
  const fixed = await reReview(3, blindRun);

  assert.equal(fixed.snapshot.source, 'local-git');
  assert.equal(fixed.snapshot.baseSha, baseSha);
  assert.equal(fixed.snapshot.headSha, baseSha);
  assert.deepEqual(fixed.snapshot.diffStat, { files: 2, additions: 3, deletions: 1 });
  assert.deepEqual(
    fixed.snapshot.untrackedFiles?.map((file) => file.path),
    ['fix.ts'],
  );
  assert.notEqual(fixed.snapshot.diffHash, first.snapshot.diffHash);
  const diff = [...writtenDiffs].find(([file]) => file.endsWith(fixed.snapshot.diffPath!))?.[1];
  assert.match(diff ?? '', /\+export const app = 3;/);
  assert.match(diff ?? '', /\+export const more = 2;/);

  // A source filter that allows nothing records nothing, as the trial's output capture does.
  projectJson = {
    diff_analysis: {
      source_filter: { use_defaults: false, allowlist: { patterns: ['src/[ab].ts'] } },
    },
  };
  const filtered = await reReview(6, blindRun);
  projectJson = {};
  assert.deepEqual(filtered.snapshot.diffStat, { files: 0, additions: 0, deletions: 0 });
  assert.equal(filtered.snapshot.untrackedFiles, undefined);

  // The committed re-review of the same dirty tree covers commits only.
  const committed = await reReview(4, {});
  assert.equal(committed.snapshot.diffHash, createHash('sha256').digest('hex'));
  assert.deepEqual(committed.snapshot.diffStat, { files: 0, additions: 0, deletions: 0 });
  assert.equal(committed.snapshot.untrackedFiles, undefined);

  // Once a trial's head moved, its re-review covers the committed delta too.
  const headSha = await commit('fix.ts', 'export const fix = 1;\n');
  const moved = await reReview(5, blindRun);
  assert.equal(moved.snapshot.headSha, headSha);
  assert.deepEqual(moved.snapshot.diffStat, { files: 1, additions: 1, deletions: 0 });
});
