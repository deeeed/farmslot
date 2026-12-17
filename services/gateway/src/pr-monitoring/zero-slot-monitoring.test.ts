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
  PipelineSteps,
  type PressureAdmissionAdmitted,
  type PressureAdmissionEvidence,
  type PressureAdmissionRejected,
  type PRMonitor,
  type PRMonitorConfig,
  type PRMonitorIncident,
  type PRMonitorObservation,
  prMonitorZeroSlotSummary,
  type PRProjectMonitorPolicy,
  type PRRepairWorkspaceExecutionProfile,
  type PRSlotExecutionProfile,
  type QueueItem,
  type Run,
} from '@farmslot/protocol';

import {
  addItem,
  getQueueSnapshot,
  removeQueueItemInternalNow,
} from '../backlog/dispatch-queue.js';
import { pollDetachedCiWatchOnce } from '../machine-parking/detached-ci-watch.js';
import { runCreate } from '../methods/run/create.js';
import { assertReviewWorkspacePlacement } from '../review-workspaces/admission.js';
import { initRunEngine } from '../run-engine/orchestrator.js';
import { makeRun } from '../run-engine/test-fixtures.js';
import { deleteRun, getRun, updateRun } from '../runs/store.js';
import { runWithPrincipalOwner } from '../security/work-originator.js';

import {
  defaultReconcileDeps,
  handoffRunToLongTermMonitoring,
  reconcileMonitoredPRWithWorkGraph,
  shouldAutoHandoffToLongTermMonitoring,
} from './long-term-handoff.js';
import {
  buildRepairQueueItemParams,
  buildTierRepairInstructions,
  checkLightRepairGuardrailsForChoices,
  evaluateLightRepairAdmission,
  filterRepairChoicesForTier,
  inspectOffSlotPRRepairTarget,
  queuedRepairPlacementDiffers,
  setRepairWorkspacePressureProvider,
} from './repair-admission.js';
import {
  setRepairWorkspaceSourceRepoResolver,
  setRepairWorkspaceWorkerExecutor,
} from './repair-pipeline.js';
import { classifyPRRepairTier, monitorRepairRefusal, planMonitorRepair } from './repair-plan.js';
import {
  listRepairWorkspacesOnDisk,
  materializeRepairWorktree,
  pushDetachedRepairHead,
} from './repair-workspace.js';
import { PRMonitoringService, setActivePRMonitoringService } from './service.js';
import { PRMonitorStore } from './store.js';

const NOW = new Date().toISOString();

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

const makePressureEvidence = (machine: string): PressureAdmissionEvidence => ({
  machine,
  generation: 'gen-1',
  evaluatedAt: NOW,
  samples: [],
  consecutiveCriticalSamples: 0,
  requiredConsecutiveCriticalSamples: 2,
  staleAfterMs: 60_000,
  latestSampleAt: NOW,
});

const healthyPressure = (machine: string): PressureAdmissionAdmitted => ({
  machine,
  outcome: 'admitted',
  state: 'green',
  evidence: makePressureEvidence(machine),
});

const makeIncident = (overrides: Partial<PRMonitorIncident> = {}): PRMonitorIncident => ({
  id: 'inc-1',
  signal: {
    key: 'review:1',
    revision: 'rev-1',
    kind: 'feedback',
    summary: 'Fix typo in README comment',
    url: 'https://github.com/owner/repo/pull/42#discussion_r1',
  },
  firstObservedAt: NOW,
  lastObservedAt: NOW,
  attemptCount: 0,
  ...overrides,
});

const makeObservation = (overrides: Partial<PRMonitorObservation> = {}): PRMonitorObservation => ({
  checkedAt: NOW,
  headSha: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
  title: 'Zero-slot PR #42',
  author: 'operator',
  state: 'open',
  draft: false,
  mergeability: 'mergeable',
  reviewDecision: 'review-required',
  signals: [],
  repairAccess: { allowed: true, headRepository: 'owner/repo', headBranch: 'feat/pr-42' },
  ...overrides,
});

const pub = (repo: string, number: number) => [
  { pr: { host: 'github.com', repo, number }, publishedAt: NOW },
];

