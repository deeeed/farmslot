import assert from 'node:assert/strict';
import { mock, test } from 'node:test';
import * as promiseTimers from 'node:timers/promises';

import {
  NATIVE_WORKER_CANCEL,
  NATIVE_WORKER_ENSURE,
  NATIVE_WORKER_READ,
  NATIVE_WORKER_RESUME,
  NATIVE_WORKER_SEND,
  NATIVE_WORKER_STATE,
  NATIVE_WORKER_TRANSFER,
  type NativeWorkerLaunch,
} from '@farmslot/agent-runtime/native';
import {
  NATIVE_HOST_REPLY_UNKNOWN,
  NATIVE_SOURCE_UNAVAILABLE,
} from '@farmslot/agent-runtime/native/host-unavailable';
import { nativeWorkerLaunchDigest } from '@farmslot/agent-runtime/native/worker-launch';
import {
  type AgentContext,
  Methods,
  type NativeSessionInfo,
  type NativeSessionSendResult,
  type NativeWorkerSessionBinding,
  type Run,
} from '@farmslot/protocol';
import type { RawPoolJson } from '@farmslot/slot-config';

import { NodeRpcTimeoutError } from '../../fleet/node-rpc.js';
import { makeRun } from '../../methods/run/test-fixtures.js';

await import('../../runtime/mock-pty.test-support.js');

mock.module('node:timers/promises', {
  namedExports: {
    ...promiseTimers,
    setTimeout: () => Promise.resolve(),
  },
});

const config = await import('../../core/config.js');
const configuredPool = {
  machine: 'host',
  os: 'macos',
  host: 'localhost',
  project: 'demo',
  platform: 'test',
  ssh_user: 'fixture',
  slots: [],
  codex_path: '/configured/codex',
  env: {
    MM_HARNESS_PACKAGE_ROOT: '/providers/pinned',
    MM_HARNESS_BIN: '/providers/pinned/bin/mm-harness',
    OTHER_PACKAGE_ROOT: '/unrelated/provider',
  },
} satisfies RawPoolJson;
mock.module('../../core/config.js', {
  namedExports: { ...config, loadMachinePool: async () => configuredPool },
});

const core = await import('../../core/index.js');
mock.module('../../core/index.js', {
  namedExports: {
    ...core,
    isLocal: () => true,
    readSlotField: async () => {
      throw new Error('No slot exists in workspace tests');
    },
    loadSlotVars: async () => {
      throw new Error('No slot exists in workspace tests');
    },
  },
});

type Call = { method: string; params: Record<string, unknown> };
const runs = new Map<string, Run>();
let calls: Call[] = [];
let host: NativeSessionInfo | undefined;
let commands = new Map<string, NativeSessionSendResult>();
let faultOnceMethod: string | undefined;
let faultOnceError: Error | undefined;
let resumeStartingReadsRemaining = 0;
let passiveReadDown = false;
let transferRefusal: string | undefined;
let cancelResultOverride: Record<string, unknown> | undefined;
let raceResumeState: 'idle' | 'pending-commit' | 'committed-before-retry' = 'idle';

const contexts = await import('../../agents/contexts.js');
mock.module('../../agents/contexts.js', {
  namedExports: {
    ...contexts,
    upsertAgentContext: async (
      runId: string,
      role: AgentContext['role'],
      patch: Partial<AgentContext>,
      options: {
        resolvePatch?: (existing: AgentContext | undefined) => Partial<AgentContext> | null;
      } = {},
    ) => {
      const target = runs.get(runId);
      assert.ok(target, `missing run ${runId}`);
      const existing = target.agentContexts?.find((context) => context.id === patch.id);
      const resolved = options.resolvePatch ? options.resolvePatch(existing) : patch;
      if (!resolved) return null;
      const context: AgentContext = {
        label: 'Review',
        status: 'working',
        ...existing,
        ...resolved,
        id: patch.id!,
        runId: target.id,
        role,
        slotId: null,
      };
      target.agentContexts = [
        ...(target.agentContexts ?? []).filter((item) => item.id !== context.id),
        context,
      ];
      return context;
    },
  },
});

const store = await import('../../runs/store.js');
mock.module('../../runs/store.js', {
  namedExports: {
    ...store,
    getRun: (id: string) => runs.get(id),
    getRunWithArchived: async (id: string) => runs.get(id),
    getAllRuns: () => [...runs.values()],
    getAllRunsWithArchived: async () => [...runs.values()],
    updateRun: (id: string, patch: Partial<Run>) => {
      const target = runs.get(id)!;
      return Object.assign(target, patch);
    },
    persistRunNow: async () => {},
  },
});

const ownership = await import('../../security/native-worker-owner.js');
mock.module('../../security/native-worker-owner.js', {
  namedExports: {
    ...ownership,
    assertNativeRunOwner: (value: Run) => {
      assert.equal(value.nativeOwnerPrincipalId, 'owner');
    },
  },
});

const launchCommands = await import('../launch-command.js');
mock.module('../launch-command.js', {
  namedExports: {
    ...launchCommands,
    machineRunnerPath: () => 'codex',
    taskRecipeTrustEnvironment: () => ({ set: {}, unset: [] }),
  },
});

const registry = await import('../registry.js');
mock.module('../registry.js', { namedExports: { ...registry, runnerSupportsEffort: () => true } });
const manager = await import('./manager.js');
mock.module('./manager.js', { namedExports: { ...manager, validateNativeRunner: () => {} } });

