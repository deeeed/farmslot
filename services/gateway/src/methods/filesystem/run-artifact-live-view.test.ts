import assert from 'node:assert/strict';
import { mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import path from 'node:path';
import test from 'node:test';

import type { Run } from '@farmslot/protocol';

import { GatewayMethodError } from '../../core/method-error.js';
import { createRun, deleteRun, runsDirectory, updateRun } from '../../runs/store.js';
import { serveRunArtifact } from '../filesystem.js';

import { formatRunArtifactError } from './run-artifact-live-view.js';

async function startArtifactServer(t: test.TestContext): Promise<string> {
  const server = createServer((req, res) => void serveRunArtifact(req, res));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.closeAllConnections();
    return new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  });
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  return `http://127.0.0.1:${address.port}`;
}

async function createReviewWorkspaceFixture(
  t: test.TestContext,
  status: Run['status'] = 'human-gating',
) {
  const run = createRun({
    project: 'demo-project',
    ticketOrPr: '#42',
    flowType: 'review-pr',
    mode: 'autonomous',
  });
  const runSnapshotDir = path.join(runsDirectory(), 'review-workspace-tasks', run.id);
  const viewDir = path.join(runSnapshotDir, 'view');
  await mkdir(path.join(viewDir, 'artifacts'), { recursive: true });
  await writeFile(path.join(viewDir, 'TASK.md'), '# Review task\n');
  await writeFile(path.join(runSnapshotDir, 'snapshot.json'), '{"secret":"sibling"}\n');
  t.after(async () => {
    updateRun(run.id, {
      status: 'done',
      reviewWorkspace: {
        workspaceId: `ws-${run.id}`,
        machine: 'local',
        executionNodeId: 'local',
        checkoutPath: '/tmp/review-checkout',
        taskPath: '/tmp/review-task',
        artifactPath: '/tmp/review-task/artifacts',
        retainedAt: new Date().toISOString(),
        cleanedAt: new Date().toISOString(),
      },
    });
    deleteRun(run.id);
    await rm(runSnapshotDir, { recursive: true, force: true });
  });
  updateRun(run.id, {
    status,
    taskFile: path.join(viewDir, 'TASK.md'),
    reviewWorkspace: {
      workspaceId: `ws-${run.id}`,
      machine: 'local',
      executionNodeId: 'local',
      checkoutPath: '/tmp/review-checkout',
      taskPath: '/tmp/review-task',
      artifactPath: '/tmp/review-task/artifacts',
      retainedAt: new Date().toISOString(),
    },
  });
  return { runId: run.id, runSnapshotDir, viewDir };
}

test('serveRunArtifact serves review artifacts from a human-gating review-workspace view snapshot', async (t) => {
  const { runId, viewDir } = await createReviewWorkspaceFixture(t, 'human-gating');
  await writeFile(path.join(viewDir, 'artifacts/review.md'), '# PR Review\n\nVERDICT: COMMENT\n');
  await writeFile(path.join(viewDir, 'artifacts/review-ledger.md'), '| Scope | Status |\n');
  await writeFile(path.join(viewDir, 'artifacts/line-comments.json'), '{"comments":[]}\n');

  const baseUrl = await startArtifactServer(t);

  for (const [artifactPath, expected] of [
    ['artifacts/review.md', '# PR Review\n\nVERDICT: COMMENT\n'],
    ['artifacts/review-ledger.md', '| Scope | Status |\n'],
    ['artifacts/line-comments.json', '{"comments":[]}\n'],
  ] as const) {
    const res = await fetch(
      `${baseUrl}/api/run-artifact?runId=${encodeURIComponent(runId)}&path=${encodeURIComponent(artifactPath)}`,
    );
    assert.equal(res.status, 200, await res.clone().text());
    assert.equal(await res.text(), expected);
  }

  // Unpinned current-artifacts links (e.g. from gate cards before bundle retention) also resolve.
  const currentRes = await fetch(
    `${baseUrl}/api/run-artifact?runId=${encodeURIComponent(runId)}&path=${encodeURIComponent('artifacts/review.md')}&recipeRunId=current-artifacts`,
  );
  assert.equal(currentRes.status, 200, await currentRes.clone().text());
  assert.match(await currentRes.text(), /VERDICT: COMMENT/);

  // Pinned snapshot queries never fall back to the mutable live view.
  const pinnedRes = await fetch(
    `${baseUrl}/api/run-artifact?runId=${encodeURIComponent(runId)}&path=${encodeURIComponent('artifacts/review.md')}&bundleDigest=${'a'.repeat(64)}`,
  );
  assert.equal(pinnedRes.status, 404);
  assert.doesNotMatch(await pinnedRes.text(), /VERDICT: COMMENT/);
});