test('guarded long-term handoff enforces eligibility, account verification, generation preservation, confirmed slot release, and repo-scoped merge reconciliation', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'farmslot-zero-slot-handoff-'));
  try {
    const store = await PRMonitorStore.load(path.join(dir, 'monitors.json'));
    const runs = new Map<string, Run>([
      [
        'run-active',
        {
          ...makeRun({
            id: 'run-active',
            project: 'demo',
            slotId: 'slot-1',
            status: 'monitoring',
            prNumber: 42,
          }),
          prPublications: pub('owner/repo', 42),
        },
      ],
      [
        'run-gated',
        {
          ...makeRun({
            id: 'run-gated',
            project: 'demo',
            slotId: 'slot-1',
            status: 'ci-watching',
            prNumber: 42,
          }),
          decisions: [
            {
              id: 'dec-1',
              type: 'review_posting',
              title: 'Approve',
              description: 'Wait',
              createdAt: NOW,
              actions: [],
            },
          ],
          prPublications: pub('owner/repo', 42),
        },
      ],
      [
        'run-pr-1',
        {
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
          prPublications: pub('owner/repo', 42),
        },
      ],
      [
        'run-other-repo',
        {
          ...makeRun({ id: 'run-other-repo', project: 'demo', status: 'done', prNumber: 42 }),
          prPublications: pub('other-org/other-repo', 42),
        },
      ],
    ]);

    const currentObservation = makeObservation({
      headSha: '1111111111111111111111111111111111111111',
    });
    const service = new PRMonitoringService(
      store,
      (_owner, gen) => gen === 2,
      () => {},
      async () => currentObservation,
      () => [...runs.values()],
      undefined,
      path.join(dir, 'repair-ws'),
    );
    const updateRunMap = (id: string, patch: Partial<Run>) => {
      const next = { ...runs.get(id)!, ...patch };
      runs.set(id, next);
      return next;
    };
    const baseDeps = {
      getRun: (id: string) => runs.get(id),
      updateRun: updateRunMap,
      persistRun: async () => {},
      subscribeMonitor: (ownerId: string, cfg: PRMonitorConfig, origId: string, gen?: number) =>
        service.subscribe(ownerId, cfg, origId, gen),
      markMonitorLongTerm: (
        monId: string,
        ownerId: string,
        handoff: NonNullable<PRMonitor['longTermMonitoring']>,
        gen?: number,
      ) => service.markLongTermMonitoring(monId, ownerId, handoff, gen),
    };
    const acct = { host: 'github.com', login: 'verified-user' };

    // 1) Refuses active worker run and unresolved-decision run.
    await assert.rejects(
      handoffRunToLongTermMonitoring(
        { runId: 'run-active', ownerId: 'operator-1', ownerGeneration: 2, account: acct },
        { ...baseDeps, parkAndReleaseSlot: async () => true },
      ),
      /not eligible for long-term monitoring handoff/i,
    );
    await assert.rejects(
      handoffRunToLongTermMonitoring(
        { runId: 'run-gated', ownerId: 'operator-1', ownerGeneration: 2, account: acct },
        { ...baseDeps, parkAndReleaseSlot: async () => true },
      ),
      /unresolved operator decisions/i,
    );

    // 2) Refuses fabricated fallback account when none resolves; slot stays untouched.
    let slotReleased = false;
    await assert.rejects(
      handoffRunToLongTermMonitoring(
        { runId: 'run-pr-1', ownerId: 'operator-1', ownerGeneration: 2 },
        { ...baseDeps, parkAndReleaseSlot: async () => ((slotReleased = true), true) },
      ),
      /No verified GitHub account available/i,
    );
    assert.equal(slotReleased, false);

    // 3) Fails closed when slot release returns false: run must NOT be marked done.
    await assert.rejects(
      handoffRunToLongTermMonitoring(
        { runId: 'run-pr-1', ownerId: 'operator-1', ownerGeneration: 2, account: acct },
        { ...baseDeps, verifyAccount: async () => {}, parkAndReleaseSlot: async () => false },
      ),
      /Slot release was not confirmed/i,
    );
    assert.equal(runs.get('run-pr-1')?.status, 'ci-watching');

    // 4) Succeeds with verified account, exact ownerGeneration=2, and confirmed slot release.
    let activeSlotOwner: string | null = 'run-pr-1';
    let verifiedLogin = '';
    const result = await handoffRunToLongTermMonitoring(
      { runId: 'run-pr-1', ownerId: 'operator-1', ownerGeneration: 2, account: acct },
      {
        ...baseDeps,
        verifyAccount: async (a) => {
          verifiedLogin = a.login;
        },
        parkAndReleaseSlot: async () => ((activeSlotOwner = null), true),
        advanceWorkGraphs: async () => ['wg-afk-1'],
      },
    );
    assert.equal(verifiedLogin, 'verified-user');
    assert.equal(result.releasedSlotId, 'slot-1');
    assert.equal(result.monitor.ownerGeneration, 2);
    assert.equal(runs.get('run-pr-1')?.status, 'done');
    assert.equal(activeSlotOwner, null);

    // 5) Repo-scoped merge matching: merging owner/repo#42 marks run-pr-1 MERGED, NEVER other-org/other-repo#42.
    const mergedMonitor: PRMonitor = {
      ...result.monitor,
      observation: makeObservation({
        state: 'merged',
        headSha: '2222222222222222222222222222222222222222',
      }),
    };
    const stackedEvents: Array<{ merged: boolean }> = [];
    await reconcileMonitoredPRWithWorkGraph(mergedMonitor, currentObservation, {
      allRuns: () => [...runs.values()],
      updateRun: updateRunMap,
      persistRun: async () => {},
      resolveProjectRepo: async () => 'owner/repo',
      reconcileStackedChildren: (p) => {
        stackedEvents.push({ merged: p.merged });
      },
      advanceWorkGraphs: () => {},
    });
    assert.equal(runs.get('run-pr-1')?.prState, 'MERGED');
    assert.equal(runs.get('run-other-repo')?.prState, undefined);
    assert.equal(stackedEvents.length, 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('detached CI watch preserves detachedCiWatch on transient handoff failure and settles once enrollment succeeds', async () => {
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
      resourceManifest: { capturedAt: NOW, resources: [], capabilityLeases: [] },
      recoveryHandle: null,
      slotDisposition: 'freed',
      slotFreedAt: NOW,
      detachedCiWatch: true,
      detachedCiPrNumber: 77,
      detachedCiRepo: 'owner/repo',
      errors: [],
      residuals: { runner: 'stopped', resources: [] },
      createdAt: NOW,
      parkedAt: NOW,
      updatedAt: NOW,
    },
  };
  const runs = new Map<string, Run>([[parkedRun.id, parkedRun]]);
  const policies: PRProjectMonitorPolicy[] = [
    {
      ownerId: 'operator-1',
      project: 'demo',
      revision: 1,
      enabled: true,
      activatedAt: NOW,
      updatedAt: NOW,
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

  const commonPollDeps = {
    allRuns: () => [...runs.values()],
    getRun: (id: string) => runs.get(id),
    updateRun: (id: string, patch: Partial<Run>) => {
      const next = { ...runs.get(id)!, ...patch };
      runs.set(id, next);
      return next;
    },
    updateRunStep: (id: string) => runs.get(id)!,
    persistRun: async () => {},
    emit: () => {},
    enqueueRestore: () => ({ id: 'restore-1' }),
    fetchStatus: async () => ({ state: 'passed' as const, prNumber: 77, summary: 'CI green' }),
    now: () => NOW,
  };

  // Transient enrollment error keeps detachedCiWatch=true so next tick retries.
  const failedPoll = await pollDetachedCiWatchOnce({
    ...commonPollDeps,
    onLongTermMonitoringHandoff: async () => {
      throw new Error('transient network error');
    },
  });
  assert.equal(failedPoll.errors, 1);
  assert.equal(failedPoll.settled, 0);
  assert.equal(runs.get(parkedRun.id)?.detachedCiWatch, true);
  assert.equal(runs.get(parkedRun.id)?.status, 'ci-watching');

  // Retry succeeds and settles cleanly.
  const okPoll = await pollDetachedCiWatchOnce({
    ...commonPollDeps,
    onLongTermMonitoringHandoff: async (run) => {
      runs.set(run.id, { ...run, status: 'done', detachedCiWatch: false });
      return { id: 'mon-77' };
    },
  });
  assert.equal(okPoll.settled, 1);
  assert.equal(runs.get(parkedRun.id)?.status, 'done');
  assert.equal(runs.get(parkedRun.id)?.detachedCiWatch, false);
});

test('real off-slot pr-complete queue -> runCreate -> executeRepairWorkspaceStep -> detached commit -> atomic --force-with-lease push -> active prune refusal -> merge/sweep prune', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'farmslot-offslot-canary-'));
  const prevRoot = process.env.FARMSLOT_ROOT;
  let createdRunId: string | undefined;
  let queuedItemId: string | undefined;
  try {
    process.env.FARMSLOT_ROOT = dir;
    const bareRemote = path.join(dir, 'remote.git');
    const slotRepo = path.join(dir, 'slot-checkout');
    const repairRoot = path.join(dir, '.pr-repair-workspaces');
    for (const sub of [
      bareRemote,
      slotRepo,
      path.join(dir, 'projects', 'demo'),
      path.join(dir, 'pool'),
      path.join(dir, 'scripts'),
      path.join(dir, 'services', 'gateway'),
    ]) {
      await mkdir(sub, { recursive: true });
    }
    await writeFile(path.join(dir, 'CLAUDE.md'), '# test\n', 'utf8');
    await writeFile(path.join(dir, 'scripts', 'dev.sh'), '#!/bin/sh\n', 'utf8');
    await writeFile(
      path.join(dir, 'services', 'gateway', 'package.json'),
      '{"name":"test"}\n',
      'utf8',
    );

    git(bareRemote, ['init', '--bare', '-b', 'main']);
    git(slotRepo, ['init', '-b', 'feat/pr-99']);
    git(slotRepo, ['remote', 'add', 'origin', bareRemote]);
    await writeFile(path.join(slotRepo, 'feature.txt'), 'v1\n', 'utf8');
    git(slotRepo, ['add', 'feature.txt']);
    git(slotRepo, ['commit', '-m', 'initial pr commit']);
    git(slotRepo, ['push', '-u', 'origin', 'feat/pr-99']);
    const initialSha = git(slotRepo, ['rev-parse', 'HEAD']);

    // Project config intentionally omits staticReview.templateId.
    await writeFile(
      path.join(dir, 'projects', 'demo', 'project.json'),
      JSON.stringify({
        name: 'demo',
        repo_url: slotRepo,
        default_branch: 'main',
        ci: { repo: 'owner/repo', watch_checks: [], check_groups: [], bot_patterns: [] },
        prRepair: { maxConcurrentLightRepairs: 1, maxRetainedWorktrees: 2, idleTtlMs: 60_000 },
      }),
      'utf8',
    );
    await writeFile(
      path.join(dir, 'pool', 'macwork.json'),
      JSON.stringify({ machine: 'macwork', host: 'localhost', slots: [] }),
      'utf8',
    );

    const broadcasts: PRMonitor[] = [];
    const store = await PRMonitorStore.load(path.join(dir, '.pr-monitors.json'));
    const monitoring = new PRMonitoringService(
      store,
      () => true,
      (_owner, monitor) => broadcasts.push(monitor),
      async () =>
        makeObservation({
          headSha: initialSha,
          repairAccess: { allowed: true, headRepository: 'owner/repo', headBranch: 'feat/pr-99' },
          signals: [
            {
              key: 'review:99',
              revision: 'r1',
              kind: 'feedback',
              summary: 'Fix feature.txt',
              url: 'https://github.com/owner/repo/pull/99',
            },
          ],
        }),
      undefined,
      undefined,
      repairRoot,
    );
    setActivePRMonitoringService(monitoring);
    setRepairWorkspacePressureProvider((machine) => healthyPressure(machine));
    setRepairWorkspaceSourceRepoResolver(async () => slotRepo);

    const workspaceProfile: PRRepairWorkspaceExecutionProfile = {
      workspacePolicy: { kind: 'exact', machine: 'macwork' },
      models: [{ runner: 'claude', model: 'opus', effort: null, mode: 'cold' }],
      repairTier: 'tier-a',
    };
    const monitor = await monitoring.subscribe('operator-1', {
      pr: { host: 'github.com', repo: 'owner/repo', number: 99 },
      account: { host: 'github.com', login: 'operator' },
      project: 'demo',
      policy: { mode: 'automatic-repair', execution: workspaceProfile },
      pollIntervalMs: 300_000,
      watchedChecks: [],
      automaticAttemptLimit: 2,
      cooldownMs: 60_000,
    });
    const repair = await store.ensureRepair(monitor.id, 'operator-1');
    assert.ok(repair);

    // 1) Off-slot placement + queue item admission without staticReview.templateId.
    const queueParams = buildRepairQueueItemParams({
      monitor: store.get(monitor.id, 'operator-1'),
      repair,
      workId: `repair:${repair.id}`,
      choices: [
        { machine: 'macwork', runner: 'claude', model: 'opus', effort: null, mode: 'cold' },
      ],
    });
    assertReviewWorkspacePlacement({
      flowType: queueParams.flowType,
      prWork: queueParams.prWork,
      reviewWorkspaceTarget: queueParams.reviewWorkspaceTarget,
    });
    const admitted = await inspectOffSlotPRRepairTarget(
      {
        project: 'demo',
        machine: 'macwork',
        runner: 'claude',
        model: 'opus',
        tier: 'tier-a',
        rootDir: repairRoot,
      },
      'operator-1',
    );
    assert.equal(admitted.machine, 'macwork');
    const queuedItem = addItem(queueParams, { kind: 'principal', principalId: 'operator-1' });
    queuedItemId = queuedItem.id;
    assert.equal(queuedItem.reviewWorkspaceTarget?.machine, 'macwork');

    // 2) Real orchestrator drives FIND_SLOT -> ... -> MONITOR -> COMPLETE -> FINALIZE -> CI_WATCH.
    let activeCheckoutPath = '';
    let verifiedActivePruneRefusal = false;
    setRepairWorkspaceWorkerExecutor(async (ctx) => {
      activeCheckoutPath = ctx.checkoutPath;
      const liveMonitor = store.get(monitor.id, 'operator-1');
      assert.equal(liveMonitor.repairWorkspace?.state, 'active');
      assert.ok((liveMonitor.repairWorkspace?.diskBytes ?? 0) > 0);
      const activeWsId = liveMonitor.repairWorkspace!.workspaceId;
      assert.equal(git(ctx.checkoutPath, ['rev-parse', '--abbrev-ref', 'HEAD']), 'HEAD');
      assert.equal(
        await realpath(
          git(ctx.checkoutPath, ['rev-parse', '--path-format=absolute', '--git-common-dir']),
        ),
        await realpath(path.join(slotRepo, '.git')),
      );
      await assert.rejects(
        monitoring.pruneWorkspace(monitor.id, 'operator-1', undefined, {
          machine: 'wrong-machine',
        }),
        /belongs to machine macwork/i,
      );
      await assert.rejects(
        monitoring.pruneWorkspace(monitor.id, 'operator-1', undefined, { workspaceId: 'wrong-ws' }),
        /workspace identity mismatch/i,
      );
      await assert.rejects(
        monitoring.pruneWorkspace(monitor.id, 'operator-1', undefined, {
          machine: 'macwork',
          workspaceId: activeWsId,
        }),
        /while active repair/i,
      );
      verifiedActivePruneRefusal = true;
      await writeFile(path.join(ctx.checkoutPath, 'feature.txt'), 'v2-repaired-offslot\n', 'utf8');
      git(ctx.checkoutPath, ['add', 'feature.txt']);
      git(ctx.checkoutPath, ['commit', '-m', 'fix PR #99 review feedback']);
      return { summary: 'Committed detached-HEAD repair' };
    });

    let resolveDone!: () => void;
    let rejectDone!: (err: Error) => void;
    const donePromise = new Promise<void>((res, rej) => {
      resolveDone = res;
      rejectDone = rej;
    });
    const emit = (event: string, payload: unknown) => {
      const r = (payload as { run?: Run } | undefined)?.run;
      if (!r || (createdRunId && r.id !== createdRunId)) return;
      if (event === 'run.completed' || r.status === 'done') resolveDone();
      else if (r.status === 'failed' || r.status === 'blocked' || r.status === 'cancelled') {
        rejectDone(new Error(`Off-slot repair run ended as ${r.status}: ${r.error ?? 'unknown'}`));
      }
    };
    initRunEngine(emit);
    const created = await runWithPrincipalOwner({ ownerId: 'operator-1' }, () =>
      runCreate(
        {
          project: 'demo',
          flowType: 'pr-complete',
          ticketOrPr: 'owner/repo#99',
          runner: 'claude',
          model: 'opus',
          reviewWorkspaceTarget: { machine: 'macwork' },
          initialContext: queueParams.initialContext,
        },
        emit,
        {
          prWork: queueParams.prWork,
          afterCreateSync: (createdRun) => {
            if (queueParams.prWork) createdRun.prWork = structuredClone(queueParams.prWork);
          },
        },
      ),
    );
    createdRunId = created.run.id;
    assert.equal(created.run.slotId, null);
    assert.equal(created.run.reviewWorkspaceTarget?.machine, 'macwork');
    await store.updateRepair(monitor.id, 'operator-1', repair.id, {
      state: 'running',
      runId: createdRunId,
    });

    if (getRun(createdRunId)?.status !== 'done') await donePromise;
    assert.equal(verifiedActivePruneRefusal, true);
    const finishedRun = getRun(createdRunId)!;
    assert.equal(finishedRun.status, 'done');
    const pushedSha = finishedRun.steps.find((s) => s.name === PipelineSteps.MONITOR)?.outputs
      ?.pushedSha as string;
    assert.ok(pushedSha && pushedSha !== initialSha);
    assert.equal(git(bareRemote, ['rev-parse', 'refs/heads/feat/pr-99']), pushedSha);

    // 3) Atomic --force-with-lease rejects stale expectedRemoteHeadSha.
    await writeFile(path.join(activeCheckoutPath, 'feature.txt'), 'v3-stale\n', 'utf8');
    git(activeCheckoutPath, ['add', 'feature.txt']);
    git(activeCheckoutPath, ['commit', '-m', 'stale commit']);
    await assert.rejects(
      pushDetachedRepairHead({
        checkoutPath: activeCheckoutPath,
        headBranch: 'feat/pr-99',
        expectedRemoteHeadSha: initialSha,
      }),
      /refusing to overwrite concurrent commits/i,
    );

    await store.updateRepair(monitor.id, 'operator-1', repair.id, {
      state: 'finished',
      completedAt: NOW,
    });
    if (getRun(createdRunId)) deleteRun(createdRunId);
    createdRunId = undefined;

    const idleMon = store.get(monitor.id, 'operator-1');
    assert.equal(idleMon.repairWorkspace?.state, 'idle');
    assert.ok(
      (idleMon.repairWorkspace?.diskBytes ?? 0) > 0 && idleMon.repairWorkspace?.idleExpiresAt,
    );

    // 4) Merge cleanup via defaultReconcileDeps(monitoring) prunes worktree back to 0 MB idle.
    const mergedMon: PRMonitor = {
      ...idleMon,
      lifecycle: 'finished',
      observation: makeObservation({ state: 'merged', headSha: pushedSha }),
    };
    await reconcileMonitoredPRWithWorkGraph(mergedMon, idleMon.observation, {
      ...defaultReconcileDeps(monitoring),
      reconcileStackedChildren: () => {},
      advanceWorkGraphs: () => {},
    });
    const afterMerge = store.get(monitor.id, 'operator-1');
    assert.equal(afterMerge.repairWorkspace, undefined);
    assert.equal(existsSync(activeCheckoutPath), false);
    assert.equal(prMonitorZeroSlotSummary(afterMerge).workspaceFootprintLabel, '0 MB idle');

    // 5) Periodic/startup sweepWorkspaces clears expired idle worktrees in store + broadcasts PR_WATCH_UPDATED (deterministic clock).
    const ws2 = await materializeRepairWorktree({
      rootDir: repairRoot,
      repoPath: slotRepo,
      monitorId: monitor.id,
      machine: 'macwork',
      tier: 'tier-a',
      headBranch: 'feat/pr-99',
      skipFetch: true,
      now: () => new Date(NOW),
    });
    await monitoring.setRepairWorkspace(monitor.id, 'operator-1', { ...ws2, state: 'idle' });
    const broadcastsBefore = broadcasts.length;
    const sweepRes = await monitoring.sweepWorkspaces(Date.parse(ws2.idleExpiresAt!) + 1_000);
    assert.deepEqual(sweepRes.prunedWorkspaceIds, [ws2.workspaceId]);
    assert.equal(store.get(monitor.id, 'operator-1').repairWorkspace, undefined);
    assert.ok(broadcasts.length > broadcastsBefore);
    assert.equal((await listRepairWorkspacesOnDisk(repairRoot)).length, 0);
  } finally {
    setRepairWorkspaceWorkerExecutor(undefined);
    setRepairWorkspaceSourceRepoResolver(undefined);
    setRepairWorkspacePressureProvider(undefined);
    setActivePRMonitoringService(undefined);
    if (queuedItemId && getQueueSnapshot().some((i) => i.id === queuedItemId)) {
      await removeQueueItemInternalNow(queuedItemId, 'test-cleanup');
    }
    if (createdRunId && getRun(createdRunId)) {
      updateRun(createdRunId, { status: 'cancelled' });
      deleteRun(createdRunId);
    }
    if (prevRoot === undefined) delete process.env.FARMSLOT_ROOT;
    else process.env.FARMSLOT_ROOT = prevRoot;
    await rm(dir, { recursive: true, force: true });
  }
});