const nativeNode = await import('./node.js');
mock.module('./node.js', {
  namedExports: {
    ...nativeNode,
    routeNativeExecution: async (
      owner: string,
      method: string,
      params: Record<string, unknown>,
    ) => {
      assert.equal(owner, 'owner');
      calls.push({ method, params: structuredClone(params) });
      let result: unknown;
      if (method === NATIVE_WORKER_STATE) result = { stateDirectory: '/native-state/session' };
      else if (method === NATIVE_WORKER_ENSURE) {
        const launch = params.launch as Parameters<typeof nativeWorkerLaunchDigest>[0];
        host = {
          ...(host ?? {
            hostPid: 1,
            processPid: 2,
            ownerPrincipalId: 'owner',
            executionNodeId: 'local',
            workerManaged: true,
            executable: 'codex',
            version: '0.154.0',
            mode: 'default',
            accountMode: 'native',
            accountContextId: 'account',
            capabilities: {
              modes: ['default'],
              streaming: true,
              tools: true,
              approvals: false,
              questions: false,
              interrupt: true,
              resume: true,
            },
            updatedAt: '2026-12-09T00:00:00Z',
          }),
          id: String(params.sessionId),
          runner: String(params.runner),
          model: String(params.model),
          cwd: String(params.cwd),
          workerLeaseId: launch.leaseId,
          generation: 'fresh-gen-1',
          state: 'idle',
          processStopped: false,
          nativeSessionId: 'fresh-conversation',
          workerLaunchDigest: nativeWorkerLaunchDigest(launch),
        };
        result = { session: structuredClone(host) };
      } else if (method === NATIVE_WORKER_CANCEL) {
        if (cancelResultOverride) {
          result = structuredClone(cancelResultOverride);
        } else if (!host) {
          if (params.generation !== undefined) {
            throw new Error('Known native worker session is unavailable; stop cannot be confirmed');
          }
          result = {
            cancelled: true,
            sessionId: params.sessionId,
            leaseId: params.leaseId,
          };
        } else {
          if (params.sourceLeaseId && host.workerLeaseId === params.sourceLeaseId) {
            host = { ...host, workerLeaseId: String(params.leaseId) };
          }
          host = { ...host, state: 'closed', processStopped: true };
          result = {
            cancelled: true,
            sessionId: params.sessionId,
            leaseId: params.leaseId,
            generation: host.generation,
            session: structuredClone(host),
          };
        }
      } else if (method === NATIVE_WORKER_TRANSFER) {
        passiveReadDown = false;
        if (transferRefusal) throw new Error(transferRefusal);
        assert.ok(host);
        assert.equal(params.sessionId, host.id);
        assert.equal(params.generation, host.generation);
        assert.equal(host.processStopped, true);
        const launch = params.launch as Parameters<typeof nativeWorkerLaunchDigest>[0];
        if (host.workerLeaseId !== launch.leaseId) {
          assert.equal(params.leaseId, host.workerLeaseId);
          assert.ok(params.previousFilesystemPolicy);
          if (host.workerLaunchDigest) {
            const prevPolicy = params.previousFilesystemPolicy as NonNullable<
              typeof launch.filesystemPolicy
            >;
            if (
              nativeWorkerLaunchDigest({ ...launch, filesystemPolicy: prevPolicy }) !==
              host.workerLaunchDigest
            ) {
              throw new Error(
                'Native worker handoff must preserve generation and launch configuration',
              );
            }
          }
          host = {
            ...host,
            workerLeaseId: launch.leaseId,
            workerLaunchDigest: nativeWorkerLaunchDigest(launch),
          };
        }
        result = { session: structuredClone(host) };
      } else if (method === NATIVE_WORKER_RESUME) {
        passiveReadDown = false;
        assert.ok(host);
        assert.equal(params.resumeSessionId, host.nativeSessionId);
        assert.equal(params.leaseId, host.workerLeaseId);
        const launch = params.launch as Parameters<typeof nativeWorkerLaunchDigest>[0];
        if (raceResumeState === 'pending-commit') {
          // Simulate lost reply while original request is still in startup probes (host still at gen-1).
          raceResumeState = 'committed-before-retry';
          throw new NodeRpcTimeoutError('local', 1);
        }
        if (raceResumeState === 'committed-before-retry') {
          // Original request commits right before the retry reaches the host!
          raceResumeState = 'idle';
          host = {
            ...host,
            generation: 'gen-2',
            state: 'idle',
            processStopped: false,
            workerLaunchDigest: nativeWorkerLaunchDigest(launch),
          };
          throw new Error('Native worker generation or task lease changed');
        }
        if (params.generation !== host.generation)
          throw new Error('Native worker generation or task lease changed');
        assert.equal(host.processStopped, true);
        host = {
          ...host,
          generation: 'gen-2',
          state: resumeStartingReadsRemaining > 0 ? 'starting' : 'idle',
          processStopped: false,
          workerLaunchDigest: nativeWorkerLaunchDigest(launch),
        };
        result = { session: structuredClone(host) };
      } else if (method === NATIVE_WORKER_READ || method === Methods.NATIVE_SESSION_READ) {
        if (passiveReadDown) {
          throw Object.assign(new Error('Native host unavailable'), {
            code: NATIVE_SOURCE_UNAVAILABLE,
          });
        }
        if (!host) {
          throw Object.assign(new Error('Native session not found for this principal'), {
            code: 'NOT_FOUND',
          });
        }
        if (host.state === 'starting' && resumeStartingReadsRemaining > 0) {
          resumeStartingReadsRemaining -= 1;
          if (resumeStartingReadsRemaining === 0) {
            host = { ...host, state: 'idle' };
          }
        }
        result = {
          session: structuredClone(host),
          commands: [...commands.values()],
          events: [],
          cursor: 0,
          hasMore: false,
          pendingRequests: [],
        };
      } else if (method === NATIVE_WORKER_SEND) {
        assert.ok(host);
        assert.notEqual(
          host.state,
          'starting',
          'must not send input while resumed worker is starting',
        );
        const commandId = String(params.commandId);
        if (!commands.has(commandId)) {
          commands.set(commandId, {
            commandId,
            accepted: true,
            submitted: true,
            state: 'accepted',
          });
        }
        result = commands.get(commandId);
      } else {
        throw new Error(`Unexpected native method: ${method}`);
      }
      if (faultOnceMethod === method) {
        faultOnceMethod = undefined;
        const custom = faultOnceError;
        faultOnceError = undefined;
        throw custom ?? new NodeRpcTimeoutError('local', 1);
      }
      return result;
    },
  },
});

