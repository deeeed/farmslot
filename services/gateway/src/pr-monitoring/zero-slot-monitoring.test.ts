import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  assertPRMonitorConfig,
  assertPRMonitorPolicy,
  type PressureAdmissionAdmitted,
  type PressureAdmissionEvidence,
  type PressureAdmissionRejected,
  type PRMonitor,
  type PRMonitorConfig,
  type PRMonitorIncident,
  type PRMonitorObservation,
  prMonitorZeroSlotSummary,
  type PRProjectMonitorPolicy,
  type PRWorkspaceExecutionProfile,
  type Run,
} from '@farmslot/protocol';

import { pollDetachedCiWatchOnce } from '../machine-parking/detached-ci-watch.js';
import { makeRun } from '../run-engine/test-fixtures.js';

import {
  handoffRunToLongTermMonitoring,
  reconcileMonitoredPRWithWorkGraph,
  shouldAutoHandoffToLongTermMonitoring,
} from './long-term-handoff.js';
import {
  buildTierRepairInstructions,
  classifyPRRepairTier,
  evaluateLightRepairAdmission,
  planMonitorRepair,
} from './repair-plan.js';
import {
  listRepairWorkspacesOnDisk,
  materializeRepairWorktree,
  pruneRepairWorktree,
  pushDetachedRepairHead,
  sweepRepairWorktrees,
} from './repair-workspace.js';
import { PRMonitoringService } from './service.js';
import { PRMonitorStore } from './store.js';

function git(cwd: string, args: string[]): string {
  return execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-C', cwd, ...args], {
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test Operator',
      GIT_AUTHOR_EMAIL: 'operator@example.com',
      GIT_COMMITTER_NAME: 'Test Operator',
      GIT_COMMITTER_EMAIL: 'operator@example.com',
    },
  }).trim();
}

function makePressureEvidence(machine: string): PressureAdmissionEvidence {
  const now = new Date().toISOString();
  return {
    machine,
    generation: 'gen-1',
    evaluatedAt: now,
    samples: [],
    consecutiveCriticalSamples: 0,
    requiredConsecutiveCriticalSamples: 2,
    staleAfterMs: 60_000,
    latestSampleAt: now,
  };
}

function makeIncident(overrides: Partial<PRMonitorIncident> = {}): PRMonitorIncident {
  const now = new Date().toISOString();
  return {
    id: 'inc-1',
    signal: {
      key: 'review:1',
      revision: 'rev-1',
      kind: 'feedback',
      summary: 'Fix typo in README comment',
      url: 'https://github.com/owner/repo/pull/42#discussion_r1',
    },
    firstObservedAt: now,
    lastObservedAt: now,
    attemptCount: 0,
    ...overrides,
  };
}

function makeObservation(overrides: Partial<PRMonitorObservation> = {}): PRMonitorObservation {
  return {
    checkedAt: new Date().toISOString(),
    headSha: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    title: 'Zero-slot PR #42',
    author: 'operator',
    state: 'open',
    draft: false,
    mergeability: 'mergeable',
    reviewDecision: 'review-required',
    signals: [],
    repairAccess: {
      allowed: true,
      headRepository: 'owner/repo',
      headBranch: 'feat/pr-42',
    },
    ...overrides,
  };
}