test('structured tier routing (no regex), tier-c full-slot enforcement, queue replacement on placement change, and per-node light repair cap', () => {
  const workspaceExecution: PRRepairWorkspaceExecutionProfile = {
    workspacePolicy: { kind: 'exact', machine: 'macwork' },
    models: [{ runner: 'claude', model: 'opus', effort: null, mode: 'warm' }],
    repairTier: 'tier-a',
  };
  const slotExecution: PRSlotExecutionProfile = {
    slotPolicy: { kind: 'exact', slotId: 'slot-1' },
    models: [{ runner: 'claude', model: 'opus', effort: null, mode: 'warm' }],
  };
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

  // No free-text regex routing without structured checkTierRules.
  assert.equal(
    classifyPRRepairTier([e2eIncident], { execution: workspaceExecution }).tier,
    'tier-a',
  );
  assert.equal(
    classifyPRRepairTier([lintIncident], {
      execution: workspaceExecution,
      guardrails: { allowTierB: true },
    }).tier,
    'tier-a',
  );

  // Structured checkTierRules route accurately (Tier B requires allowTierB: true).
  const rules = [
    { checkName: 'typecheck', tier: 'tier-b' as const },
    { checkName: 'ios-simulator-e2e', tier: 'tier-c' as const },
  ];
  assert.equal(
    classifyPRRepairTier([lintIncident], {
      execution: workspaceExecution,
      guardrails: { allowTierB: false, checkTierRules: rules },
    }).tier,
    'tier-a',
  );
  assert.equal(
    classifyPRRepairTier([lintIncident], {
      execution: workspaceExecution,
      guardrails: { allowTierB: true, checkTierRules: rules },
    }).tier,
    'tier-b',
  );
  const tierCRule = classifyPRRepairTier([e2eIncident], {
    execution: workspaceExecution,
    guardrails: { checkTierRules: rules },
  });
  assert.equal(tierCRule.tier, 'tier-c');
  assert.equal(tierCRule.requiresFullSlot, true);

  const tierAInstructions = buildTierRepairInstructions(
    { config: monitorConfig, incidents: [makeIncident()], observation: makeObservation() },
    ['inc-1'],
    'tier-a',
  );
  assert.match(tierAInstructions, /Do NOT run yarn install/i);
  assert.match(tierAInstructions, /HEAD:refs\/heads\/feat\/pr-42/);

  // Tier C + workspace execution is refused.
  const mon: PRMonitor = {
    id: 'mon-12',
    revision: 1,
    ownerId: 'operator-1',
    config: monitorConfig,
    lifecycle: 'active',
    createdAt: NOW,
    updatedAt: NOW,
    originatingRunIds: [],
    observation: makeObservation(),
    incidents: [e2eIncident],
  };
  const blockedTierC = planMonitorRepair(mon, undefined, Date.now(), { checkTierRules: rules });
  assert.equal(blockedTierC?.tier, 'tier-c');
  assert.equal(blockedTierC?.state, 'blocked');
  assert.match(
    monitorRepairRefusal(mon, blockedTierC!) ?? '',
    /Tier C repair requires full-slot placement/i,
  );
  assert.throws(
    () =>
      planMonitorRepair(mon, { project: 'demo', execution: workspaceExecution, tier: 'tier-c' }),
    /Tier C repair requires a full-slot execution profile/i,
  );
  assert.equal(
    filterRepairChoicesForTier(blockedTierC!, {
      choices: [
        { machine: 'macwork', runner: 'claude', model: 'opus', effort: null, mode: 'warm' },
      ],
      errors: [],
    }).choices.length,
    0,
  );

  // Escalating a queued workspace repair onto full-slot placement triggers queue replacement.
  const queuedWorkspaceItem: QueueItem = {
    id: 'q-1',
    flowType: 'pr-complete',
    project: 'demo',
    ticketOrPr: 'owner/repo#12',
    priority: 1,
    status: 'queued',
    createdAt: NOW,
    reviewWorkspaceTarget: { machine: 'macwork' },
    runner: 'claude',
    model: 'opus',
  };
  assert.equal(
    queuedRepairPlacementDiffers(queuedWorkspaceItem, [
      { slotId: 'slot-1', runner: 'claude', model: 'opus', effort: null, mode: 'warm' },
    ]),
    true,
  );
  assert.equal(
    queuedRepairPlacementDiffers(queuedWorkspaceItem, [
      { machine: 'macwork', runner: 'claude', model: 'opus', effort: null, mode: 'warm' },
    ]),
    false,
  );

  // Per-node activeLightRepairs cap: macpro active must NOT block macwork; macwork active DOES block macwork.
  const mkRunningMon = (id: string, machine: string): PRMonitor => ({
    ...mon,
    id,
    repairs: [
      {
        id: `rep-${id}`,
        mode: 'automatic',
        state: 'running',
        project: 'demo',
        execution: { ...workspaceExecution, workspacePolicy: { kind: 'exact', machine } },
        tier: 'tier-a',
        headSha: 'aaa',
        incidentIds: ['inc-1'],
        createdAt: NOW,
      },
    ],
  });
  const candidateRepair = {
    id: 'rep-new',
    mode: 'automatic' as const,
    state: 'pending' as const,
    project: 'demo',
    execution: workspaceExecution,
    tier: 'tier-a' as const,
    headSha: 'aaa',
    incidentIds: ['inc-1'],
    createdAt: NOW,
  };
  const wsChoice = [
    { machine: 'macwork', runner: 'claude', model: 'opus', effort: null, mode: 'warm' as const },
  ];
  assert.equal(
    checkLightRepairGuardrailsForChoices({
      monitors: [mkRunningMon('m1', 'macpro')],
      repair: candidateRepair,
      choices: wsChoice,
      pressure: healthyPressure('macwork'),
    }),
    undefined,
  );
  assert.match(
    checkLightRepairGuardrailsForChoices({
      monitors: [mkRunningMon('m2', 'macwork')],
      repair: candidateRepair,
      choices: wsChoice,
      pressure: healthyPressure('macwork'),
    }) ?? '',
    /concurrency cap reached on macwork/i,
  );

  // Fail-closed guardrail verdicts (count, disk, pressure, slot escalation).
  assert.equal(
    evaluateLightRepairAdmission({
      machine: 'macwork',
      tier: 'tier-a',
      activeLightRepairs: 0,
      retainedWorktreeCount: 2,
      retainedDiskBytes: 0,
      pressure: healthyPressure('macwork'),
    }).allowed,
    false,
  );
  assert.equal(
    evaluateLightRepairAdmission({
      machine: 'macwork',
      tier: 'tier-a',
      activeLightRepairs: 0,
      retainedWorktreeCount: 0,
      retainedDiskBytes: 600 * 1024 * 1024,
      pressure: healthyPressure('macwork'),
    }).allowed,
    false,
  );
  const rejected: PressureAdmissionRejected = {
    machine: 'macwork',
    outcome: 'rejected',
    state: 'sustained-critical',
    code: 'PRESSURE_SUSTAINED_CRITICAL',
    reason: 'RAM pressure critical',
    causes: [],
    overridable: true,
    evidence: makePressureEvidence('macwork'),
  };
  assert.equal(
    evaluateLightRepairAdmission({
      machine: 'macwork',
      tier: 'tier-a',
      activeLightRepairs: 0,
      retainedWorktreeCount: 0,
      retainedDiskBytes: 0,
      pressure: rejected,
    }).allowed,
    false,
  );
  assert.equal(classifyPRRepairTier([makeIncident()], { execution: slotExecution }).tier, 'tier-c');
});
