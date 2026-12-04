import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';

import {
  captureParkedWipSnapshot,
  inspectDirtyWorkspaceBudget,
  parkedWipRefName,
  restoreParkedWipSnapshot,
  type WipShellExec,
} from './wip-snapshot.js';

const execFileAsync = promisify(execFile);

const localShellExec: WipShellExec = async (command, options) => {
  try {
    const { stdout, stderr } = await execFileAsync('sh', ['-c', command], {
      timeout: options?.timeout ?? 30_000,
      maxBuffer: 16 * 1024 * 1024,
    });
    return { exitCode: 0, stdout, stderr };
  } catch (error) {
    const err = error as { code?: number | string; stdout?: string; stderr?: string };
    return {
      exitCode: typeof err.code === 'number' ? err.code : 1,
      stdout: err.stdout ?? '',
      stderr: err.stderr ?? String(error),
    };
  }
};

async function git(repo: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', args, {
    cwd: repo,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test Author',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test Author',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
  });
  return stdout.trim();
}

async function createTempRepo(t: test.TestContext): Promise<{
  repo: string;
  baseSha: string;
  branch: string;
}> {
  const repo = mkdtempSync(path.join(os.tmpdir(), 'farmslot-wip-snapshot-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));

  await git(repo, ['init', '-b', 'main']);
  writeFileSync(path.join(repo, '.gitignore'), 'node_modules/\n*.log\n', 'utf8');
  mkdirSync(path.join(repo, 'src'), { recursive: true });
  writeFileSync(path.join(repo, 'src/tracked.ts'), 'export const value = 1;\n', 'utf8');
  writeFileSync(path.join(repo, 'src/to-delete.ts'), 'export const obsolete = true;\n', 'utf8');
  await git(repo, ['add', '-A']);
  await git(repo, ['commit', '-m', 'initial commit']);

  const branch = 'feat/wip-roundtrip';
  await git(repo, ['checkout', '-b', branch]);
  const baseSha = await git(repo, ['rev-parse', 'HEAD']);
  return { repo, baseSha, branch };
}

test('WIP snapshot round-trips modified, added, and deleted files while respecting .gitignore and leaving zero stray commits', async (t) => {
  const { repo, baseSha, branch } = await createTempRepo(t);

  // Create all three kinds of dirty changes + ignored files.
  writeFileSync(path.join(repo, 'src/tracked.ts'), 'export const value = 42;\n', 'utf8');
  mkdirSync(path.join(repo, 'src/nested'), { recursive: true });
  writeFileSync(path.join(repo, 'src/nested/added.ts'), 'export const added = "hello";\n', 'utf8');
  unlinkSync(path.join(repo, 'src/to-delete.ts'));

  // Ignored build cache & log files must NEVER enter the snapshot or be deleted by clean.
  mkdirSync(path.join(repo, 'node_modules/fake-pkg'), { recursive: true });
  writeFileSync(path.join(repo, 'node_modules/fake-pkg/index.js'), 'module.exports = 1;\n', 'utf8');
  writeFileSync(path.join(repo, 'debug.log'), 'noisy local log\n', 'utf8');

  const runId = 'run-wip-roundtrip-001';
  const captured = await captureParkedWipSnapshot(localShellExec, repo, {
    runId,
    branch,
    baseSha,
  });

  assert.equal(captured.wipRef, parkedWipRefName(runId));
  assert.equal(captured.baseSha, baseSha);
  assert.match(captured.wipSha, /^[a-f0-9]{40}$/);

  // Slot is now clean and detached at baseSha, ready for another run!
  assert.equal(await git(repo, ['rev-parse', '--abbrev-ref', 'HEAD']), 'HEAD');
  assert.equal(await git(repo, ['rev-parse', 'HEAD']), baseSha);
  assert.equal(await git(repo, ['rev-parse', branch]), baseSha, 'branch tip stays untouched');
  assert.equal(await git(repo, ['status', '--porcelain']), '', 'working tree is completely clean');
  assert.equal(await git(repo, ['rev-parse', captured.wipRef]), captured.wipSha);

  // Verify ignored files survived untouched AND were NOT captured in the WIP commit tree.
  assert.equal(existsSync(path.join(repo, 'node_modules/fake-pkg/index.js')), true);
  assert.equal(existsSync(path.join(repo, 'debug.log')), true);
  const wipTreeFiles = (await git(repo, ['ls-tree', '-r', '--name-only', captured.wipSha])).split(
    '\n',
  );
  assert.equal(wipTreeFiles.includes('src/tracked.ts'), true);
  assert.equal(wipTreeFiles.includes('src/nested/added.ts'), true);
  assert.equal(
    wipTreeFiles.includes('src/to-delete.ts'),
    false,
    'deleted file absent from WIP tree',
  );
  assert.equal(
    wipTreeFiles.some((file) => file.startsWith('node_modules/')),
    false,
  );
  assert.equal(wipTreeFiles.includes('debug.log'), false);

  // Restore onto the slot.
  await restoreParkedWipSnapshot(localShellExec, repo, {
    branch,
    headSha: baseSha,
    baseSha: captured.baseSha,
    wipRef: captured.wipRef,
    wipSha: captured.wipSha,
  });

  // Verify branch & HEAD have ZERO stray commits.
  assert.equal(await git(repo, ['rev-parse', '--abbrev-ref', 'HEAD']), branch);
  assert.equal(await git(repo, ['rev-parse', 'HEAD']), baseSha);
  assert.equal(await git(repo, ['rev-list', '--count', 'HEAD']), '1');

  // Verify exact working tree restoration: edited, added, deleted, and ignored files.
  assert.equal(
    readFileSync(path.join(repo, 'src/tracked.ts'), 'utf8'),
    'export const value = 42;\n',
  );
  assert.equal(
    readFileSync(path.join(repo, 'src/nested/added.ts'), 'utf8'),
    'export const added = "hello";\n',
  );
  assert.equal(existsSync(path.join(repo, 'src/to-delete.ts')), false);
  assert.equal(existsSync(path.join(repo, 'node_modules/fake-pkg/index.js')), true);
  assert.equal(existsSync(path.join(repo, 'debug.log')), true);

  // Verify porcelain status shows unstaged mod, unstaged delete, untracked add (nothing staged).
  const { stdout: restoredStatus } = await execFileAsync(
    'git',
    ['status', '--porcelain', '-uall'],
    {
      cwd: repo,
    },
  );
  assert.match(restoredStatus, /^ M src\/tracked\.ts$/m);
  assert.match(restoredStatus, /^ D src\/to-delete\.ts$/m);
  assert.match(restoredStatus, /^\?\? src\/nested\/added\.ts$/m);

  // Temporary WIP ref is deleted only after restore succeeded.
  const refAfter = await localShellExec(
    `cd ${JSON.stringify(repo)} && git rev-parse --verify ${JSON.stringify(captured.wipRef)}`,
  );
  assert.notEqual(refAfter.exitCode, 0, 'temporary WIP ref cleaned up after successful restore');
});

test('WIP snapshot refuses cleanly when uncommitted files exceed safe byte or file limits', async (t) => {
  const { repo, baseSha, branch } = await createTempRepo(t);
  writeFileSync(path.join(repo, 'big-blob.bin'), Buffer.alloc(4096, 0x61));

  const budget = await inspectDirtyWorkspaceBudget(localShellExec, repo, { maxBytes: 1024 });
  assert.ok(budget.refusalReason, 'oversized dirty tree returns refusal reason');
  assert.match(budget.refusalReason!, /exceed WIP snapshot limit/);

  await assert.rejects(
    captureParkedWipSnapshot(localShellExec, repo, {
      runId: 'run-oversized',
      branch,
      baseSha,
      limits: { maxBytes: 1024 },
    }),
    /exceed WIP snapshot limit/,
  );

  // Working tree and branch remain completely untouched; no WIP ref created.
  assert.equal(await git(repo, ['rev-parse', '--abbrev-ref', 'HEAD']), branch);
  assert.equal(existsSync(path.join(repo, 'big-blob.bin')), true);
  const refCheck = await localShellExec(
    `cd ${JSON.stringify(repo)} && git rev-parse --verify ${JSON.stringify(parkedWipRefName('run-oversized'))}`,
  );
  assert.notEqual(refCheck.exitCode, 0, 'no WIP ref created on size-limit refusal');
});

test('WIP restore fails closed with explicit conflict error when branch tip diverged externally', async (t) => {
  const { repo, baseSha, branch } = await createTempRepo(t);
  writeFileSync(path.join(repo, 'src/tracked.ts'), 'export const value = 99;\n', 'utf8');

  const runId = 'run-diverged';
  const captured = await captureParkedWipSnapshot(localShellExec, repo, {
    runId,
    branch,
    baseSha,
  });

  // Simulate an external commit advancing the branch while the run was parked.
  await git(repo, ['checkout', branch]);
  writeFileSync(path.join(repo, 'src/external.ts'), 'export const ext = 1;\n', 'utf8');
  await git(repo, ['add', 'src/external.ts']);
  await git(repo, ['commit', '-m', 'external branch commit']);
  const divergedSha = await git(repo, ['rev-parse', branch]);
  await git(repo, ['checkout', '--detach', baseSha]);

  await assert.rejects(
    restoreParkedWipSnapshot(localShellExec, repo, {
      branch,
      headSha: baseSha,
      baseSha: captured.baseSha,
      wipRef: captured.wipRef,
      wipSha: captured.wipSha,
    }),
    (error: unknown) => {
      assert.match((error as Error).message, /conflict restoring parked WIP/i);
      assert.match((error as Error).message, new RegExp(divergedSha));
      assert.match((error as Error).message, new RegExp(baseSha));
      return true;
    },
  );

  // Fail-closed: WIP ref MUST be preserved so the operator never loses work.
  assert.equal(await git(repo, ['rev-parse', captured.wipRef]), captured.wipSha);
  assert.equal(await git(repo, ['rev-parse', '--abbrev-ref', 'HEAD']), 'HEAD');
});
