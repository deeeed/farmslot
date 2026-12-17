import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { unlinkSync, writeFileSync } from 'node:fs';
import { appendFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { mock, test, type TestContext } from 'node:test';

import type { Run } from '@farmslot/protocol';

await import('../runtime/mock-pty.test-support.js');
const config = await import('../core/config.js');
const exec = await import('../core/exec.js');
let repo = '';
/** The slot result the parent probe gets instead of running, as the exec layer reports a spawn failure. */
let probeFailure: { exitCode: number; stderr: string; stdout: string } | null = null;
// Slot resolution is stubbed and the probe exec can be failed: the checker, Git and receipts run for real.
mock.module('../core/exec.js', {
  namedExports: {
    ...exec,
    execOnSlot: async (...args: Parameters<typeof exec.execOnSlot>) =>
      probeFailure && args[1].includes('baseRefIsAncestor')
        ? probeFailure
        : exec.execOnSlot(...args),
  },
});
mock.module('../core/config.js', {
  namedExports: {
    ...config,
    loadSlotVars: async () => ({
      remoteRepo: repo,
      host: 'localhost',
      machine: 'local',
      projectName: 'example',
    }),
    loadProjectVars: async () => ({ projectJson: {} }),
    getOrchestratorTaskRoot: () => '/tasks',
    resolveProjectTaskDirName: () => '.task',
    resolveTaskRelDir: () => 'proof',
  },
});
const { DeterministicGateBlockedError, validateDeterministicChecksForRun } =
  await import('./worker-terminal-contract.js');
const { makeRun } = await import('../run-engine/test-fixtures.js');
const { deterministicChecks } = createRequire(import.meta.url)(
  '@farmslot/agent-runtime/scripts/worker-terminal-contract.cjs',
) as {
  deterministicChecks: { execute: (dir: string, checklist: string, step: number) => boolean };
};

// Fails while the task-local marker exists (task files are outside the input hash).
const BASE = 'test ! -e .task/proof/fail && printf "base=%s\\n" "${FARMSLOT_CI_BASE_REF-unset}"';

function git(cwd: string, ...args: string[]): string {
  const identity = '-c user.name=F -c user.email=f@example.invalid -c commit.gpgsign=false';
  const result = spawnSync('git', [...identity.split(' '), ...args], { cwd, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

async function commit(cwd: string, file: string): Promise<string> {
  await writeFile(path.join(cwd, file), `export const ${file.replace('.js', '')} = 1;\n`);
  git(cwd, 'add', '.');
  git(cwd, 'commit', '-qm', file);
  return git(cwd, 'rev-parse', 'HEAD');
}

/**
 * A fix-time REVIEW-FIX contract frozen with the branch HEAD as its base, and a
 * parent CHECKLIST.md whose unscoped local check passed on the current tree.
 */
async function fixture(
  t: TestContext,
  opts: {
    rebase?: boolean;
    parentCommand?: string;
    sibling?: boolean;
    scopedFailureBeforeRebase?: boolean;
  } = {},
) {
  repo = await mkdtemp(path.join(os.tmpdir(), 'parent-ci-fallback-'));
  t.after(() => rm(repo, { recursive: true, force: true }));
  git(repo, 'init', '-qb', 'main');
  await writeFile(path.join(repo, '.gitignore'), '.task/\n');
  await commit(repo, 'app.js');
  git(repo, 'checkout', '-qb', 'feature');
  const fixBase = await commit(repo, 'feature.js');
  git(repo, 'checkout', '-q', 'main');
  await commit(repo, 'upstream.js');
  git(repo, 'checkout', '-q', 'feature');
  const dir = path.join(repo, '.task', 'proof');
  await mkdir(path.join(dir, 'inputs'), { recursive: true });
  const step = '- [ ] CI [DETERMINISTIC: ci.local_check]\n';
  await writeFile(path.join(dir, 'CHECKLIST.md'), step);
  await writeFile(
    path.join(dir, 'REVIEW-FIX.md'),
    step + (opts.sibling ? '- [ ] Unit [DETERMINISTIC: checks.unit]\n' : ''),
  );
  const parentCheck = { checklist: 'CHECKLIST.md', stepNumber: 1, reference: 'ci.local_check' };
  await writeFile(
    path.join(dir, 'inputs/worker-terminal-contract.json'),
    JSON.stringify({
      deterministicChecks: [{ ...parentCheck, command: opts.parentCommand ?? BASE }],
    }),
  );
  const roleChecks = [
    {
      checklist: 'REVIEW-FIX.md',
      stepNumber: 1,
      reference: 'ci.local_check',
      command: `export FARMSLOT_CI_BASE_REF='${fixBase}'\n${BASE}`,
    },
    ...(opts.sibling
      ? [{ checklist: 'REVIEW-FIX.md', stepNumber: 2, reference: 'checks.unit', command: 'exit 7' }]
      : []),
  ];
  await writeFile(
    path.join(dir, 'inputs/worker-terminal-contract.REVIEW-FIX.json'),
    JSON.stringify({ deterministicChecks: roleChecks }),
  );
  // The shape of run b3faf9be: a scoped role failure recorded before the rebase.
  if (opts.scopedFailureBeforeRebase) failingRoleRun(dir);
  if (opts.rebase !== false) git(repo, 'rebase', '-q', 'main');
  assert.equal(deterministicChecks.execute(dir, 'CHECKLIST.md', 1), true);
  const run = makeRun({
    flowType: 'fix-bug',
    slotId: 'fixture',
    taskFile: '/tasks/proof/TASK.md',
    activeTaskFile: '/tasks/proof/REVIEW-FIX.md',
  });
  return { dir, run };
}

function failingRoleRun(dir: string) {
  writeFileSync(path.join(dir, 'fail'), '');
  assert.throws(() => deterministicChecks.execute(dir, 'REVIEW-FIX.md', 1), /exit 1/);
  unlinkSync(path.join(dir, 'fail'));
}

/** The gate still owes REVIEW-FIX.md step 1: the parent receipt did not stand in for it. */
async function refusesScopedCheck(run: Run) {
  await assert.rejects(validateDeterministicChecksForRun(run), (error: unknown) => {
    assert.ok(error instanceof DeterministicGateBlockedError);
    assert.ok(
      error.reasons.some((reason) =>
        /^REVIEW-FIX\.md step 1 \(ci\.local_check\)/.test(reason.message),
      ),
      JSON.stringify(error.reasons),
    );
    return true;
  });
}

test('a rebased fix pass is satisfied by the parent unscoped receipt on the same inputs', async (t) => {
  const { run } = await fixture(t);
  const checks = await validateDeterministicChecksForRun(run);
  assert.equal(checks.length, 1);
  assert.equal(checks[0]!.status, 'passed');
  assert.equal(checks[0]!.checklist, 'REVIEW-FIX.md');
  assert.match(checks[0]!.logPath ?? '', /^artifacts\/deterministic-checks\/CHECKLIST\.md\//);
  assert.equal(checks[0]!.command, BASE);
  assert.match(checks[0]!.message, /no longer an ancestor of HEAD/);
});

test('a scoped role failure from before the rebase is replaced by the parent receipt', async (t) => {
  const { run } = await fixture(t, { scopedFailureBeforeRebase: true });
  const checks = await validateDeterministicChecksForRun(run);
  assert.equal(checks[0]!.status, 'passed');
  assert.match(checks[0]!.logPath ?? '', /^artifacts\/deterministic-checks\/CHECKLIST\.md\//);
});

test('a failed unscoped rerun after the rebase is not replaced by the parent receipt', async (t) => {
  const { dir, run } = await fixture(t);
  failingRoleRun(dir);
  await refusesScopedCheck(run);
});

test('the parent receipt cannot satisfy a fix pass after the inputs change', async (t) => {
  const { run } = await fixture(t);
  await appendFile(path.join(repo, 'feature.js'), '// changed\n');
  await refusesScopedCheck(run);
});

test('a slot probe failure is reported instead of asking for another CI mark', async (t) => {
  const { run } = await fixture(t);
  probeFailure = { exitCode: 1, stderr: 'spawn EAGAIN\n', stdout: '' };
  t.after(() => (probeFailure = null));
  await assert.rejects(validateDeterministicChecksForRun(run), (error: unknown) => {
    assert.ok(error instanceof Error && !(error instanceof DeterministicGateBlockedError));
    assert.match(error.message, /parent CI probe failed on the slot \(exit 1: spawn EAGAIN\)/);
    return true;
  });
});

test('a parent receipt for a different command cannot satisfy the fix pass', async (t) => {
  const { run } = await fixture(t, { parentCommand: 'printf other' });
  await refusesScopedCheck(run);
});

test('a base ref still in HEAD history owes its own scoped receipt', async (t) => {
  const { run } = await fixture(t, { rebase: false });
  await refusesScopedCheck(run);
});

test('a failing sibling check keeps the fix pass refused', async (t) => {
  const { dir, run } = await fixture(t, { sibling: true });
  assert.throws(() => deterministicChecks.execute(dir, 'REVIEW-FIX.md', 2), /exit 7/);
  await refusesScopedCheck(run);
});
