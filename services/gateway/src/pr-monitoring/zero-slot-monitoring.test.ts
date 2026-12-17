import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  NATIVE_WORKER_ENSURE,
  NATIVE_WORKER_READ,
  NATIVE_WORKER_SEND,
} from '@farmslot/agent-runtime/native';
import { decodeRequest } from '@farmslot/agent-runtime/native/ipc';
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
  type WorkGraphSnapshot,
} from '@farmslot/protocol';

import {
  addItem,
  getQueueSnapshot,
  removeQueueItemInternalNow,
} from '../backlog/dispatch-queue.js';
import { loadProjectConfig } from '../fleet/state.js';
import { pollDetachedCiWatchOnce } from '../machine-parking/detached-ci-watch.js';
import { runCreate } from '../methods/run/create.js';
import { assertReviewWorkspacePlacement } from '../review-workspaces/admission.js';
import { initRunEngine } from '../run-engine/orchestrator.js';
import { makeRun } from '../run-engine/test-fixtures.js';
import { deleteRun, getRun, updateRun } from '../runs/store.js';
import { runWithPrincipalOwner } from '../security/work-originator.js';
import { reconcileParentPrObservation } from '../work-graph/stack-restack-executor.js';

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
  resolveWorkspaceRepairExecution,
  setRepairWorkspacePressureProvider,
} from './repair-admission.js';
import {
  setRepairNativeRouter,
  setRepairPollIntervalMs,
  setRepairWorkspaceSourceRepoResolver,
} from './repair-pipeline.js';
import { classifyPRRepairTier, monitorRepairRefusal, planMonitorRepair } from './repair-plan.js';
import {
  listRepairWorkspacesOnDisk,
  materializeRepairWorktree,
  parseGitPushPorcelain,
  pushDetachedRepairHead,
  sweepRepairWorktrees,
  verifyRepairPushRemote,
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

test('guarded handoff enforces eligibility, active+accessible PR monitor, account verification, generation, confirmed slot release, and canonical cross-repo restack non-collision', async () => {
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
          ...makeRun({
            id: 'run-other-repo',
            project: 'demo',
            status: 'done',
            prNumber: 42,
            branch: 'feat/other-42',
          }),
          prPublications: pub('other-org/other-repo', 42),
        },
      ],
      [
        'run-other-child',
        {
          ...makeRun({
            id: 'run-other-child',
            project: 'demo',
            status: 'ci-watching',
            prNumber: 43,
            branch: 'feat/other-43',
          }),
          prPublications: pub('other-org/other-repo', 43),
        },
      ],
    ]);

    const currentObservation = makeObservation({
      headSha: '1111111111111111111111111111111111111111',
    });
    let observeFail: Error | undefined;
    const service = new PRMonitoringService(
      store,
      (_owner, gen) => gen === 2,
      () => {},
      async () => {
        if (observeFail) throw observeFail;
        return currentObservation;
      },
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
      verifyPrAccessible: (cfg: PRMonitorConfig, ownerId: string, gen?: number) =>
        service.verifyPRReadable(cfg, ownerId, gen),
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

    // 2) Refuses fabricated fallback account; slot stays untouched.
    let slotReleased = false;
    await assert.rejects(
      handoffRunToLongTermMonitoring(
        { runId: 'run-pr-1', ownerId: 'operator-1', ownerGeneration: 2 },
        { ...baseDeps, parkAndReleaseSlot: async () => ((slotReleased = true), true) },
      ),
      /No verified GitHub account available/i,
    );
    assert.equal(slotReleased, false);

    // 3) Blocker 7: refuses inaccessible PR (observationError) and stopped monitor BEFORE releasing slot.
    observeFail = new Error('GitHub 404 Not Found for owner/repo#42');
    await assert.rejects(
      handoffRunToLongTermMonitoring(
        { runId: 'run-pr-1', ownerId: 'operator-1', ownerGeneration: 2, account: acct },
        {
          ...baseDeps,
          verifyAccount: async () => {},
          parkAndReleaseSlot: async () => ((slotReleased = true), true),
        },
      ),
      /PR is not readable/i,
    );
    assert.equal(slotReleased, false);
    observeFail = undefined;

    await assert.rejects(
      handoffRunToLongTermMonitoring(
        { runId: 'run-pr-1', ownerId: 'operator-1', ownerGeneration: 2, account: acct },
        {
          ...baseDeps,
          verifyAccount: async () => {},
          subscribeMonitor: async (ownerId, cfg, origId, gen) => {
            const m = await service.subscribe(ownerId, cfg, origId, gen);
            return { ...m, lifecycle: 'stopped' };
          },
          parkAndReleaseSlot: async () => ((slotReleased = true), true),
        },
      ),
      /is stopped and cannot accept long-term handoff/i,
    );
    assert.equal(slotReleased, false);

    // 4) Fails closed when slot release returns false: run must NOT be marked done.
    await assert.rejects(
      handoffRunToLongTermMonitoring(
        { runId: 'run-pr-1', ownerId: 'operator-1', ownerGeneration: 2, account: acct },
        { ...baseDeps, verifyAccount: async () => {}, parkAndReleaseSlot: async () => false },
      ),
      /Slot release was not confirmed/i,
    );
    assert.equal(runs.get('run-pr-1')?.status, 'ci-watching');

    // 5) Succeeds with verified account, active+readable monitor, exact ownerGeneration=2, and confirmed slot release.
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

    // 6) Repo-scoped merge matching + canonical cross-repo restack non-collision in stack-restack-executor.
    const mergedMonitor: PRMonitor = {
      ...result.monitor,
      observation: makeObservation({
        state: 'merged',
        headSha: '2222222222222222222222222222222222222222',
      }),
    };
    const stackedEvents: Array<{ prKey?: string; repo?: string; merged: boolean }> = [];
    await reconcileMonitoredPRWithWorkGraph(mergedMonitor, currentObservation, {
      allRuns: () => [...runs.values()],
      updateRun: updateRunMap,
      persistRun: async () => {},
      resolveProjectRepo: async () => 'owner/repo',
      reconcileStackedChildren: (p) => {
        stackedEvents.push({ prKey: p.prKey, repo: p.repo, merged: p.merged });
      },
      advanceWorkGraphs: () => {},
    });
    assert.equal(runs.get('run-pr-1')?.prState, 'MERGED');
    assert.equal(runs.get('run-other-repo')?.prState, undefined);
    assert.equal(stackedEvents[0]?.prKey, 'github.com/owner/repo#42');
    assert.equal(stackedEvents[0]?.repo, 'owner/repo');

    // Direct stack-restack-executor check: merging owner/repo#42 must NOT restack other-org/other-repo#42's child.
    const otherRepoGraph: WorkGraphSnapshot = {
      graph: {
        id: 'wg-other-repo',
        version: 1,
        project: 'demo',
        title: 'Other repo stack',
        source: { kind: 'manual' },
        status: 'active',
        defaultFailurePolicy: 'isolate',
        scheduler: {},
        createdAt: NOW,
        updatedAt: NOW,
      },
      nodes: [
        {
          id: 'n-parent',
          graphId: 'wg-other-repo',
          kind: 'backlog',
          status: 'succeeded',
          latestRunId: 'run-other-repo',
          waitingOn: [],
          updatedAt: NOW,
        },
        {
          id: 'n-child',
          graphId: 'wg-other-repo',
          kind: 'backlog',
          status: 'running',
          latestRunId: 'run-other-child',
          waitingOn: [],
          updatedAt: NOW,
        },
      ],
      edges: [
        {
          id: 'e-stack',
          graphId: 'wg-other-repo',
          fromNodeId: 'n-parent',
          toNodeId: 'n-child',
          condition: { kind: 'published' },
          required: true,
          inheritBranchBase: true,
          status: 'satisfied',
          unlock: { kind: 'enqueue' },
          evidence: { prNumber: 42, headBranch: 'feat/other-42', observedAt: NOW },
        },
      ],
      gates: [],
      ledger: [],
    };
    let retargetCalls = 0;
    const restackRes = await reconcileParentPrObservation(
      {
        project: 'demo',
        prNumber: 42,
        prKey: 'github.com/owner/repo#42',
        repo: 'owner/repo',
        headBranch: 'feat/pr-1',
        merged: true,
      },
      {
        listSnapshots: () => [otherRepoGraph],
        allRuns: () => [...runs.values()],
        getRun: (id) => runs.get(id),
        updateRun: updateRunMap,
        persistRun: async () => {},
        retargetPr: async () => {
          retargetCalls += 1;
          return { base: 'main', result: 'retargeted to main' };
        },
        enqueueRestore: () => ({ id: 'q-restack' }),
        recordLedger: async () => {},
      },
    );
    assert.equal(restackRes.length, 0);
    assert.equal(retargetCalls, 0);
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

  const failedPoll = await pollDetachedCiWatchOnce({
    ...commonPollDeps,
    onLongTermMonitoringHandoff: async () => {
      throw new Error('transient network error');
    },
  });
  assert.equal(failedPoll.errors, 1);
  assert.equal(failedPoll.settled, 0);
  assert.equal(runs.get(parkedRun.id)?.detachedCiWatch, true);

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

test('real managed native launch canary: worker-launch validation, generation forwarding, turn-ack wait, host pipeline commit, host-bound --porcelain push, and stop/sweep/prune quiescence', async () => {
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
    await writeFile(
      path.join(dir, 'pool', 'remote-node.json'),
      JSON.stringify({ machine: 'remote-node', host: 'remote-node.example.local', slots: [] }),
      'utf8',
    );

    // Blocker 3: remote pool machine is refused for off-slot Tier A/B repair.
    await assert.rejects(
      inspectOffSlotPRRepairTarget(
        {
          project: 'demo',
          machine: 'remote-node',
          runner: 'claude',
          model: 'opus',
          tier: 'tier-a',
          rootDir: repairRoot,
        },
        'operator-1',
      ),
      /only supported on the gateway host \(local\)/i,
    );
    const remoteResolved = await resolveWorkspaceRepairExecution([
      {
        workspacePolicy: { kind: 'exact', machine: 'remote-node' },
        models: [{ runner: 'claude', model: 'opus', effort: null, mode: 'cold' }],
      },
    ]);
    assert.equal(remoteResolved.choices.length, 0);
    assert.match(remoteResolved.errors[0] ?? '', /requires the gateway host \(local\)/i);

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
    setRepairPollIntervalMs(10);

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
    assert.equal(admitted.executionNodeId, 'local');
    const queuedItem = addItem(queueParams, { kind: 'principal', principalId: 'operator-1' });
    queuedItemId = queuedItem.id;

    // Real managed native launch harness validating every frame via ipc.ts::decodeRequest + worker-launch.ts!
    const expectedGen = 'native-gen-42';
    let ensuredCheckout = '';
    let sentCommandId = '';
    let readCount = 0;
    let verifiedQuiescence = false;
    setRepairNativeRouter(async (owner, method, params) => {
      assert.equal(params.executionNodeId, 'local');
      // Run EVERY call through real ipc.ts::decodeRequest (which runs decodeNativeWorkerLaunch + validateNativeWorkerFilesystemPolicy + generation check)!
      const decoded = decodeRequest({
        method,
        owner,
        params,
        launch: params.launch,
        id: params.sessionId,
        generation: params.generation,
        leaseId: params.leaseId,
        commandId: params.commandId,
        text: params.text,
      });
      if (decoded.method === NATIVE_WORKER_ENSURE) {
        const fsPolicy = decoded.launch.filesystemPolicy!;
        assert.ok(fsPolicy.readOnlyRoots.length >= 1);
        assert.ok(fsPolicy.writableRoots.length === 1);
        ensuredCheckout = fsPolicy.writableRoots[0]!;
        return {
          session: {
            id: decoded.params.sessionId ?? (params.sessionId as string),
            generation: expectedGen,
            hostPid: process.pid,
            runner: 'claude',
            model: 'opus',
            cwd: ensuredCheckout,
            state: 'idle',
            createdAt: NOW,
            updatedAt: NOW,
          },
        };
      }
      if (decoded.method === NATIVE_WORKER_SEND) {
        assert.equal(decoded.generation, expectedGen);
        sentCommandId = decoded.commandId;
        assert.doesNotMatch(decoded.text, /git push origin HEAD/i);
        return { accepted: true };
      }
      if (decoded.method === NATIVE_WORKER_READ) {
        assert.equal(decoded.generation, expectedGen);
        readCount += 1;
        if (readCount === 1) {
          // Poll 1: session is still idle with no receipt yet -> awaitNativeRepairWorker MUST keep waiting!
          // Also verify Blocker 4 quiescence while repair is live (stop, prune, and sweep ALL refuse!).
          const liveMon = store.get(monitor.id, 'operator-1');
          assert.equal(liveMon.repairWorkspace?.state, 'active');
          assert.equal(git(ensuredCheckout, ['rev-parse', '--abbrev-ref', 'HEAD']), 'HEAD');
          assert.equal(
            await realpath(
              git(ensuredCheckout, ['rev-parse', '--path-format=absolute', '--git-common-dir']),
            ),
            await realpath(path.join(slotRepo, '.git')),
          );
          await assert.rejects(
            monitoring.lifecycle(monitor.id, 'operator-1', liveMon.revision, 'stopped'),
            /Cannot stop PR monitoring while/i,
          );
          await assert.rejects(
            monitoring.pruneWorkspace(monitor.id, 'operator-1', undefined, {
              machine: 'macwork',
              workspaceId: liveMon.repairWorkspace!.workspaceId,
            }),
            /Cannot prune repair workspace/i,
          );
          const sweepWhileActive = await sweepRepairWorktrees({
            rootDir: repairRoot,
            monitors: [{ ...liveMon, lifecycle: 'stopped' }],
            runs: createdRunId && getRun(createdRunId) ? [getRun(createdRunId)!] : [],
            now: Date.now() + 3_600_000,
          });
          assert.equal(sweepWhileActive.prunedWorkspaceIds.length, 0);
          assert.equal(existsSync(ensuredCheckout), true);
          verifiedQuiescence = true;
          // Sandboxed worker edits file ONLY (no git commit / no git push!).
          await writeFile(
            path.join(ensuredCheckout, 'feature.txt'),
            'v2-sandboxed-native-edit\n',
            'utf8',
          );
          return {
            session: {
              id: decoded.id,
              generation: expectedGen,
              hostPid: process.pid,
              runner: 'claude',
              model: 'opus',
              cwd: ensuredCheckout,
              state: 'idle',
              createdAt: NOW,
              updatedAt: NOW,
            },
            events: [],
            cursor: 0,
            hasMore: false,
            commands: [],
            pendingRequests: [],
          };
        }
        // Poll 2: command completed receipt delivered!
        return {
          session: {
            id: decoded.id,
            generation: expectedGen,
            hostPid: process.pid,
            runner: 'claude',
            model: 'opus',
            cwd: ensuredCheckout,
            state: 'idle',
            createdAt: NOW,
            updatedAt: NOW,
          },
          events: [],
          cursor: 1,
          hasMore: false,
          commands: [
            {
              generation: expectedGen,
              commandId: sentCommandId,
              state: 'completed',
              submitted: true,
              accepted: true,
              outcome: 'completed',
            },
          ],
          pendingRequests: [],
        };
      }
      throw new Error(`Unexpected native method: ${method}`);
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
    await store.updateRepair(monitor.id, 'operator-1', repair.id, {
      state: 'running',
      runId: createdRunId,
    });

    if (getRun(createdRunId)?.status !== 'done') await donePromise;
    assert.equal(verifiedQuiescence, true);
    assert.ok(readCount >= 2, 'must wait past premature idle poll until command receipt completes');
    const finishedRun = getRun(createdRunId)!;
    const monitorOut = finishedRun.steps.find((s) => s.name === PipelineSteps.MONITOR)?.outputs;
    assert.equal(monitorOut?.committedByPipeline, true);
    const pushedSha = monitorOut?.pushedSha as string;
    assert.ok(pushedSha && pushedSha !== initialSha);
    assert.equal(git(bareRemote, ['rev-parse', 'refs/heads/feat/pr-99']), pushedSha);
    assert.equal(git(bareRemote, ['show', `${pushedSha}:feature.txt`]), 'v2-sandboxed-native-edit');

    // Blocker 5: --porcelain rejection on stale lease + push remote host/repo mismatch refusal!
    assert.equal(
      parseGitPushPorcelain(
        'To remote\n+\tHEAD:refs/heads/feat/pr-99\tforced\nDone',
        'refs/heads/feat/pr-99',
      )?.flag,
      '+',
    );
    assert.equal(
      parseGitPushPorcelain(
        'To remote\n!\tHEAD:refs/heads/feat/pr-99\t[rejected] (stale info)\nDone',
        'refs/heads/feat/pr-99',
      )?.flag,
      '!',
    );
    await writeFile(path.join(ensuredCheckout, 'feature.txt'), 'v3-stale\n', 'utf8');
    git(ensuredCheckout, ['add', 'feature.txt']);
    git(ensuredCheckout, ['commit', '-m', 'stale commit']);
    await assert.rejects(
      pushDetachedRepairHead({
        checkoutPath: ensuredCheckout,
        headBranch: 'feat/pr-99',
        expectedRemoteHeadSha: initialSha,
      }),
      /rejected push/i,
    );
    // Point push URL to wrong host while keeping fetch URL untouched -> verifyRepairPushRemote MUST refuse!
    git(ensuredCheckout, [
      'remote',
      'set-url',
      '--push',
      'origin',
      'https://evil.example.com/owner/repo.git',
    ]);
    await assert.rejects(
      verifyRepairPushRemote({
        checkoutPath: ensuredCheckout,
        expectedHost: 'github.com',
        expectedRepo: 'owner/repo',
      }),
      /targets evil\.example\.com\/owner\/repo, expected github\.com\/owner\/repo/i,
    );
    await assert.rejects(
      pushDetachedRepairHead({
        checkoutPath: ensuredCheckout,
        headBranch: 'feat/pr-99',
        expectedHost: 'github.com',
        expectedRepo: 'owner/repo',
        credentialToken: 'secret-tok',
      }),
      /targets evil\.example\.com\/owner\/repo/i,
    );
    git(ensuredCheckout, ['remote', 'set-url', '--push', 'origin', bareRemote]);

    await store.updateRepair(monitor.id, 'operator-1', repair.id, {
      state: 'finished',
      completedAt: NOW,
    });
    if (getRun(createdRunId)) deleteRun(createdRunId);
    createdRunId = undefined;

    // Merge cleanup returns footprint to 0 MB idle; periodic sweep uses lightweight metadata.
    const idleMon = store.get(monitor.id, 'operator-1');
    assert.equal(idleMon.repairWorkspace?.state, 'idle');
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
    assert.equal(existsSync(ensuredCheckout), false);
    assert.equal(prMonitorZeroSlotSummary(afterMerge).workspaceFootprintLabel, '0 MB idle');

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
    assert.equal((await listRepairWorkspacesOnDisk(repairRoot, { measureBytes: false })).length, 0);
  } finally {
    setRepairNativeRouter(undefined);
    setRepairPollIntervalMs(undefined);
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

test('Blocker 6 real loadProjectConfig prRepair decoding -> tier planner + structured routing, tier-c full-slot enforcement, queue replacement, and per-node cap', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'farmslot-pr-repair-cfg-'));
  const prevRoot = process.env.FARMSLOT_ROOT;
  try {
    process.env.FARMSLOT_ROOT = dir;
    await mkdir(path.join(dir, 'projects', 'demo-tier-cfg'), { recursive: true });
    await mkdir(path.join(dir, 'scripts'), { recursive: true });
    await mkdir(path.join(dir, 'services', 'gateway'), { recursive: true });
    await writeFile(path.join(dir, 'CLAUDE.md'), '# test\n', 'utf8');
    await writeFile(path.join(dir, 'scripts', 'dev.sh'), '#!/bin/sh\n', 'utf8');
    await writeFile(
      path.join(dir, 'services', 'gateway', 'package.json'),
      '{"name":"test"}\n',
      'utf8',
    );
    await writeFile(
      path.join(dir, 'projects', 'demo-tier-cfg', 'project.json'),
      JSON.stringify({
        name: 'demo-tier-cfg',
        repo_url: 'https://github.com/owner/repo.git',
        default_branch: 'main',
        ci: { repo: 'owner/repo', watch_checks: [], check_groups: [], bot_patterns: [] },
        prRepair: {
          allowTierB: true,
          maxConcurrentLightRepairs: 2,
          checkTierRules: [
            { checkName: 'typecheck', tier: 'tier-b' },
            { checkName: 'ios-simulator-e2e', tier: 'tier-c' },
          ],
        },
      }),
      'utf8',
    );

    // Real disk -> loadProjectConfig (zero manual guardrail injection)!
    const loadedProject = await loadProjectConfig('demo-tier-cfg');
    assert.equal(loadedProject?.prRepair?.allowTierB, true);
    assert.equal(loadedProject?.prRepair?.maxConcurrentLightRepairs, 2);
    assert.equal(loadedProject?.prRepair?.checkTierRules?.length, 2);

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
      project: 'demo-tier-cfg',
      policy,
      pollIntervalMs: 300_000,
      watchedChecks: [],
      automaticAttemptLimit: 2,
      cooldownMs: 300_000,
    };
    assertPRMonitorConfig(monitorConfig);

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

    // Feed decoded project.prRepair straight into real PRMonitoringService -> PRMonitorStore.ensureRepair!
    const store = await PRMonitorStore.load(path.join(dir, 'monitors.json'));
    const svc = new PRMonitoringService(
      store,
      () => true,
      () => {},
      async () => makeObservation({ signals: [lintIncident.signal] }),
    );
    const monB = await svc.subscribe('operator-1', monitorConfig);
    const loadedGuardrails = (await loadProjectConfig('demo-tier-cfg'))?.prRepair;
    const plannedB = await store.ensureRepair(
      monB.id,
      'operator-1',
      undefined,
      undefined,
      loadedGuardrails,
    );
    assert.equal(plannedB?.tier, 'tier-b');

    // No free-text regex routing without rules.
    assert.equal(
      classifyPRRepairTier([e2eIncident], { execution: workspaceExecution }).tier,
      'tier-a',
    );

    // Tier A prompt instructs worker NOT to run git commit/push.
    const tierAInstructions = buildTierRepairInstructions(
      { config: monitorConfig, incidents: [makeIncident()], observation: makeObservation() },
      ['inc-1'],
      'tier-a',
    );
    assert.match(tierAInstructions, /Do NOT run yarn install/i);
    assert.match(tierAInstructions, /git commit, or git push/i);

    // Tier C from loaded project config refuses workspace placement.
    const monC: PRMonitor = {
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
    const blockedTierC = planMonitorRepair(monC, undefined, Date.now(), loadedGuardrails);
    assert.equal(blockedTierC?.tier, 'tier-c');
    assert.equal(blockedTierC?.state, 'blocked');
    assert.match(
      monitorRepairRefusal(monC, blockedTierC!) ?? '',
      /Tier C repair requires full-slot placement/i,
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
      project: 'demo-tier-cfg',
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

    // Per-node activeLightRepairs cap + fail-closed guardrails.
    const mkRunningMon = (id: string, machine: string): PRMonitor => ({
      ...monC,
      id,
      repairs: [
        {
          id: `rep-${id}`,
          mode: 'automatic',
          state: 'running',
          project: 'demo-tier-cfg',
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
      project: 'demo-tier-cfg',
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
    assert.equal(
      classifyPRRepairTier([makeIncident()], { execution: slotExecution }).tier,
      'tier-c',
    );
  } finally {
    if (prevRoot === undefined) delete process.env.FARMSLOT_ROOT;
    else process.env.FARMSLOT_ROOT = prevRoot;
    await rm(dir, { recursive: true, force: true });
  }
});