test('handoffRunToLongTermMonitoring releases slot immediately, enrolls 0-slot monitor, and advances 1-slot AFK WorkGraph', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'farmslot-zero-slot-handoff-'));
  try {
    const store = await PRMonitorStore.load(path.join(dir, 'monitors.json'));
    const runs = new Map<string, Run>();
    const run1: Run = {
      ...makeRun({
        id: 'run-pr-1',
        project: 'demo',
        slotId: 'slot-1',
        status: 'ci-watching',
        prNumber: 42,
        branch: 'feat/pr-1',
        workGraphId: 'wg-afk-1',
        workNodeId: 'node-pr-1',
      }),
      prPublications: [
        {
          pr: { host: 'github.com', repo: 'owner/repo', number: 42 },
          publishedAt: new Date().toISOString(),
        },
      ],
    };
    runs.set(run1.id, run1);

    let activeSlotOwner: string | null = run1.id;
    let dispatchNextCalled = 0;
    const advancedOrder: string[] = [];
    const currentObservation = makeObservation({
      headSha: '1111111111111111111111111111111111111111',
    });

    const service = new PRMonitoringService(
      store,
      () => true,
      () => {},
      async () => currentObservation,
      () => [...runs.values()],
    );

    const result = await handoffRunToLongTermMonitoring(
      {
        runId: run1.id,
        ownerId: 'operator-1',
        account: { host: 'github.com', login: 'operator' },
      },
      {
        getRun: (id) => runs.get(id),
        updateRun: (id, patch) => {
          const next = { ...runs.get(id)!, ...patch };
          runs.set(id, next);
          return next;
        },
        persistRun: async () => {},
        freeSlot: async (_slotId, runId) => {
          if (activeSlotOwner === runId) {
            activeSlotOwner = null;
            return true;
          }
          return false;
        },
        subscribeMonitor: (ownerId, cfg, originatingRunId) =>
          service.subscribe(ownerId, cfg, originatingRunId),
        markMonitorLongTerm: (monitorId, ownerId, handoff) =>
          service.markLongTermMonitoring(monitorId, ownerId, handoff),
        onSlotFreed: async () => {
          dispatchNextCalled += 1;
        },
        advanceWorkGraphs: async () => {
          // Simulates 1-slot AFK goal advancing to PR #2 as soon as slot-1 is freed.
          if (activeSlotOwner === null) {
            activeSlotOwner = 'run-pr-2';
            advancedOrder.push('node-pr-2');
          }
          return ['wg-afk-1'];
        },
      },
    );

    assert.equal(result.releasedSlotId, 'slot-1');
    assert.equal(runs.get(run1.id)?.status, 'done');
    assert.equal(runs.get(run1.id)?.detachedCiWatch, false);
    assert.equal(dispatchNextCalled, 1);
    assert.deepEqual(advancedOrder, ['node-pr-2']);
    assert.equal(activeSlotOwner, 'run-pr-2');

    const presented = service.present(result.monitor);
    assert.equal(presented.lifecycle, 'active');
    assert.equal(presented.activeRuns?.length ?? 0, 0);
    assert.equal(presented.longTermMonitoring?.releasedSlotId, 'slot-1');
    assert.equal(presented.longTermMonitoring?.sourceRunId, run1.id);
    assert.equal(presented.repairWorkspace, undefined);
    const summary = prMonitorZeroSlotSummary(presented);
    assert.equal(summary.isZeroSlot, true);
    assert.equal(summary.workspaceFootprintLabel, '0 MB idle');

    // Downstream Stacked PR / After Merge unlock when PR #1 updates or merges.
    const stackedEvents: Array<{ merged: boolean; headSha?: string }> = [];
    let workGraphTicks = 0;
    const mergedMonitor: PRMonitor = {
      ...presented,
      observation: makeObservation({
        state: 'merged',
        headSha: '2222222222222222222222222222222222222222',
      }),
    };
    await reconcileMonitoredPRWithWorkGraph(mergedMonitor, currentObservation, {
      allRuns: () => [...runs.values()],
      updateRun: (id, patch) => {
        const next = { ...runs.get(id)!, ...patch };
        runs.set(id, next);
        return next;
      },
      persistRun: async () => {},
      reconcileStackedChildren: (params) => {
        stackedEvents.push({ merged: params.merged, headSha: params.headSha });
      },
      advanceWorkGraphs: () => {
        workGraphTicks += 1;
      },
    });
    assert.equal(runs.get(run1.id)?.prState, 'MERGED');
    assert.equal(stackedEvents.length, 1);
    assert.equal(stackedEvents[0]?.merged, true);
    assert.equal(workGraphTicks, 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('detached CI watch bridges into opt-in long-term monitoring on green pass', async () => {
  const parkedRun: Run = {
    ...makeRun({
      id: 'run-detached-1',
      project: 'demo',
      slotId: 'slot-1',
      status: 'ci-watching',
      prNumber: 77,
    }),
    detachedCiWatch: true,
    park: {
      version: 1,
      operationId: 'op-1',
      previewId: 'prev-1',
      runId: 'run-detached-1',
      generation: 1,
      machine: 'macwork',
      slotId: 'slot-1',
      mode: 'release',
      phase: 'parked',
      prePauseStatus: 'ci-watching',
      prePauseCurrentStep: null,
      resourceManifest: {
        capturedAt: new Date().toISOString(),
        resources: [],
        capabilityLeases: [],
      },
      recoveryHandle: null,
      slotDisposition: 'freed',
      slotFreedAt: new Date().toISOString(),
      detachedCiWatch: true,
      detachedCiPrNumber: 77,
      detachedCiRepo: 'owner/repo',
      errors: [],
      residuals: {
        runner: 'stopped',
        resources: [],
      },
      createdAt: new Date().toISOString(),
      parkedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    },
  };
  const runs = new Map<string, Run>([[parkedRun.id, parkedRun]]);
  const handedOff: string[] = [];

  const policies: PRProjectMonitorPolicy[] = [
    {
      ownerId: 'operator-1',
      project: 'demo',
      revision: 1,
      enabled: true,
      activatedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      config: {
        account: { host: 'github.com', login: 'operator' },
        policy: { mode: 'notify-only' },
        pollIntervalMs: 300_000,
        watchedChecks: [],
        automaticAttemptLimit: 2,
        cooldownMs: 300_000,
        autoHandoffToLongTermMonitoring: true,
      },
    },
  ];
  assert.equal(shouldAutoHandoffToLongTermMonitoring(parkedRun, policies), true);

  const pollResult = await pollDetachedCiWatchOnce({
    allRuns: () => [...runs.values()],
    getRun: (id) => runs.get(id),
    updateRun: (id, patch) => {
      const next = { ...runs.get(id)!, ...patch };
      runs.set(id, next);
      return next;
    },
    updateRunStep: (id) => runs.get(id)!,
    persistRun: async () => {},
    emit: () => {},
    enqueueRestore: () => ({ id: 'restore-1' }),
    fetchStatus: async () => ({ state: 'passed', prNumber: 77, summary: 'CI green' }),
    onLongTermMonitoringHandoff: (run) => {
      handedOff.push(run.id);
    },
    now: () => new Date().toISOString(),
  });

  assert.equal(pollResult.settled, 1);
  assert.deepEqual(handedOff, ['run-detached-1']);
});

test('lazy detached-HEAD repair worktree starts at 0 MB idle, succeeds while slot holds branch ref, pushes safely, and cleans up on merge/TTL/startup sweep', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'farmslot-repair-wt-'));
  try {
    const bareRemote = path.join(dir, 'remote.git');
    const slotRepo = path.join(dir, 'slot-checkout');
    const repairRoot = path.join(dir, 'repair-workspaces');

    await mkdir(bareRemote, { recursive: true });
    await mkdir(slotRepo, { recursive: true });
    git(bareRemote, ['init', '--bare', '-b', 'main']);
    git(slotRepo, ['init', '-b', 'feat/pr-99']);
    git(slotRepo, ['remote', 'add', 'origin', bareRemote]);
    await writeFile(path.join(slotRepo, 'feature.txt'), 'v1\n', 'utf8');
    git(slotRepo, ['add', 'feature.txt']);
    git(slotRepo, ['commit', '-m', 'pr commit']);
    git(slotRepo, ['push', '-u', 'origin', 'feat/pr-99']);
    const initialSha = git(slotRepo, ['rev-parse', 'HEAD']);
    assert.equal(git(slotRepo, ['rev-parse', '--abbrev-ref', 'HEAD']), 'feat/pr-99');

    // Before any incident: 0 MB idle on disk.
    assert.equal((await listRepairWorkspacesOnDisk(repairRoot)).length, 0);

    // Lazily materialize detached-HEAD repair worktree while slot STILL holds feat/pr-99.
    const snapshot = await materializeRepairWorktree({
      rootDir: repairRoot,
      repoPath: slotRepo,
      monitorId: 'mon-99',
      machine: 'macwork',
      tier: 'tier-a',
      headBranch: 'feat/pr-99',
      admission: {
        activeLightRepairs: 0,
        pressure: {
          machine: 'macwork',
          outcome: 'admitted',
          state: 'green',
          evidence: makePressureEvidence('macwork'),
        },
      },
    });
    assert.equal(snapshot.state, 'active');
    assert.equal(snapshot.headSha, initialSha);
    assert.ok(snapshot.diskBytes > 0);
    assert.equal(git(snapshot.checkoutPath, ['rev-parse', '--abbrev-ref', 'HEAD']), 'HEAD');

    // Shares the slot git object store (common-dir points to slotRepo/.git).
    const commonDir = await realpath(
      git(snapshot.checkoutPath, ['rev-parse', '--path-format=absolute', '--git-common-dir']),
    );
    const slotGitDir = await realpath(path.join(slotRepo, '.git'));
    assert.equal(commonDir, slotGitDir);

    // Commit a Tier A fix in detached HEAD and push via HEAD:refs/heads/feat/pr-99.
    await writeFile(path.join(snapshot.checkoutPath, 'feature.txt'), 'v2-fixed\n', 'utf8');
    git(snapshot.checkoutPath, ['add', 'feature.txt']);
    git(snapshot.checkoutPath, ['commit', '-m', 'fix review comment']);
    const pushResult = await pushDetachedRepairHead({
      checkoutPath: snapshot.checkoutPath,
      headBranch: 'feat/pr-99',
      expectedRemoteHeadSha: initialSha,
    });
    assert.equal(git(bareRemote, ['rev-parse', 'refs/heads/feat/pr-99']), pushResult.pushedSha);

    // Fail-closed exact-head push race protection: stale expectedRemoteHeadSha must refuse push.
    await writeFile(path.join(snapshot.checkoutPath, 'feature.txt'), 'v3-stale\n', 'utf8');
    git(snapshot.checkoutPath, ['add', 'feature.txt']);
    git(snapshot.checkoutPath, ['commit', '-m', 'stale commit']);
    await assert.rejects(
      pushDetachedRepairHead({
        checkoutPath: snapshot.checkoutPath,
        headBranch: 'feat/pr-99',
        expectedRemoteHeadSha: initialSha,
      }),
      /refusing to overwrite concurrent commits/i,
    );

    // Deterministic cleanup #1: idle TTL expiry removes worktree and returns disk to 0 MB.
    const expiredSweep = await sweepRepairWorktrees({
      rootDir: repairRoot,
      monitors: [
        {
          id: 'mon-99',
          revision: 1,
          ownerId: 'operator-1',
          config: {
            pr: { host: 'github.com', repo: 'owner/repo', number: 99 },
            account: { host: 'github.com', login: 'operator' },
            policy: { mode: 'notify-only' },
            pollIntervalMs: 300_000,
            watchedChecks: [],
            automaticAttemptLimit: 2,
            cooldownMs: 300_000,
          },
          lifecycle: 'active',
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          originatingRunIds: [],
          incidents: [],
          repairWorkspace: { ...snapshot, state: 'idle' },
        },
      ],
      now: Date.parse(snapshot.idleExpiresAt!) + 1_000,
    });
    assert.deepEqual(expiredSweep.prunedWorkspaceIds, [snapshot.workspaceId]);
    assert.equal(existsSync(snapshot.checkoutPath), false);
    assert.equal((await listRepairWorkspacesOnDisk(repairRoot)).length, 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('repair worktrees clean up deterministically on PR merge/close and gateway startup orphan sweep', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'farmslot-repair-sweep-'));
  try {
    const bareRemote = path.join(dir, 'remote.git');
    const slotRepo = path.join(dir, 'slot-checkout');
    const repairRoot = path.join(dir, 'repair-workspaces');

    await mkdir(bareRemote, { recursive: true });
    await mkdir(slotRepo, { recursive: true });
    git(bareRemote, ['init', '--bare', '-b', 'main']);
    git(slotRepo, ['init', '-b', 'feat/pr-99']);
    git(slotRepo, ['remote', 'add', 'origin', bareRemote]);
    await writeFile(path.join(slotRepo, 'README.md'), 'hello\n', 'utf8');
    git(slotRepo, ['add', 'README.md']);
    git(slotRepo, ['commit', '-m', 'init']);
    git(slotRepo, ['push', '-u', 'origin', 'feat/pr-99']);

    // Deterministic cleanup #2: PR merge / close immediately prunes materialized worktree.
    const snapshot2 = await materializeRepairWorktree({
      rootDir: repairRoot,
      repoPath: slotRepo,
      monitorId: 'mon-99',
      machine: 'macwork',
      tier: 'tier-a',
      headBranch: 'feat/pr-99',
      skipFetch: true,
    });
    const mergeSweep = await sweepRepairWorktrees({
      rootDir: repairRoot,
      monitors: [
        {
          id: 'mon-99',
          revision: 2,
          ownerId: 'operator-1',
          config: {
            pr: { host: 'github.com', repo: 'owner/repo', number: 99 },
            account: { host: 'github.com', login: 'operator' },
            policy: { mode: 'notify-only' },
            pollIntervalMs: 300_000,
            watchedChecks: [],
            automaticAttemptLimit: 2,
            cooldownMs: 300_000,
          },
          lifecycle: 'finished',
          observation: makeObservation({ state: 'merged' }),
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          originatingRunIds: [],
          incidents: [],
          repairWorkspace: snapshot2,
        },
      ],
    });
    assert.deepEqual(mergeSweep.prunedWorkspaceIds, [snapshot2.workspaceId]);
    assert.equal(existsSync(snapshot2.checkoutPath), false);

    // Deterministic cleanup #3: gateway startup orphan sweep removes unreferenced worktree dirs.
    const orphanSnapshot = await materializeRepairWorktree({
      rootDir: repairRoot,
      repoPath: slotRepo,
      monitorId: 'mon-deleted',
      machine: 'macwork',
      tier: 'tier-a',
      headBranch: 'feat/pr-99',
      skipFetch: true,
    });
    const startupSweep = await sweepRepairWorktrees({
      rootDir: repairRoot,
      monitors: [],
    });
    assert.equal(startupSweep.orphanCount, 1);
    assert.deepEqual(startupSweep.prunedWorkspaceIds, [orphanSnapshot.workspaceId]);
    assert.equal((await listRepairWorkspacesOnDisk(repairRoot)).length, 0);

    const alreadyPruned = await pruneRepairWorktree({ checkoutPath: orphanSnapshot.checkoutPath });
    assert.equal(alreadyPruned.pruned, false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('3-tier repair routing and fail-closed host guardrails enforce concurrency, count, disk, pressure, and Tier B opt-in', () => {
  const workspaceExecution: PRWorkspaceExecutionProfile = {
    workspacePolicy: { kind: 'exact', machine: 'macwork' },
    models: [{ runner: 'claude', model: 'opus', effort: null, mode: 'warm' }],
    repairTier: 'tier-a',
  };

  // Protocol accepts workspace repair execution profiles without requiring PRSlotExecutionProfile.
  const policy = { mode: 'automatic-repair' as const, execution: workspaceExecution };
  assertPRMonitorPolicy(policy);
  const monitorConfig: PRMonitorConfig = {
    pr: { host: 'github.com', repo: 'owner/repo', number: 12 },
    account: { host: 'github.com', login: 'operator' },
    project: 'demo',
    policy,
    pollIntervalMs: 300_000,
    watchedChecks: [],
    automaticAttemptLimit: 2,
    cooldownMs: 300_000,
  };
  assertPRMonitorConfig(monitorConfig);

  // Tier A: default zero-install for doc/comment/conflict fixes; instructions prohibit installs.
  const tierA = classifyPRRepairTier([makeIncident()], { execution: workspaceExecution });
  assert.equal(tierA.tier, 'tier-a');
  assert.equal(tierA.requiresFullSlot, false);
  const tierAInstructions = buildTierRepairInstructions(
    {
      config: monitorConfig,
      incidents: [makeIncident()],
      observation: makeObservation(),
    },
    ['inc-1'],
    'tier-a',
  );
  assert.match(tierAInstructions, /Do NOT run yarn install/i);
  assert.match(tierAInstructions, /HEAD:refs\/heads\/feat\/pr-42/);

  // Tier B: requires per-project opt-in; routes lint/typecheck when enabled.
  const lintIncident = makeIncident({
    id: 'inc-lint',
    signal: {
      key: 'check:typecheck',
      revision: 'rev-2',
      kind: 'check',
      checkName: 'typecheck',
      summary: 'TypeScript typecheck failed',
      url: 'https://github.com/owner/repo/actions/runs/1',
    },
  });
  const tierBOptIn = classifyPRRepairTier([lintIncident], {
    execution: workspaceExecution,
    guardrails: { allowTierB: true },
  });
  assert.equal(tierBOptIn.tier, 'tier-b');

  // Tier C: runtime/E2E CI failure or explicit operator escalation requires full slot.
  const e2eIncident = makeIncident({
    id: 'inc-e2e',
    signal: {
      key: 'check:ios-detox',
      revision: 'rev-3',
      kind: 'check',
      checkName: 'ios-simulator-e2e',
      summary: 'iOS simulator E2E suite failed',
      url: 'https://github.com/owner/repo/actions/runs/2',
    },
  });
  const tierCAuto = classifyPRRepairTier([e2eIncident], { execution: workspaceExecution });
  assert.equal(tierCAuto.tier, 'tier-c');
  assert.equal(tierCAuto.requiresFullSlot, true);

  const tierCExplicit = classifyPRRepairTier([makeIncident()], {
    execution: workspaceExecution,
    escalate: true,
    escalationReason: 'Need live simulator proof',
  });
  assert.equal(tierCExplicit.tier, 'tier-c');

  // planMonitorRepair accepts workspace execution profiles and stamps tier.
  const monitor: PRMonitor = {
    id: 'mon-12',
    revision: 1,
    ownerId: 'operator-1',
    config: monitorConfig,
    lifecycle: 'active',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    originatingRunIds: [],
    observation: makeObservation(),
    incidents: [makeIncident()],
  };
  const planned = planMonitorRepair(monitor);
  assert.ok(planned);
  assert.equal(planned.tier, 'tier-a');

  // Fail-closed guardrails:
  const healthyPressure: PressureAdmissionAdmitted = {
    machine: 'macwork',
    outcome: 'admitted',
    state: 'green',
    evidence: makePressureEvidence('macwork'),
  };

  // 1) Concurrency cap (default maxConcurrentLightRepairs = 1).
  const concurrencyBlocked = evaluateLightRepairAdmission({
    machine: 'macwork',
    tier: 'tier-a',
    activeLightRepairs: 1,
    retainedWorktreeCount: 0,
    retainedDiskBytes: 0,
    pressure: healthyPressure,
  });
  assert.equal(concurrencyBlocked.allowed, false);
  if (!concurrencyBlocked.allowed) assert.equal(concurrencyBlocked.code, 'CONCURRENCY_CAP');

  // 2) Worktree count cap.
  const countBlocked = evaluateLightRepairAdmission({
    machine: 'macwork',
    tier: 'tier-a',
    activeLightRepairs: 0,
    retainedWorktreeCount: 2,
    retainedDiskBytes: 1024,
    pressure: healthyPressure,
  });
  assert.equal(countBlocked.allowed, false);
  if (!countBlocked.allowed) assert.equal(countBlocked.code, 'WORKTREE_COUNT_CAP');

  // 3) Disk budget cap.
  const diskBlocked = evaluateLightRepairAdmission({
    machine: 'macwork',
    tier: 'tier-a',
    activeLightRepairs: 0,
    retainedWorktreeCount: 1,
    retainedDiskBytes: 512 * 1024 * 1024,
    estimatedAdditionalBytes: 4096,
    pressure: healthyPressure,
  });
  assert.equal(diskBlocked.allowed, false);
  if (!diskBlocked.allowed) assert.equal(diskBlocked.code, 'DISK_BUDGET_CAP');

  // 4) Host pressure rejection.
  const rejectedPressure: PressureAdmissionRejected = {
    machine: 'macwork',
    outcome: 'rejected',
    state: 'sustained-critical',
    code: 'PRESSURE_SUSTAINED_CRITICAL',
    reason: 'RAM pressure critical',
    causes: [],
    overridable: true,
    evidence: makePressureEvidence('macwork'),
  };
  const pressureBlocked = evaluateLightRepairAdmission({
    machine: 'macwork',
    tier: 'tier-a',
    activeLightRepairs: 0,
    retainedWorktreeCount: 0,
    retainedDiskBytes: 0,
    pressure: rejectedPressure,
  });
  assert.equal(pressureBlocked.allowed, false);
  if (!pressureBlocked.allowed) assert.equal(pressureBlocked.code, 'HOST_PRESSURE');

  // 5) Tier B disabled by default.
  const tierBBlocked = evaluateLightRepairAdmission({
    machine: 'macwork',
    tier: 'tier-b',
    activeLightRepairs: 0,
    retainedWorktreeCount: 0,
    retainedDiskBytes: 0,
    pressure: healthyPressure,
  });
  assert.equal(tierBBlocked.allowed, false);
  if (!tierBBlocked.allowed) assert.equal(tierBBlocked.code, 'TIER_B_DISABLED');

  // 6) Admitted when within all guardrails.
  const admitted = evaluateLightRepairAdmission({
    machine: 'macwork',
    tier: 'tier-a',
    activeLightRepairs: 0,
    retainedWorktreeCount: 0,
    retainedDiskBytes: 0,
    pressure: healthyPressure,
  });
  assert.equal(admitted.allowed, true);
});
