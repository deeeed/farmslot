import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, afterEach, beforeEach, mock, test, type TestContext } from 'node:test';

import { type ExecResult, isRecord, type QaProfileSelection } from '@farmslot/protocol';

import type { SlotVars } from '../core/config.js';
import type { BlindGitSpec } from '../evals/blind-git.js';
import { seedRunnerObservabilityFixture } from '../node-support/support-test-fixtures.js';

const root = mkdtempSync(path.join(tmpdir(), 'qa-scope-prepare-'));
const project = 'qa-scope-fixture';
const slotId = 'qa-scope-slot';
const repo = path.join(root, 'slot');
const origin = path.join(root, 'origin.git');
const environment = {
  FARMSLOT_ROOT: root,
  FARMSLOT_PROJECTS_DIR: path.join(root, 'projects'),
  FARMSLOT_POOL_DIR: path.join(root, 'pool'),
  FARMSLOT_HOME: path.join(root, 'home'),
  FARMSLOT_RUNS_DIR: path.join(root, 'runs'),
  FARMSLOT_TEST_STATUS_FILE: path.join(root, 'fixture-status.json'),
  NODE_TEST_CONTEXT: '1',
};
const previous = Object.fromEntries(Object.keys(environment).map((key) => [key, process.env[key]]));
Object.assign(process.env, environment);
for (const dir of ['scripts', 'services/gateway', 'pool', `projects/${project}`, 'home', 'runs'])
  mkdirSync(path.join(root, dir), { recursive: true });
writeFileSync(path.join(root, 'CLAUDE.md'), '# Disposable QA scope fixture\n');
writeFileSync(path.join(root, 'scripts/dev.sh'), '');
writeFileSync(path.join(root, 'services/gateway/package.json'), '{}');
await seedRunnerObservabilityFixture(root);

const budget = { timeout: 30_000 };

function git(directory: string, ...args: string[]): string {
  return execFileSync('git', ['-C', directory, '-c', 'core.hooksPath=/dev/null', ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: budget.timeout,
  }).trim();
}

// The slot clones origin at `seed`; origin's main then moves past the frozen
// commit, which the slot has never fetched (the live run sat 8 commits behind).
const author = path.join(root, 'author');
git(root, 'init', '-q', '-b', 'main', author);
git(author, 'config', 'user.name', 'Fixture');
git(author, 'config', 'user.email', 'fixture@example.invalid');
git(author, 'config', 'commit.gpgsign', 'false');
const commit = (name: string): string => {
  writeFileSync(path.join(author, `${name}.txt`), `${name}\n`);
  git(author, 'add', '.');
  git(author, 'commit', '-qm', `test: ${name}`);
  return git(author, 'rev-parse', 'HEAD');
};
commit('seed');
execFileSync('git', ['clone', '-q', '--bare', author, origin]);
execFileSync('git', ['clone', '-q', origin, repo]);
git(repo, 'config', 'commit.gpgsign', 'false');
git(author, 'remote', 'add', 'origin', origin);
const frozen = commit('frozen');
const later = commit('later');
git(author, 'push', '-q', 'origin', 'main');
// A release branch the slot does not track: a range froze its first commit,
// then the branch moved on. Origin serves reachable commits by SHA, as GitHub does.
git(origin, 'config', 'uploadpack.allowReachableSHA1InWant', 'true');
git(author, 'checkout', '-q', '-b', 'release/1.0.0', frozen);
const releaseFrozen = commit('release-frozen');
commit('release-moved');
git(author, 'push', '-q', 'origin', 'release/1.0.0');
git(author, 'checkout', '-q', 'main');

writeFileSync(
  path.join(root, 'projects', project, 'project.json'),
  JSON.stringify({
    name: project,
    repo_url: 'https://example.invalid/app.git',
    default_branch: 'main',
    prepare: { default_profile: 'git-only', profiles: { 'git-only': { phases: ['git'] } } },
  }),
);
writeFileSync(
  path.join(root, 'pool/local.json'),
  JSON.stringify({
    machine: 'fixture',
    host: 'localhost',
    project,
    platform: 'cli',
    slots: [{ id: slotId, repo, session: slotId, resources: {} }],
  }),
);
writeFileSync(
  environment.FARMSLOT_TEST_STATUS_FILE,
  JSON.stringify({
    checked_at: new Date().toISOString(),
    slots: [
      {
        slot: slotId,
        machine: 'fixture',
        project,
        platform: 'cli',
        branch: 'main',
        lifecycle: 'ready',
        agent: 'idle',
        current_run_id: null,
        enabled: true,
        health: { ssh: 'LOCAL' },
      },
    ],
  }),
);

