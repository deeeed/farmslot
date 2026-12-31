import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, mock, test } from 'node:test';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'review-deadlock-recovery-'));
Object.assign(process.env, {
  FARMSLOT_HOME: path.join(root, 'home'),
  FARMSLOT_RUNS_DIR: path.join(root, 'runs'),
  FARMSLOT_POOL_DIR: path.join(root, 'pool'),
  FARMSLOT_PROJECTS_DIR: path.join(root, 'projects'),
  FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID: 'deadlock-owner',
});
after(() => fs.rmSync(root, { recursive: true, force: true }));

const workspaceTerminal = await import('../runtime/workspace-terminal.js');
mock.module('../runtime/workspace-terminal.js', {
  namedExports: { ...workspaceTerminal, workspaceTerminalOperation: async () => [] },
});

const { createRun, getAllRunsWithArchived, getRun, updateRun } = await import('../runs/store.js');
const { runArchive } = await import('../methods/run/admin.js');
const { runBulkDelete, runDelete } = await import('../methods/run/delete.js');
const { runCancel } = await import('../methods/run/lifecycle-control.js');
const { REVIEW_WORKSPACE_SCRIPT } = await import('./workspace-node.js');

function createGitFixture() {
  const dir = fs.mkdtempSync(path.join(root, 'repo-'));
  const source = path.join(dir, 'upstream');
  const managedRoot = path.join(dir, 'managed');
  fs.mkdirSync(source, { recursive: true });
  const git = (...args: string[]) =>
    execFileSync('git', args, {
      cwd: source,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
  git('init');
  fs.writeFileSync(path.join(source, 'file.txt'), 'base\n');
  git('add', '.');
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-m', 'base');
  const baseSha = git('rev-parse', 'HEAD');
  fs.writeFileSync(path.join(source, 'file.txt'), 'head\n');
  git('add', '.');
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-m', 'head');
  const headSha = git('rev-parse', 'HEAD');

  const cacheIdentity = {
    owner: 'deadlock-owner',
    project: 'fixture',
    repositoryUrl: source,
  };
  const cacheKey = createHash('sha256').update(JSON.stringify(cacheIdentity)).digest('hex');

  const execNode = (
    action: string,
    workspaceId: string,
    runId: string,
    overrides: Record<string, unknown> = {},
  ) =>
    JSON.parse(
      execFileSync(
        process.execPath,
        [
          '-e',
          REVIEW_WORKSPACE_SCRIPT,
          JSON.stringify({
            root: managedRoot,
            action,
            identity: {
              runId,
              workspaceId,
              owner: 'deadlock-owner',
              project: 'fixture',
              machine: 'local',
              executionNodeId: 'local',
              repositoryUrl: source,
              headSha,
              baseSha,
            },
            ...overrides,
          }),
        ],
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
      ),
    );

  // Seed a real prior allocation + cleanup so repositories/<cacheKey>.json and locks/<cacheKey> exist.
  const seedId = randomUUID();
  assert.deepEqual(execNode('allocate', seedId, 'seed-run'), { state: 'ready' });
  assert.deepEqual(execNode('cleanup', seedId, 'seed-run'), { state: 'cleaned' });

  return { dir, source, managedRoot, baseSha, headSha, cacheKey, execNode };
}

let prSeq = 100;

function registerWorkspaceRun(
  f: ReturnType<typeof createGitFixture>,
  options: {
    status: 'failed' | 'done' | 'cancelled';
    allocated: boolean;
    workspaceId?: string;
  },
) {
  const workspaceId = options.workspaceId ?? randomUUID();
  const workspaceDir = path.join(f.managedRoot, 'runs', workspaceId);
  const run = createRun(
    {
      flowType: 'review-pr',
      project: 'fixture',
      ticketOrPr: `example/repo#${++prSeq}`,
      mode: 'autonomous',
      runner: 'codex',
      model: 'gpt-6.1-sol',
      transport: 'native',
      reviewWorkspaceTarget: { machine: 'local' },
    },
    { nativeOwnerPrincipalId: 'deadlock-owner' },
  );
  if (options.allocated) {
    assert.deepEqual(f.execNode('allocate', workspaceId, run.id), { state: 'ready' });
  }
  const now = new Date().toISOString();
  updateRun(run.id, {
    status: options.status,
    completedAt: now,
    ...(options.status === 'failed'
      ? { error: 'Allocation failed before workspace creation' }
      : {}),
    reviewWorkspaceSubject: {
      repository: 'example/repo',
      repositoryUrl: f.source,
      headSha: f.headSha,
      baseSha: f.baseSha,
      branch: 'feature/deadlock-test',
      title: 'Test PR',
      body: '',
      url: `https://example.invalid/example/repo/pull/${prSeq}`,
      capturedAt: now,
    },
    reviewWorkspace: {
      workspaceId,
      machine: 'local',
      executionNodeId: 'local',
      checkoutPath: path.join(workspaceDir, 'source'),
      taskPath: path.join(workspaceDir, 'task'),
      artifactPath: path.join(workspaceDir, 'task', 'artifacts'),
      ...(options.allocated
        ? {
            retainedAt: now,
            retainedUntil: new Date(Date.now() + 7 * 86400000).toISOString(),
            executionStoppedAt: now,
          }
        : {}),
    },
    ...(options.allocated
      ? {
          engineState: { workspaceReviewDispatchGeneration: 0 },
          agentContexts: [
            {
              id: 'review',
              role: 'review',
              label: 'Review',
              status: options.status === 'done' ? 'complete' : 'failed',
              runId: run.id,
              slotId: null,
              runner: 'codex',
              nativeSession: {
                sessionId: `session-${run.id}`,
                leaseId: `lease-${run.id}`,
                generation: 'gen-1',
                commandId: `cmd-${run.id}`,
                ownerPrincipalId: 'deadlock-owner',
                executionNodeId: 'local',
                closedAt: now,
              },
            },
          ],
        }
      : { agentContexts: [] }),
  });
  return { run: getRun(run.id)!, workspaceId, workspaceDir };
}

const sharedFixture = createGitFixture();

test('dangling lock + failed-before-create allocation recovers across runCancel, runArchive, and runDelete', async () => {
  const f = sharedFixture;

  // Simulate Root Cause A: delete the operation directory referenced by locks/<cacheKey>.
  const lockFile = path.join(f.managedRoot, 'locks', f.cacheKey);
  const prunedTarget = fs.readlinkSync(lockFile);
  fs.rmSync(prunedTarget, { recursive: true, force: true });
  assert.equal(fs.existsSync(prunedTarget), false);

  // Simulate Root Cause B: three failed-before-create runs (runs/<id> never created on disk).
  const forCancel = registerWorkspaceRun(f, { status: 'failed', allocated: false });
  const forArchive = registerWorkspaceRun(f, { status: 'failed', allocated: false });
  const forDelete = registerWorkspaceRun(f, { status: 'failed', allocated: false });
  assert.equal(fs.existsSync(forCancel.workspaceDir), false);
  assert.equal(fs.existsSync(forArchive.workspaceDir), false);
  assert.equal(fs.existsSync(forDelete.workspaceDir), false);

  // 1) runCancel succeeds, recovers the dangling lock, and marks cleanedAt without creating runs/<id>.
  const cancelResult = await runCancel({ runId: forCancel.run.id });
  assert.ok(cancelResult.run.reviewWorkspace?.cleanedAt);
  assert.equal(fs.existsSync(forCancel.workspaceDir), false);

  // 2) runArchive succeeds on failed-before-create allocation and archives the run cleanly.
  assert.deepEqual(await runArchive({ runId: forArchive.run.id }, () => {}), { ok: true });
  assert.equal(getRun(forArchive.run.id), undefined);
  const archived = (await getAllRunsWithArchived()).find((r) => r.id === forArchive.run.id);
  assert.ok(archived?.reviewWorkspace?.cleanedAt);
  assert.equal(fs.existsSync(forArchive.workspaceDir), false);

  // 3) runDelete succeeds on failed-before-create allocation and removes the run cleanly.
  const deletedEvents: unknown[] = [];
  assert.deepEqual(
    await runDelete({ runId: forDelete.run.id }, (event, payload) => {
      deletedEvents.push({ event, payload });
    }),
    { ok: true },
  );
  assert.equal(getRun(forDelete.run.id), undefined);
  assert.deepEqual(deletedEvents, [{ event: 'run.deleted', payload: { runId: forDelete.run.id } }]);
  assert.equal(fs.existsSync(forDelete.workspaceDir), false);
});

test('runDelete, runBulkDelete, and runArchive clean normal allocated checkouts and roll back on dirty checkout', async () => {
  const f = sharedFixture;
  const normalDelete = registerWorkspaceRun(f, { status: 'done', allocated: true });
  const normalArchive = registerWorkspaceRun(f, { status: 'done', allocated: true });
  const bulkClean = registerWorkspaceRun(f, { status: 'failed', allocated: true });
  const dirtyCheckout = registerWorkspaceRun(f, { status: 'failed', allocated: true });

  // Dirty one checkout so cleanup must fail closed and keep the run intact.
  const dirtyFile = path.join(dirtyCheckout.workspaceDir, 'source', 'uncommitted.txt');
  fs.writeFileSync(dirtyFile, 'do not lose me\n');

  // Normal runDelete removes the worktree and deletes the run.
  assert.equal(fs.existsSync(path.join(normalDelete.workspaceDir, 'source')), true);
  assert.deepEqual(await runDelete({ runId: normalDelete.run.id }, () => {}), { ok: true });
  assert.equal(getRun(normalDelete.run.id), undefined);
  assert.equal(fs.existsSync(path.join(normalDelete.workspaceDir, 'source')), false);

  // Normal runArchive removes the worktree and archives the run.
  assert.deepEqual(await runArchive({ runId: normalArchive.run.id }, () => {}), { ok: true });
  assert.equal(getRun(normalArchive.run.id), undefined);
  assert.equal(fs.existsSync(path.join(normalArchive.workspaceDir, 'source')), false);

  // runDelete on dirty checkout fails closed, preserves both the run and the dirty file.
  await assert.rejects(
    runDelete({ runId: dirtyCheckout.run.id }, () => {}),
    /refusing to discard/,
  );
  assert.ok(getRun(dirtyCheckout.run.id));
  assert.equal(getRun(dirtyCheckout.run.id)?.reviewWorkspace?.cleanedAt, undefined);
  assert.equal(fs.readFileSync(dirtyFile, 'utf8'), 'do not lose me\n');

  // runBulkDelete deletes the clean run while skipping the dirty one without stranding it.
  const bulkEvents: string[] = [];
  const bulk = await runBulkDelete(
    { runIds: [dirtyCheckout.run.id, bulkClean.run.id] },
    (_e, p) => {
      bulkEvents.push((p as { runId: string }).runId);
    },
  );
  assert.equal(bulk.deleted, 1);
  assert.deepEqual(bulk.deletedRunIds, [bulkClean.run.id]);
  assert.match(bulk.skipped?.[0]?.reason ?? '', /refusing to discard/);
  assert.deepEqual(bulkEvents, [bulkClean.run.id]);
  assert.equal(getRun(bulkClean.run.id), undefined);
  assert.equal(fs.existsSync(path.join(bulkClean.workspaceDir, 'source')), false);
  assert.ok(getRun(dirtyCheckout.run.id));
  assert.equal(fs.readFileSync(dirtyFile, 'utf8'), 'do not lose me\n');
});

test('runDelete on existing directory without identity.json fails closed and retains run', async () => {
  const f = sharedFixture;
  const unverified = registerWorkspaceRun(f, { status: 'failed', allocated: false });
  // Create an empty unverified workspace directory without identity.json.
  fs.mkdirSync(unverified.workspaceDir, { recursive: true });
  await assert.rejects(
    runDelete({ runId: unverified.run.id }, () => {}),
    /Missing workspace ownership marker/,
  );
  assert.ok(getRun(unverified.run.id));
  assert.equal(getRun(unverified.run.id)?.reviewWorkspace?.cleanedAt, undefined);
});