const { bindWorkspaceReviewResult } = await import('../../review-workspaces/continuity.js');
const { reviewWorkspaceCommandEnvOptions } = await import('../../review-workspaces/skills.js');
const { resolveProjectCommandEnv } = await import('../../core/project-env.js');
const { providerMachineEnvironment } = await import('../../host-services/provider-roots.js');
const { launchReviewWorkspaceWorker } = await import('./review-workspace.js');

const project = {
  name: 'demo',
  task_dir: 'tasks',
  runtime_dir: '.agent',
  default_branch: 'main',
};

function digestForTask(taskPath: string, leaseId: string): string {
  const environment = resolveProjectCommandEnv(
    project,
    reviewWorkspaceCommandEnvOptions({
      workspaceId: 'ws-1',
      machine: 'host',
      executionNodeId: 'local',
      checkoutPath: '/owned/runs/ws-1/source',
      taskPath,
      artifactPath: `${taskPath}/artifacts`,
      retainedAt: '2026-12-09T00:00:00Z',
    }),
  );
  return nativeWorkerLaunchDigest({
    leaseId,
    executable: 'codex',
    safetyTier: 'sandboxed',
    effort: 'high',
    reviewerEnvironmentKeys: registry.reviewerLaunchEnvironmentKeys(
      'codex',
      'gpt-6.2-sol',
      environment.set,
    ),
    environment,
    filesystemPolicy: {
      readOnlyRoots: ['/owned/runs/ws-1/source'],
      writableRoots: [taskPath, `${taskPath}/artifacts`],
    },
  });
}