let blindBoundary: Pick<BlindGitSpec, 'runId' | 'baseSha'> | undefined;
let commandSignal: AbortSignal | undefined;
let commandController: AbortController | undefined;
const pendingCommands = new Set<Promise<ExecResult>>();
beforeEach((t) => {
  commandController = new AbortController();
  commandSignal = AbortSignal.any([t.signal, commandController.signal]);
});
afterEach(async () => {
  commandController?.abort();
  await Promise.all(pendingCommands);
  commandSignal = undefined;
  commandController = undefined;
});

// Git runs for real; tmux never does (prepare only asks whether a session exists).
async function slotExec(vars: SlotVars, command: string): Promise<ExecResult> {
  // Identity forwarding needs real planning/isolation, not the macOS worker sandbox.
  if (blindBoundary && command.includes('"action":"boundary"'))
    return {
      exitCode: 0,
      stdout: JSON.stringify({
        status: 'isolated',
        ...blindBoundary,
        browserCdpPort: 19444,
        // A first boundary reports its minute-zero probe; this fixture's capsule is sealed.
        ...(command.includes('"probe":true')
          ? {
              probe: {
                baseSha: blindBoundary.baseSha,
                logAllTip: blindBoundary.baseSha,
                reachableCommits: [blindBoundary.baseSha],
                refsPastBase: [],
                remoteRefs: [],
                referenceCommits: [],
                fetch: { url: 'origin', exitCode: 128, stderr: "transport 'file' not allowed" },
              },
            }
          : {}),
      }),
      stderr: '',
    };
  // The readiness gate has its own tests; this slot is always ready.
  if (command.includes('check_lock')) return { exitCode: 0, stdout: 'done\n', stderr: '' };
  if (
    !command.includes('FARMSLOT_BLIND_GIT_PY') &&
    (command.includes('TMUX_BIN') || /\btmux\b/.test(command))
  )
    return { exitCode: 1, stdout: '', stderr: 'fixture has no tmux server' };
  assert(commandSignal, 'Slot commands must belong to a test');
  const executing = realExec.execLocal(command, {
    cwd: vars.remoteRepo,
    timeout: budget.timeout,
    signal: commandSignal,
  });
  pendingCommands.add(executing);
  try {
    return await executing;
  } finally {
    pendingCommands.delete(executing);
  }
}
const realExec = await import('../core/exec.js');
mock.module('../core/exec.js', { namedExports: { ...realExec, execOnSlot: slotExec } });
const realCore = await import('../core/index.js');
mock.module('../core/index.js', { namedExports: { ...realCore, execOnSlot: slotExec } });

// These cases exercise Git prepare; the recipe installation is a separate contract.
mock.module('./eval-harness-lifecycle.js', {
  namedExports: {
    executeEvalHarnessLifecycle: async () => ({ skipped: true, reason: 'Git-only fixture' }),
  },
});

const { createRun, deleteRun, getRun, updateRun } = await import('../runs/store.js');
const { executePrepareStep } = await import('./dispatch-lifecycle-steps.js');
const { ensureFrozenQaSource, qaScopeSource } = await import('../qa/frozen-source.js');
const { assertQaCompletion } = await import('../qa/completion.js');

