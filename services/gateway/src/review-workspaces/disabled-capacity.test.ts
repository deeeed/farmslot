import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';

import { admittedReviewWorkspacePool, resolveReviewWorkspacePool } from './pool.js';
import { materializeReviewWorkspaceTask, readReviewWorkspaceCompletion } from './task.js';
import { withReviewWorkspaceTaskFixture } from './task-fixture.test-support.js';

test('setting capacity to 0 refuses new admission but keeps an active review readable', async () => {
  await withReviewWorkspaceTaskFixture(async (f) => {
    await materializeReviewWorkspaceTask(f.run.id, f.subject, f.deps);
    const file = path.join(f.root, 'pool/local.json');
    const raw = JSON.parse(await readFile(file, 'utf8'));
    await writeFile(file, JSON.stringify({ ...raw, review_workspaces: { max_concurrent: 0 } }));
    // The task locality the monitor reads results through (task.ts) and the terminal
    // lookup (workspace-terminal.ts) both resolve the disabled pool.
    assert.equal(await readReviewWorkspaceCompletion(f.run.id, f.deps), null);
    const pools = await f.deps.loadPoolConfigs();
    assert.equal(
      resolveReviewWorkspacePool(pools, 'local', 'fixture').reviewWorkspaces.maxConcurrent,
      0,
    );
    assert.throws(() => admittedReviewWorkspacePool(pools, 'local', 'fixture'), {
      code: 'REVIEW_WORKSPACE_NEEDS_CONFIGURATION',
      message: 'Review workspace capacity is disabled on local for project fixture',
    });
  });
});