function setupWarmFixture(
  options: {
    intermediateUncleanHandoff?: boolean;
    hostCommittedIntermediateTransfer?: boolean;
  } = {},
) {
  runs.clear();
  calls = [];
  commands = new Map();
  faultOnceMethod = undefined;
  faultOnceError = undefined;
  resumeStartingReadsRemaining = 0;
  passiveReadDown = false;
  transferRefusal = undefined;
  cancelResultOverride = undefined;
  raceResumeState = 'idle';
  const sessionId = '10000000-0000-4000-8000-000000000001';
  const lease1 = '20000000-0000-4000-8000-000000000001';
  const leaseInterrupted = '20000000-0000-4000-8000-000000000002';
  const priorBinding: NativeWorkerSessionBinding = {
    sessionId,
    leaseId: lease1,
    commandId: '30000000-0000-4000-8000-000000000001',
    generation: 'gen-1',
    executionNodeId: 'local',
    ownerPrincipalId: 'owner',
    safetyTier: 'sandboxed',
    effort: 'high',
    stateDirectory: '/native-state/session',
    closedAt: '2026-11-18T00:00:02Z',
    ...(options.intermediateUncleanHandoff ? { releasedAt: '2026-11-18T00:01:00Z' } : {}),
  };
  const priorRun: Run = {
    ...makeRun({
      id: 'run-1',
      flowType: 'review-pr',
      project: 'demo',
      ticketOrPr: 'example/app#42',
      status: 'done',
      slotId: null,
      metrics: {
        nudgeCount: 0,
        runner: 'codex',
        model: 'gpt-6.2-sol',
        runnerSessionId: 'saved-conversation',
        runnerSessionPath: null,
      },
    }),
    transport: 'native',
    effort: 'high',
    createdByPrincipalId: 'owner',
    nativeOwnerPrincipalId: 'owner',
    reviewWorkspaceTarget: { machine: 'host' },
    reviewWorkspace: {
      workspaceId: 'ws-1',
      machine: 'host',
      executionNodeId: 'local',
      checkoutPath: '/owned/runs/ws-1/source',
      taskPath: '/owned/runs/ws-1/task',
      artifactPath: '/owned/runs/ws-1/task/artifacts',
      retainedAt: '2026-11-18T00:00:00Z',
      retainedUntil: '2099-01-01T00:00:00Z',
      executionStoppedAt: '2026-11-18T00:00:02Z',
      ...(options.intermediateUncleanHandoff
        ? { transferredTo: { runId: 'run-interrupted', generation: 0 } }
        : {}),
    },
    agentContexts: [
      {
        id: 'review',
        runId: 'run-1',
        role: 'review',
        label: 'Review',
        slotId: null,
        status: 'complete',
        reviewId: 'lineage-1',
        runner: 'codex',
        model: 'gpt-6.2-sol',
        effort: 'high',
        runnerSessionId: 'saved-conversation',
        nativeSession: priorBinding,
      },
    ],
  };
  runs.set(priorRun.id, priorRun);

  let sourceRunId = priorRun.id;
  let activeHostLease = lease1;
  if (options.intermediateUncleanHandoff) {
    sourceRunId = 'run-interrupted';
    activeHostLease = leaseInterrupted;
    const interruptedRun: Run = {
      ...priorRun,
      id: 'run-interrupted',
      status: 'cancelled',
      reviewResult: undefined,
      reviewWorkspace: {
        ...priorRun.reviewWorkspace!,
        taskPath: '/owned/runs/ws-1/tasks/run-interrupted',
        artifactPath: '/owned/runs/ws-1/tasks/run-interrupted/artifacts',
        transferredTo: undefined,
        continuedFrom: {
          runId: 'run-1',
          headSha: 'a'.repeat(40),
          baseSha: '0'.repeat(40),
          taskPath: '/owned/runs/ws-1/task',
        },
        executionStoppedAt: '2026-11-18T00:02:00Z',
      },
      repeatReviewContext: {
        version: 1,
        chainId: 'chain-1',
        generation: 1,
        priorRunId: 'run-1',
        priorFamilyId: 'family-1',
        repository: 'example/app',
        prNumber: 42,
        priorReviewedHeadSha: 'a'.repeat(40),
        currentHeadSha: 'b'.repeat(40),
        verdict: 'APPROVE',
        unresolvedFindings: [],
        artifactRefs: [],
        farmslotEvidenceRefs: [],
        mode: 'warm',
        validationDepth: 'static-code',
        session: {
          mode: 'warm',
          continuity: 'resumed',
          reviewId: 'lineage-1',
          priorRunId: 'run-1',
          priorSessionId: 'saved-conversation',
          effort: 'high',
        },
      },
      agentContexts: [
        {
          ...priorRun.agentContexts![0],
          runId: 'run-interrupted',
          status: 'failed',
          nativeSession: {
            ...priorBinding,
            leaseId: leaseInterrupted,
            handoffFrom: { runId: 'run-1', contextId: 'review', leaseId: lease1 },
            handoffCompletedAt: undefined,
            releasedAt: undefined,
            closedAt: '2026-11-18T00:02:00Z',
          },
        },
      ],
    };
    runs.set(interruptedRun.id, interruptedRun);
  }

  const warmRun: Run = {
    ...makeRun({
      id: 'run-2',
      flowType: 'review-pr',
      project: 'demo',
      ticketOrPr: 'example/app#42',
      status: 'dispatching',
      slotId: null,
      metrics: {
        nudgeCount: 0,
        runner: 'codex',
        model: 'gpt-6.2-sol',
        runnerSessionId: null,
        runnerSessionPath: null,
      },
    }),
    transport: 'native',
    reviewMode: 'warm',
    effort: 'high',
    createdByPrincipalId: 'owner',
    nativeOwnerPrincipalId: 'owner',
    reviewWorkspaceTarget: { machine: 'host' },
    reviewWorkspace: {
      workspaceId: 'ws-1',
      machine: 'host',
      executionNodeId: 'local',
      checkoutPath: '/owned/runs/ws-1/source',
      taskPath: '/owned/runs/ws-1/tasks/run-2',
      artifactPath: '/owned/runs/ws-1/tasks/run-2/artifacts',
      continuedFrom: {
        runId: sourceRunId,
        headSha: 'a'.repeat(40),
        baseSha: '0'.repeat(40),
        taskPath:
          sourceRunId === 'run-1'
            ? '/owned/runs/ws-1/task'
            : '/owned/runs/ws-1/tasks/run-interrupted',
      },
    },
    reviewWorkspaceSubject: {
      repository: 'example/app',
      repositoryUrl: 'https://example.invalid/app.git',
      baseSha: 'a'.repeat(40),
      headSha: 'b'.repeat(40),
      branch: 'feature',
      title: 'Fixture',
      body: '',
      capturedAt: '2026-11-18T00:05:00Z',
    },
    repeatReviewContext: {
      version: 1,
      chainId: 'chain-1',
      generation: 2,
      priorRunId: 'run-1',
      priorFamilyId: 'family-1',
      repository: 'example/app',
      prNumber: 42,
      priorReviewedHeadSha: 'a'.repeat(40),
      currentHeadSha: 'b'.repeat(40),
      verdict: 'APPROVE',
      unresolvedFindings: [],
      artifactRefs: [],
      farmslotEvidenceRefs: [],
      mode: 'warm',
      validationDepth: 'static-code',
      session: {
        mode: 'warm',
        continuity: 'resumed',
        reviewId: 'lineage-1',
        repository: 'example/app',
        prNumber: 42,
        lastReviewedHeadSha: 'a'.repeat(40),
        priorRunId: sourceRunId,
        priorSessionId: 'saved-conversation',
        sessionId: 'saved-conversation',
        effort: 'high',
      },
    },
    agentContexts: [],
  };
  runs.set(warmRun.id, warmRun);

  host = {
    id: sessionId,
    generation: 'gen-1',
    hostPid: 1,
    processPid: 2,
    ownerPrincipalId: 'owner',
    executionNodeId: 'local',
    workerLeaseId: activeHostLease,
    workerManaged: true,
    workerLaunchDigest: digestForTask(
      options.hostCommittedIntermediateTransfer
        ? '/owned/runs/ws-1/tasks/run-interrupted'
        : '/owned/runs/ws-1/task',
      activeHostLease,
    ),
    nativeSessionId: 'saved-conversation',
    runner: 'codex',
    cwd: '/owned/runs/ws-1/source',
    executable: 'codex',
    version: '0.154.0',
    mode: 'default',
    accountMode: 'native',
    accountContextId: 'account',
    capabilities: {
      modes: ['default'],
      streaming: true,
      tools: true,
      approvals: false,
      questions: false,
      interrupt: true,
      resume: true,
    },
    state: 'closed',
    processStopped: true,
  };
  return { priorRun, warmRun, sessionId, lease1 };
}