after(() => {
  for (const [key, value] of Object.entries(previous)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(root, { recursive: true, force: true });
});

// The live run's preset: a PR profile whose caller inputs choose a ref scope.
function selection(scope: QaProfileSelection['inputs']['scope']): QaProfileSelection {
  return {
    profile: {
      id: 'pr',
      title: 'PR smoke',
      template_id: 'qa/default',
      inputs: { scope: { kind: 'pr' } },
    },
    inputs: { scope, proof_lane: 'source-dev' },
  };
}

function qaRun(t: TestContext, qa: QaProfileSelection) {
  const run = createRun(
    {
      flowType: 'qa',
      project,
      ticketOrPr: 'Main QA at a frozen ref',
      slotId,
      prepareProfile: 'git-only',
    },
    { reviewQa: { flowType: 'qa', contract: { version: 1 }, qa } },
  );
  t.after(async () => {
    updateRun(run.id, { status: 'done', completedAt: new Date().toISOString() });
    await deleteRun(run.id);
  });
  return run;
}

const claimFor = async (runId: string) => {
  const { updateSlotStatusIf } = await import('../core/state.js');
  await updateSlotStatusIf(slotId, () => true, { current_run_id: runId });
};
const prepare = (runId: string) =>
  // The engine prepares only a slot its run holds; find-slot's claim is skipped here.
  claimFor(runId).then(() =>
    executePrepareStep(runId, {
      activeMonitors: new Map(),
      broadcastFn: () => undefined,
      getRunFlags: () => undefined,
      normalizeEvalReplayForTaskWrite: async (_id, run) => run,
      stepPartialIO: new Map(),
    }),
  );

test('exact ref and range scopes freeze a source; names, windows and PRs do not', () => {
  const same = { baseSha: frozen, headSha: frozen };
  assert.deepEqual(qaScopeSource(selection({ kind: 'ref', ref: frozen })), same);
  assert.deepEqual(
    qaScopeSource(selection({ kind: 'ref', ref: 'main', expectedHeadSha: frozen })),
    same,
  );
  assert.deepEqual(qaScopeSource(selection({ kind: 'range', base: later, head: frozen })), {
    baseSha: later,
    headSha: frozen,
  });
  // A range needs both ends exact: its base is the comparison completion checks.
  assert.equal(
    qaScopeSource(selection({ kind: 'range', base: 'v1.0.0', head: frozen })),
    undefined,
  );
  assert.deepEqual(qaScopeSource(selection({ kind: 'ref', ref: 'a'.repeat(64) })), {
    baseSha: 'a'.repeat(64),
    headSha: 'a'.repeat(64),
  });
  assert.equal(qaScopeSource(selection({ kind: 'ref', ref: 'main' })), undefined);
  assert.equal(qaScopeSource(selection({ kind: 'ref', ref: frozen.slice(0, 12) })), undefined);
  assert.equal(qaScopeSource(selection({ kind: 'window', ref: frozen, hours: 24 })), undefined);
  assert.equal(qaScopeSource(selection({ kind: 'pr' })), undefined);
  // An admitted scope without a kind overlays the same-kind preset, as the skill reads it.
  assert.deepEqual(
    qaScopeSource({
      profile: {
        id: 'ref',
        title: 'Ref',
        template_id: 'qa/default',
        inputs: { scope: { kind: 'ref', ref: 'main' } },
      },
      inputs: { scope: { expectedHeadSha: frozen } },
    }),
    same,
  );
});

// Regression: run 3e2f400a was prepared before its scope froze a source and
// failed completion for a missing source identity. The same identity now applies
// there, and an existing one (a PR's) is never replaced.
test('completion freezes a ref run source it never recorded', async (t) => {
  const run = qaRun(t, selection({ kind: 'ref', ref: frozen, expectedHeadSha: frozen }));
  assert.equal(getRun(run.id)?.qaSource, undefined);

  await assert.rejects(assertQaCompletion(run, { retained: true }), (error: Error) => {
    assert.doesNotMatch(error.message, /no frozen source identity/);
    return true;
  });
  assert.deepEqual(getRun(run.id)?.qaSource, { baseSha: frozen, headSha: frozen });

  const pr = qaRun(t, selection({ kind: 'ref', ref: frozen }));
  updateRun(pr.id, { qaSource: { baseSha: later, headSha: later } });
  assert.deepEqual(ensureFrozenQaSource(pr.id)?.qaSource, { baseSha: later, headSha: later });
});

// Regression: run 3e2f400a admitted a ref scope at an exact commit and was
// prepared on main's tip, so the worker stopped to ask whether to detach.
test('prepare checks a ref-scope QA run out at its frozen head', budget, async (t) => {
  git(repo, 'checkout', '-q', 'main');
  assert.throws(() => git(repo, 'cat-file', '-e', `${frozen}^{commit}`), 'slot starts without it');
  const run = qaRun(t, selection({ kind: 'ref', ref: frozen, expectedHeadSha: frozen }));

  const result = await prepare(run.id);

  assert.equal(result.outputs?.success, true);
  assert.match(String(result.outputs?.cliCommand), new RegExp(`--start-ref ${frozen}`));
  assert.equal(git(repo, 'rev-parse', 'HEAD'), frozen);
  assert.throws(() => git(repo, 'symbolic-ref', '-q', 'HEAD'), 'HEAD is detached');
  assert.equal(git(repo, 'rev-parse', 'main'), git(origin, 'rev-parse', 'main~2'));
  assert.equal(git(repo, 'status', '--porcelain'), '');
  assert.equal(getRun(run.id)?.startRef?.requestedRef, frozen);
  assert.equal(getRun(run.id)?.startRef?.resolvedSha, frozen);
  assert.deepEqual(getRun(run.id)?.qaSource, { baseSha: frozen, headSha: frozen });
});

// A prepare replay finds the slot still detached where the first attempt left it.
test('a slot already detached at the frozen head prepares again', budget, async (t) => {
  git(repo, 'fetch', '-q', 'origin');
  git(repo, 'checkout', '-q', '--detach', frozen);
  const run = qaRun(t, selection({ kind: 'ref', ref: frozen, expectedHeadSha: frozen }));

  const result = await prepare(run.id);

  assert.equal(result.outputs?.success, true);
  assert.equal(git(repo, 'rev-parse', 'HEAD'), frozen);
});

test('the post-prepare check refuses a checkout away from the frozen head', budget, async (t) => {
  git(repo, 'checkout', '-q', 'main');
  const run = qaRun(t, selection({ kind: 'ref', ref: frozen, expectedHeadSha: frozen }));
  // A caller-supplied start ref wins in prepare; the frozen scope head still decides.
  updateRun(run.id, { startRef: { requestedRef: later, source: { kind: 'git-ref', ref: later } } });

  await assert.rejects(
    prepare(run.id),
    new RegExp(`Prepared QA checkout ${later} differs from the frozen head ${frozen}`),
  );
  assert.equal(git(repo, 'rev-parse', 'HEAD'), later);
});

// Regression: a QA run that failed after prepare left the slot detached at its
// head, and the next run's prepare refused "Slot is on 'HEAD', expected 'main'".
test('a slot another QA run left detached prepares at this run head', budget, async (t) => {
  git(repo, 'fetch', '-q', 'origin');
  git(repo, 'checkout', '-q', '--detach', frozen);
  // A failed deps step can leave tracked files changed that the idle branch lacks.
  writeFileSync(path.join(repo, 'frozen.txt'), 'changed by a failed prepare\n');
  const run = qaRun(t, selection({ kind: 'ref', ref: later, expectedHeadSha: later }));

  const result = await prepare(run.id);

  assert.equal(result.outputs?.success, true);
  assert.equal(git(repo, 'rev-parse', 'HEAD'), later);
  assert.equal(git(repo, 'status', '--porcelain'), '');
  assert.throws(() => git(repo, 'symbolic-ref', '-q', 'HEAD'), 'HEAD is detached');
});

// A frozen head of a moved, untracked branch is on no remote-tracking ref, so the
// unpublished-commit check read it as local work and refused both the next run
// and a prepare replay of the same run.
// Two prepares, so twice the per-test budget.
test(
  'a slot left detached at a moved branch commit prepares again',
  { timeout: 2 * budget.timeout },
  async (t) => {
    // QA slots fetch only main.
    const refspec = git(repo, 'config', '--get', 'remote.origin.fetch');
    git(repo, 'config', 'remote.origin.fetch', '+refs/heads/main:refs/remotes/origin/main');
    t.after(() => git(repo, 'config', 'remote.origin.fetch', refspec));
    for (const ref of git(
      repo,
      'for-each-ref',
      '--format=%(refname)',
      'refs/remotes/origin/release',
    ).split('\n'))
      if (ref) git(repo, 'update-ref', '-d', ref);
    git(repo, 'fetch', '-q', '--no-tags', 'origin', releaseFrozen);
    git(repo, 'checkout', '-q', '--detach', releaseFrozen);
    const replay = qaRun(
      t,
      selection({ kind: 'ref', ref: releaseFrozen, expectedHeadSha: releaseFrozen }),
    );
    assert.equal((await prepare(replay.id)).outputs?.success, true);
    assert.equal(git(repo, 'rev-parse', 'HEAD'), releaseFrozen);

    const next = qaRun(t, selection({ kind: 'ref', ref: later, expectedHeadSha: later }));
    assert.equal((await prepare(next.id)).outputs?.success, true);
    assert.equal(git(repo, 'rev-parse', 'HEAD'), later);
    assert.equal(
      git(repo, 'for-each-ref', '--format=%(refname)', 'refs/remotes/origin/release'),
      '',
    );
  },
);

test(
  'a slot detached at a local-only commit parks it before exact QA prepare',
  budget,
  async (t) => {
    git(repo, 'checkout', '-q', 'main');
    const localOnly = git(
      repo,
      '-c',
      'user.name=Fixture',
      '-c',
      'user.email=fixture@example.invalid',
      'commit-tree',
      'HEAD^{tree}',
      '-p',
      'HEAD',
      '-m',
      'local only',
    );
    git(repo, 'checkout', '-q', '--detach', localOnly);
    const run = qaRun(t, selection({ kind: 'ref', ref: later, expectedHeadSha: later }));

    assert.equal((await prepare(run.id)).outputs?.success, true);
    assert.equal(git(repo, 'rev-parse', 'HEAD'), later);
    const parkedHeads = git(
      repo,
      'for-each-ref',
      '--format=%(objectname)',
      'refs/farmslot/parked/',
    ).split('\n');
    assert.ok(parkedHeads.includes(localOnly), 'the original local-only commit remains reachable');
  },
);

// A start-ref prepare that refuses keeps the slot, and any changes on it, where
// the earlier run left them; only its reset to its own head may discard them.
test(
  'a refused start-ref prepare leaves a detached slot and its changes alone',
  budget,
  async (t) => {
    git(repo, 'fetch', '-q', 'origin');
    git(repo, 'checkout', '-q', '--detach', frozen);
    writeFileSync(path.join(repo, 'frozen.txt'), 'evidence from the failed run\n');
    const unpublished = git(
      repo,
      '-c',
      'user.name=Fixture',
      '-c',
      'user.email=fixture@example.invalid',
      'commit-tree',
      'HEAD^{tree}',
      '-p',
      'HEAD',
      '-m',
      'never pushed',
    );
    const run = qaRun(
      t,
      selection({ kind: 'ref', ref: unpublished, expectedHeadSha: unpublished }),
    );

    await assert.rejects(prepare(run.id), /not reachable from fetched origin/);
    assert.equal(git(repo, 'rev-parse', 'HEAD'), frozen);
    assert.equal(git(repo, 'status', '--porcelain'), 'M frozen.txt');
    git(repo, 'checkout', '-q', '--', 'frozen.txt');
  },
);

test('fresh blind prepare reads the identity persisted during branch setup', budget, async (t) => {
  git(repo, 'checkout', '-q', 'main');
  git(repo, 'reset', '--hard', 'origin/main');
  const baseSha = git(repo, 'rev-parse', 'HEAD');
  const repoKey = createHash('sha256')
    .update(path.resolve(repo, git(repo, 'rev-parse', '--git-common-dir')))
    .digest('hex');
  const created = createRun({
    flowType: 'dev',
    project,
    slotId,
    ticketOrPr: 'blind identity fixture',
    prepareProfile: 'git-only',
  });
  const branch = 'eval/identity';
  blindBoundary = { runId: created.id, baseSha };
  t.after(() => {
    blindBoundary = undefined;
  });
  updateRun(created.id, {
    branch,
    startRef: { requestedRef: baseSha, source: { kind: 'git-ref', ref: baseSha } },
    engineState: {
      evalExperiment: {
        experimentId: 'identity',
        experimentKey: 'identity',
        experimentManifestPath: path.join(root, 'experiment.json'),
        packagePath: path.join(root, 'package.json'),
        candidateStrategyFingerprint: 'identity',
        trialId: created.id,
        blind: {
          version: 1,
          baseSha,
          problemDigest: 'fixture',
          referenceCommits: [],
          referencePatchId: 'fixture',
          forbiddenInputs: [],
        },
      },
    },
  });
  const { buildBlindGitCommand } = await import('../evals/blind-git.js');
  t.after(async () => {
    const isolation = getRun(created.id)?.engineState?.evalExperiment?.blind?.isolation;
    if (isolation)
      execFileSync('bash', [
        '-c',
        buildBlindGitCommand('restore', {
          slotId,
          slotEpoch: isolation.slotEpoch,
          capsule: isolation.capsulePath,
          repo,
          runId: created.id,
          branch,
          baseSha,
          referenceCommits: [],
        }),
      ]);
    updateRun(created.id, { status: 'done', completedAt: new Date().toISOString() });
    await deleteRun(created.id);
  });
  const { claimSlotStatusIf } = await import('../core/state.js');
  await claimSlotStatusIf(slotId, () => true, {
    current_run_id: created.id,
    lifecycle: 'busy',
    phase: 'preparing',
  });
  assert.equal(getRun(created.id)?.engineState?.evalExperiment?.blind?.isolation, undefined);
  const result = await prepare(created.id);
  assert.equal(result.outputs?.success, true);
  assert.ok(getRun(created.id)?.engineState?.evalExperiment?.blind?.isolation?.repoKey === repoKey);
  const { readSlotRow } = await import('../core/state.js');
  const row = await readSlotRow(slotId);
  const binding = row?.parked_work;
  assert.ok(isRecord(binding));
  assert.ok(
    binding.repoKey === repoKey,
    'prepare inventory must use the persisted original identity',
  );
  assert.equal(git(repo, 'remote'), '');
  assert.equal(git(repo, 'rev-parse', 'HEAD'), baseSha);
});