test('serveRunArtifact blocks traversal and symlink escapes in review-workspace view snapshots', async (t) => {
  const { runId, runSnapshotDir, viewDir } = await createReviewWorkspaceFixture(t, 'human-gating');
  const outsideFile = path.join(runSnapshotDir, 'outside-secret.txt');
  await writeFile(outsideFile, 'do-not-leak');
  await symlink(outsideFile, path.join(viewDir, 'artifacts/escape-link.md'));
  await writeFile(path.join(viewDir, 'artifacts/real.md'), 'ok');
  await symlink(
    path.join(viewDir, 'artifacts/real.md'),
    path.join(viewDir, 'artifacts/local-link.md'),
  );

  const baseUrl = await startArtifactServer(t);

  const traversal = await fetch(
    `${baseUrl}/api/run-artifact?runId=${encodeURIComponent(runId)}&path=${encodeURIComponent('../snapshot.json')}`,
  );
  assert.equal(traversal.status, 403);
  assert.doesNotMatch(await traversal.text(), /sibling/);

  const nestedTraversal = await fetch(
    `${baseUrl}/api/run-artifact?runId=${encodeURIComponent(runId)}&path=${encodeURIComponent('artifacts/../../snapshot.json')}`,
  );
  assert.equal(nestedTraversal.status, 403);
  assert.doesNotMatch(await nestedTraversal.text(), /sibling/);

  const symlinkEscape = await fetch(
    `${baseUrl}/api/run-artifact?runId=${encodeURIComponent(runId)}&path=${encodeURIComponent('artifacts/escape-link.md')}`,
  );
  assert.equal(symlinkEscape.status, 403);
  assert.doesNotMatch(await symlinkEscape.text(), /do-not-leak/);

  const localSymlink = await fetch(
    `${baseUrl}/api/run-artifact?runId=${encodeURIComponent(runId)}&path=${encodeURIComponent('artifacts/local-link.md')}`,
  );
  assert.equal(localSymlink.status, 403);
  assert.match(await localSymlink.text(), /symlink/i);
});

test('serveRunArtifact rejects a symlinked view directory pointing outside review-workspace-tasks', async (t) => {
  const { runId, runSnapshotDir, viewDir } = await createReviewWorkspaceFixture(t, 'human-gating');
  const externalRoot = path.join(runsDirectory(), `external-view-${runId}`);
  await mkdir(path.join(externalRoot, 'artifacts'), { recursive: true });
  await writeFile(path.join(externalRoot, 'artifacts/review.md'), 'escaped root');
  await rm(viewDir, { recursive: true, force: true });
  await symlink(externalRoot, viewDir);
  t.after(async () => {
    await rm(externalRoot, { recursive: true, force: true });
    await rm(runSnapshotDir, { recursive: true, force: true });
  });

  const baseUrl = await startArtifactServer(t);
  const res = await fetch(
    `${baseUrl}/api/run-artifact?runId=${encodeURIComponent(runId)}&path=${encodeURIComponent('artifacts/review.md')}`,
  );
  assert.equal(res.status, 403);
  assert.doesNotMatch(await res.text(), /escaped root/);
});

test('serveRunArtifact returns clear operator-facing explanations when artifacts are not synced or retained yet', async (t) => {
  const { runId } = await createReviewWorkspaceFixture(t, 'human-gating');
  const baseUrl = await startArtifactServer(t);

  // Active run without retained bundle and missing file in view.
  const activeMissing = await fetch(
    `${baseUrl}/api/run-artifact?runId=${encodeURIComponent(runId)}&path=${encodeURIComponent('artifacts/not-written-yet.md')}`,
  );
  assert.equal(activeMissing.status, 404);
  assert.match(
    await activeMissing.text(),
    /not synced to the gateway yet \(run is still active\)/i,
  );

  // Terminal run without retained bundle and missing file in view.
  updateRun(runId, { status: 'done' });
  const terminalMissing = await fetch(
    `${baseUrl}/api/run-artifact?runId=${encodeURIComponent(runId)}&path=${encodeURIComponent('artifacts/missing.md')}`,
  );
  assert.equal(terminalMissing.status, 404);
  assert.match(await terminalMissing.text(), /No retained artifact bundle is available/i);
});

test('formatRunArtifactError produces actionable messages without leaking raw filesystem paths', () => {
  const activeRun: Pick<Run, 'status' | 'output'> = { status: 'monitoring' };
  const terminalRun: Pick<Run, 'status' | 'output'> = { status: 'done' };

  const notRetainedActive = formatRunArtifactError(
    new GatewayMethodError('RUN_ARTIFACTS_NOT_RETAINED', 'Run artifacts are not retained.'),
    activeRun,
  );
  assert.equal(notRetainedActive.statusCode, 404);
  assert.match(notRetainedActive.message, /not synced to the gateway yet/i);

  const retainedMissing = formatRunArtifactError(
    Object.assign(new Error('Artifact was not retained: artifacts/video.mp4.'), { code: 'ENOENT' }),
    terminalRun,
  );
  assert.equal(retainedMissing.statusCode, 404);
  assert.equal(retainedMissing.message, 'Artifact was not retained: artifacts/video.mp4.');

  const rawEnoent = formatRunArtifactError(
    Object.assign(new Error("ENOENT: no such file or directory, open '/private/secret/file'"), {
      code: 'ENOENT',
    }),
    terminalRun,
  );
  assert.equal(rawEnoent.statusCode, 404);
  assert.doesNotMatch(rawEnoent.message, /\/private\/secret/);
  assert.match(rawEnoent.message, /not found in the run's retained artifacts/i);
});