test('WARM native workspace launch transfers the stopped lease, resumes the exact conversation, and binds WARM result', async () => {
  const { priorRun, warmRun, sessionId, lease1 } = setupWarmFixture();

  const snapshot = await launchReviewWorkspaceWorker({
    runId: warmRun.id,
    project,
    prompt: 'Review the delta since aaaa',
    deadline: Date.now() + 60_000,
    assertCurrent: () => {},
  });

  assert.equal(snapshot.session.id, sessionId);
  assert.equal(snapshot.session.nativeSessionId, 'saved-conversation');
  assert.equal(snapshot.session.generation, 'gen-2');
  assert.equal(calls.filter((call) => call.method === NATIVE_WORKER_ENSURE).length, 0);
  const transfer = calls.find((call) => call.method === NATIVE_WORKER_TRANSFER);
  assert.ok(transfer, 'expected NATIVE_WORKER_TRANSFER call');
  assert.equal(transfer.params.leaseId, lease1);
  assert.deepEqual(transfer.params.previousFilesystemPolicy, {
    readOnlyRoots: ['/owned/runs/ws-1/source'],
    writableRoots: ['/owned/runs/ws-1/task', '/owned/runs/ws-1/task/artifacts'],
  });
  const resume = calls.find((call) => call.method === NATIVE_WORKER_RESUME);
  assert.ok(resume, 'expected NATIVE_WORKER_RESUME call');
  assert.equal(resume.params.resumeSessionId, 'saved-conversation');
  assert.equal(calls.filter((call) => call.method === NATIVE_WORKER_SEND).length, 1);

  assert.ok(
    priorRun.agentContexts?.[0].nativeSession?.releasedAt,
    'prior native lease should be marked released after transfer',
  );
  const warmContext = warmRun.agentContexts?.find((c) => c.id === 'review');
  assert.equal(warmContext?.reviewId, 'lineage-1');
  assert.equal(warmContext?.runnerSessionId, 'saved-conversation');
  assert.ok(warmContext?.nativeSession?.handoffCompletedAt);
  assert.equal(warmContext?.nativeSession?.recovery, undefined);

  const bound = bindWorkspaceReviewResult(warmRun, {
    recommendation: 'APPROVE',
    reviewMd: 'Delta looks good.',
    lineComments: [],
  });
  assert.equal(bound.session?.mode, 'warm');
  assert.equal(bound.session?.continuity, 'resumed');
  assert.equal(bound.session?.reviewId, 'lineage-1');
  assert.equal(bound.session?.sessionId, 'saved-conversation');
  assert.equal(bound.session?.priorSessionId, 'saved-conversation');
});

test('a native workspace reviewer gets the pool provider its project declares, unless its support binds one', async () => {
  const provider = {
    module: '@example/harness/provider',
    package: '@example/harness',
    root: { env: 'MM_HARNESS_PACKAGE_ROOT' },
  };
  const { warmRun } = setupWarmFixture();
  await launchReviewWorkspaceWorker({
    runId: warmRun.id,
    project: { ...project, recipe: { provider } },
    prompt: 'Review the delta since aaaa',
    deadline: Date.now() + 60_000,
    assertCurrent: () => {},
  });
  const resume = calls.find((call) => call.method === NATIVE_WORKER_RESUME);
  const { environment } = resume?.params.launch as NativeWorkerLaunch;
  assert.equal(environment.set.MM_HARNESS_PACKAGE_ROOT, '/providers/pinned');
  assert.equal(environment.set.MM_HARNESS_BIN, '/providers/pinned/bin/mm-harness');
  assert.equal(environment.set.OTHER_PACKAGE_ROOT, undefined);
  assert.deepEqual(
    providerMachineEnvironment(provider, configuredPool.env, {
      MM_HARNESS_PACKAGE_ROOT: '/support/runtime/package',
    }),
    {},
  );
});

test('WARM native launch reconciles a lost NATIVE_WORKER_RESUME reply in-call before retrying', async () => {
  const { warmRun } = setupWarmFixture();
  faultOnceMethod = NATIVE_WORKER_RESUME;

  // With deadline in the future, the in-call recovery reads the advanced generation
  // instead of replaying NATIVE_WORKER_RESUME with the stale generation.
  const snapshot = await launchReviewWorkspaceWorker({
    runId: warmRun.id,
    project,
    prompt: 'Review the delta since aaaa',
    deadline: Date.now() + 60_000,
    assertCurrent: () => {},
  });

  assert.equal(snapshot.session.generation, 'gen-2');
  assert.equal(snapshot.session.nativeSessionId, 'saved-conversation');
  assert.equal(
    calls.filter((call) => call.method === NATIVE_WORKER_RESUME).length,
    1,
    'in-call reconciliation must not replay NATIVE_WORKER_RESUME with a stale generation',
  );
  assert.equal(calls.filter((call) => call.method === NATIVE_WORKER_SEND).length, 1);
});

test('WARM native launch reconciles a lost NATIVE_WORKER_RESUME reply on the next launch attempt after deadline', async () => {
  const { warmRun } = setupWarmFixture();
  faultOnceMethod = NATIVE_WORKER_RESUME;

  await assert.rejects(
    launchReviewWorkspaceWorker({
      runId: warmRun.id,
      project,
      prompt: 'Review the delta since aaaa',
      deadline: Date.now() - 1,
      assertCurrent: () => {},
    }),
    /observation is unavailable/,
  );

  const snapshot = await launchReviewWorkspaceWorker({
    runId: warmRun.id,
    project,
    prompt: 'Review the delta since aaaa',
    deadline: Date.now() + 60_000,
    assertCurrent: () => {},
  });

  assert.equal(snapshot.session.generation, 'gen-2');
  assert.equal(snapshot.session.nativeSessionId, 'saved-conversation');
  assert.equal(calls.filter((call) => call.method === NATIVE_WORKER_RESUME).length, 1);
  assert.equal(calls.filter((call) => call.method === NATIVE_WORKER_SEND).length, 1);
});

test('WARM native handoff selects the predecessor policy matching the observed host digest', async () => {
  // Case A: intermediate successor cancelled before transfer landed (host still holds baseline digest).
  const caseA = setupWarmFixture({
    intermediateUncleanHandoff: true,
    hostCommittedIntermediateTransfer: false,
  });
  await launchReviewWorkspaceWorker({
    runId: caseA.warmRun.id,
    project,
    prompt: 'Review the delta since aaaa',
    deadline: Date.now() + 60_000,
    assertCurrent: () => {},
  });
  const transferA = calls.find((call) => call.method === NATIVE_WORKER_TRANSFER);
  assert.deepEqual(transferA?.params.previousFilesystemPolicy, {
    readOnlyRoots: ['/owned/runs/ws-1/source'],
    writableRoots: ['/owned/runs/ws-1/task', '/owned/runs/ws-1/task/artifacts'],
  });

  // Case B: host committed intermediate transfer before cancellation (without handoffCompletedAt).
  const caseB = setupWarmFixture({
    intermediateUncleanHandoff: true,
    hostCommittedIntermediateTransfer: true,
  });
  await launchReviewWorkspaceWorker({
    runId: caseB.warmRun.id,
    project,
    prompt: 'Review the delta since aaaa',
    deadline: Date.now() + 60_000,
    assertCurrent: () => {},
  });
  const transferB = calls.find((call) => call.method === NATIVE_WORKER_TRANSFER);
  assert.deepEqual(transferB?.params.previousFilesystemPolicy, {
    readOnlyRoots: ['/owned/runs/ws-1/source'],
    writableRoots: [
      '/owned/runs/ws-1/tasks/run-interrupted',
      '/owned/runs/ws-1/tasks/run-interrupted/artifacts',
    ],
  });
});

test('WARM native resume reconciliation waits for a starting generation before sending input', async () => {
  const { warmRun } = setupWarmFixture();
  faultOnceMethod = NATIVE_WORKER_RESUME;
  resumeStartingReadsRemaining = 2;

  const snapshot = await launchReviewWorkspaceWorker({
    runId: warmRun.id,
    project,
    prompt: 'Review the delta since aaaa',
    deadline: Date.now() + 60_000,
    assertCurrent: () => {},
  });

  assert.equal(snapshot.session.generation, 'gen-2');
  assert.equal(snapshot.session.state, 'idle');
  assert.equal(calls.filter((call) => call.method === NATIVE_WORKER_RESUME).length, 1);
  assert.equal(calls.filter((call) => call.method === NATIVE_WORKER_SEND).length, 1);
  assert.ok(
    calls.filter((call) => call.method === NATIVE_WORKER_READ).length >= 3,
    'expected polling NATIVE_WORKER_READ while resumed generation stayed starting',
  );
});

test('WARM native handoff starts a down native host via transfer even when passive read reports NATIVE_SOURCE_UNAVAILABLE', async () => {
  const { warmRun } = setupWarmFixture({
    intermediateUncleanHandoff: true,
    hostCommittedIntermediateTransfer: true,
  });
  passiveReadDown = true;

  const snapshot = await launchReviewWorkspaceWorker({
    runId: warmRun.id,
    project,
    prompt: 'Review the delta since aaaa',
    deadline: Date.now() + 60_000,
    assertCurrent: () => {},
  });

  assert.equal(snapshot.session.generation, 'gen-2');
  assert.equal(snapshot.session.nativeSessionId, 'saved-conversation');
  assert.equal(calls.filter((call) => call.method === NATIVE_WORKER_TRANSFER).length, 2);
  assert.equal(calls.filter((call) => call.method === NATIVE_WORKER_RESUME).length, 1);
});

test('WARM native resume retry reconciles a generation conflict when the original request committed mid-race', async () => {
  const { warmRun } = setupWarmFixture();
  raceResumeState = 'pending-commit';

  const snapshot = await launchReviewWorkspaceWorker({
    runId: warmRun.id,
    project,
    prompt: 'Review the delta since aaaa',
    deadline: Date.now() + 60_000,
    assertCurrent: () => {},
  });

  assert.equal(snapshot.session.generation, 'gen-2');
  assert.equal(snapshot.session.nativeSessionId, 'saved-conversation');
  assert.equal(calls.filter((call) => call.method === NATIVE_WORKER_RESUME).length, 2);
  assert.equal(calls.filter((call) => call.method === NATIVE_WORKER_SEND).length, 1);
});

test('WARM native confirmed resume refusal cancels the reserved lease and falls back to a fresh COLD-delta session', async () => {
  const { warmRun, priorRun } = setupWarmFixture();
  transferRefusal = 'Native worker handoff must preserve generation and launch configuration';

  const snapshot = await launchReviewWorkspaceWorker({
    runId: warmRun.id,
    project,
    prompt: 'Review the delta since aaaa',
    deadline: Date.now() + 60_000,
    assertCurrent: () => {},
  });

  assert.equal(snapshot.session.nativeSessionId, 'fresh-conversation');
  assert.equal(calls.filter((call) => call.method === NATIVE_WORKER_CANCEL).length, 1);
  assert.equal(calls.filter((call) => call.method === NATIVE_WORKER_ENSURE).length, 1);
  assert.equal(calls.filter((call) => call.method === NATIVE_WORKER_SEND).length, 1);
  assert.equal(warmRun.reviewMode, 'cold');
  assert.equal(warmRun.repeatReviewContext?.mode, 'cold');
  assert.equal(warmRun.repeatReviewContext?.session?.fallback?.reason, 'session-unavailable');
  assert.equal(warmRun.agentContexts?.[0]?.reviewFallback?.reason, 'session-unavailable');
  assert.deepEqual(warmRun.reviewWorkspace?.abandonedNativeStates, [
    {
      stateDirectory: '/native-state/session',
      nativeSessionId: '10000000-0000-4000-8000-000000000001',
      ownerPrincipalId: 'owner',
      runner: 'codex',
      runnerSessionId: 'saved-conversation',
    },
  ]);
  assert.ok(priorRun.agentContexts?.[0]?.nativeSession?.releasedAt);
  const bound = bindWorkspaceReviewResult(warmRun, {
    recommendation: 'APPROVE',
    reviewMd: 'Fresh delta review passed.',
    lineComments: [],
  });
  assert.equal(bound.session?.mode, 'cold');
  assert.equal(bound.session?.continuity, 'fresh');
  assert.equal(bound.session?.reviewId, 'lineage-1');
  assert.equal(bound.session?.sessionId, 'fresh-conversation');
  assert.equal(bound.session?.fallback?.reason, 'session-unavailable');
  assert.deepEqual(bound.session?.fallback?.comparedRanges, [
    `${'a'.repeat(40)}..${'b'.repeat(40)}`,
  ]);
});

test('WARM native refusal with unconfirmed stop does not fall back to a fresh session', async () => {
  const { warmRun } = setupWarmFixture();
  transferRefusal = 'Native worker handoff must preserve generation and launch configuration';
  cancelResultOverride = {
    cancelled: false,
    reason: 'generation-changed',
    sessionId: '10000000-0000-4000-8000-000000000001',
    leaseId: 'wrong',
  };

  await assert.rejects(
    launchReviewWorkspaceWorker({
      runId: warmRun.id,
      project,
      prompt: 'Review the delta since aaaa',
      deadline: Date.now() + 60_000,
      assertCurrent: () => {},
    }),
    /could not be confirmed stopped before fallback/,
  );
  assert.equal(calls.filter((call) => call.method === NATIVE_WORKER_ENSURE).length, 0);
  assert.equal(warmRun.reviewMode, 'warm');
});

test('WARM native fallback reconciles generation-changed cancellation and preserves frozen interdiff ranges', async () => {
  const { warmRun } = setupWarmFixture();
  const interdiff = {
    version: 1 as const,
    oldBaseSha: '1'.repeat(40),
    oldHeadSha: 'a'.repeat(40),
    newBaseSha: '2'.repeat(40),
    newHeadSha: 'b'.repeat(40),
    rangeDiffHash: '3'.repeat(64),
    qualification: 'reliable' as const,
    priorCommitCount: 1,
    unmatchedOverlappingPairs: 0,
    upstreamOverlapFiles: [],
    deltaPaths: ['src/app.ts'],
  };
  // Simulate host refusing transfer with mismatch on first run; fallback should preserve interdiff ranges.
  transferRefusal = 'Native worker handoff must preserve generation and launch configuration';
  const snapshot = await launchReviewWorkspaceWorker({
    runId: warmRun.id,
    project,
    prompt: 'Review the delta since aaaa',
    interdiff,
    deadline: Date.now() + 60_000,
    assertCurrent: () => {},
  });
  assert.equal(snapshot.session.nativeSessionId, 'fresh-conversation');
  assert.deepEqual(warmRun.repeatReviewContext?.session?.fallback?.comparedRanges, [
    `${'1'.repeat(40)}..${'a'.repeat(40)}`,
    `${'2'.repeat(40)}..${'b'.repeat(40)}`,
  ]);
});

test('WARM native launch preserves WARM continuity when host is temporarily down after handoffCompletedAt', async () => {
  const { warmRun } = setupWarmFixture();
  // Simulate an already-completed handoff on warmRun where passive worker read sees NATIVE_SOURCE_UNAVAILABLE.
  warmRun.agentContexts = [
    {
      id: 'review',
      runId: warmRun.id,
      role: 'review',
      slotId: null,
      label: 'Review',
      status: 'launching',
      reviewId: 'lineage-1',
      runner: 'codex',
      model: 'gpt-6.2-sol',
      effort: 'high',
      runnerSessionId: 'saved-conversation',
      nativeCommandText: 'Review the delta since aaaa',
      nativeSession: {
        sessionId: '10000000-0000-4000-8000-000000000001',
        leaseId: '20000000-0000-4000-8000-000000000001',
        commandId: '30000000-0000-4000-8000-000000000009',
        generation: 'gen-1',
        executionNodeId: 'local',
        ownerPrincipalId: 'owner',
        safetyTier: 'sandboxed',
        effort: 'high',
        stateDirectory: '/native-state/session',
        handoffFrom: {
          runId: 'run-1',
          contextId: 'review',
          leaseId: '20000000-0000-4000-8000-000000000001',
        },
        handoffCompletedAt: '2026-11-18T00:05:01Z',
      },
    },
  ];
  passiveReadDown = true;
  // NATIVE_WORKER_RESUME starts the host (clearing passiveReadDown) so post-resume read succeeds.
  const snapshot = await launchReviewWorkspaceWorker({
    runId: warmRun.id,
    project,
    prompt: 'Review the delta since aaaa',
    deadline: Date.now() + 60_000,
    assertCurrent: () => {},
  });
  assert.equal(snapshot.session.generation, 'gen-2');
  assert.equal(snapshot.session.nativeSessionId, 'saved-conversation');
  assert.equal(warmRun.reviewMode, 'warm');
  assert.equal(calls.filter((call) => call.method === NATIVE_WORKER_ENSURE).length, 0);
});

test('WARM native resume reconciles NATIVE_HOST_REPLY_UNKNOWN instead of falling back to COLD', async () => {
  const { warmRun } = setupWarmFixture();
  faultOnceMethod = NATIVE_WORKER_RESUME;
  faultOnceError = Object.assign(
    new Error('Native host reply timed out; mutation outcome is unknown'),
    { code: NATIVE_HOST_REPLY_UNKNOWN },
  );

  const snapshot = await launchReviewWorkspaceWorker({
    runId: warmRun.id,
    project,
    prompt: 'Review the delta since aaaa',
    deadline: Date.now() + 60_000,
    assertCurrent: () => {},
  });

  assert.equal(snapshot.session.generation, 'gen-2');
  assert.equal(snapshot.session.nativeSessionId, 'saved-conversation');
  assert.equal(warmRun.reviewMode, 'warm');
  assert.equal(calls.filter((call) => call.method === NATIVE_WORKER_RESUME).length, 1);
  assert.equal(calls.filter((call) => call.method === NATIVE_WORKER_ENSURE).length, 0);
  assert.equal(calls.filter((call) => call.method === NATIVE_WORKER_CANCEL).length, 0);
});

test('WARM native fallback fences unused reservation and falls back to COLD when stopped predecessor journal is missing', async () => {
  const { warmRun } = setupWarmFixture();
  // Simulate host lost journal and tombstone while priorRun carries durable stop receipts.
  host = undefined;

  const snapshot = await launchReviewWorkspaceWorker({
    runId: warmRun.id,
    project,
    prompt: 'Review the delta since aaaa',
    deadline: Date.now() + 60_000,
    assertCurrent: () => {},
  });

  assert.equal(snapshot.session.nativeSessionId, 'fresh-conversation');
  assert.equal(warmRun.reviewMode, 'cold');
  assert.equal(warmRun.repeatReviewContext?.session?.fallback?.reason, 'session-unavailable');
  const cancels = calls.filter((call) => call.method === NATIVE_WORKER_CANCEL);
  assert.equal(cancels.length, 2);
  assert.equal(cancels[1].params.generation, undefined);
  assert.equal(calls.filter((call) => call.method === NATIVE_WORKER_ENSURE).length, 1);
});

test('WARM native fallback treats NATIVE_HOST_REPLY_UNKNOWN on cancel as uncertain launch failure', async () => {
  const { warmRun } = setupWarmFixture();
  transferRefusal = 'Saved thread cannot be resumed';
  faultOnceMethod = NATIVE_WORKER_CANCEL;
  faultOnceError = Object.assign(
    new Error('Native host reply timed out; mutation outcome is unknown'),
    { code: NATIVE_HOST_REPLY_UNKNOWN },
  );

  await assert.rejects(
    launchReviewWorkspaceWorker({
      runId: warmRun.id,
      project,
      prompt: 'Review the delta since aaaa',
      deadline: Date.now() + 60_000,
      assertCurrent: () => {},
    }),
    (error: unknown) => {
      assert.equal(error instanceof Error ? error.name : '', 'NativeWorkerOperationUncertainError');
      return true;
    },
  );
  assert.equal(warmRun.reviewMode, 'warm');
  assert.equal(calls.filter((call) => call.method === NATIVE_WORKER_ENSURE).length, 0);
});
