import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { beforeEach, mock, test } from 'node:test';

import {
  NATIVE_WORKER_CLOSE,
  NATIVE_WORKER_ENSURE,
  NATIVE_WORKER_STATE,
  NATIVE_WORKER_TRANSFER,
} from '@farmslot/agent-runtime/native';
import { nativeHostUnavailableError } from '@farmslot/agent-runtime/native/host-unavailable';
import {
  type NativeWorkerLaunch,
  nativeWorkerLaunchDigest,
} from '@farmslot/agent-runtime/native/worker-launch';
import {
  type AgentContext,
  contextIdFor,
  Methods,
  type NativeSessionInfo,
  type Run,
} from '@farmslot/protocol';

import { ResourceCommandUnavailableError } from '../../core/resource-command-error.js';
import { NodeSupportPendingError } from '../../node-support/delivery-wait.js';

import { NativeWorkerOperationUncertainError } from './worker-error.js';

await import('../../runtime/mock-pty.test-support.js');
const core = await import('../../core/index.js');
const slotIO = await import('../../core/slot-io.js');
const node = await import('./node.js');
const agents = await import('../../agents/contexts.js');
const store = await import('../../runs/store.js');
const owners = await import('../../security/native-worker-owner.js');
const auth = await import('./auth-preflight.js');
const { makeRun } = await import('../../run-engine/test-fixtures.js');
const { makeVars } = await import('../test-fixtures.js');
const launch: NativeWorkerLaunch = {
  leaseId: 'lease',
  safetyTier: 'sandboxed',
  environment: { set: {}, unset: [] },
};
const vars = makeVars({ slotId: 'runtime-slot', remoteRepo: '/owned/repo', repo: '/owned/repo' });
const stop = new Error('Reached ENSURE boundary');
const reserved = new Error('Reached handoff reservation');
const settled = new Error('Reached settlement boundary');
let run: Run;
/** A retained worker's run, for handoff tests. */
let source: Run | undefined;
let host: NativeSessionInfo | undefined;
let preparedOverride: NativeWorkerLaunch | undefined;
let ensureSucceeds = false;
let ensureFailure: Error | undefined;
let runtimeError: string | undefined;
let listUnavailable: boolean;
let afterList: (() => void) | undefined;
const calls: string[] = [];
mock.module('../../core/index.js', {
  namedExports: {
    ...core,
    readSlotRow: async () => ({ current_run_id: run.id, phase: 'dispatching' }),
    updateSlotStatusIf: async () => {
      throw settled;
    },
  },
});
mock.module('../../core/slot-io.js', {
  namedExports: { ...slotIO, slotRealpath: async (_vars: unknown, file: string) => file },
});
mock.module('../../security/native-worker-owner.js', {
  namedExports: { ...owners, assertNativeRunOwner: () => {} },
});
mock.module('../../runs/store.js', {
  namedExports: {
    ...store,
    getRun: (id: string) => (id === source?.id ? source : run),
    updateRun: (_id: string, patch: Partial<Run>) => Object.assign(run, patch),
    persistRunNow: async () => {},
  },
});
mock.module('../../agents/contexts.js', {
  namedExports: {
    ...agents,
    upsertAgentContext: async (
      _id: string,
      _role: string,
      patch: Partial<AgentContext>,
      options?: {
        resolvePatch?: (existing: AgentContext | undefined) => Partial<AgentContext> | null;
      },
    ) => {
      const existing = run.agentContexts!.find((value) => value.id === patch.id);
      if (!existing) throw reserved;
      const resolved = options?.resolvePatch ? options.resolvePatch(existing) : patch;
      if (!resolved) return null;
      Object.assign(existing, resolved);
      return existing;
    },
  },
});
// The real check starts the operator's own runner CLI.
mock.module('./auth-preflight.js', {
  namedExports: { ...auth, assertNativeRunnerAuthReady: async () => {} },
});
type LaunchInput = Pick<
  Parameters<typeof import('./worker-launch.js').prepareNativeWorkerLaunch>[0],
  'taskLibraries' | 'modelQuestions' | 'blind' | 'blindReviewer'
>;
const launchInputs: LaunchInput[] = [];
mock.module('./worker-launch.js', {
  namedExports: {
    prepareNativeWorkerLaunch: async (input: LaunchInput) => {
      launchInputs.push(input);
      return { launch: { ...(preparedOverride ?? launch), modelQuestions: input.modelQuestions } };
    },
  },
});
// A pool or project rewrite during preflight: the launch's later admission checks refuse.
let inputsChanged = false;
/** The rewrite lands while the preflight probes themselves run. */
let probesSeeChange = false;
class WorkerLaunchInputsChangedError extends Error {}
mock.module('../../run-engine/worker-launch-preflight.js', {
  namedExports: {
    WorkerLaunchInputsChangedError,
    admitWorkerLaunch: async (input: { verifyTask?: () => Promise<void> }) => {
      await input.verifyTask?.();
      if (probesSeeChange) throw new WorkerLaunchInputsChangedError('Worker launch inputs changed');
      return async () => {
        if (inputsChanged) throw new WorkerLaunchInputsChangedError('Worker launch inputs changed');
      };
    },
  },
});
mock.module('./node.js', {
  namedExports: {
    ...node,
    routeNativeExecution: async (
      _owner: string,
      method: string,
      params?: Record<string, unknown>,
    ) => {
      calls.push(method);
      if (method === Methods.NATIVE_SESSION_LIST) {
        afterList?.();
        return {
          sessions: host ? [host] : [],
          ...(listUnavailable
            ? { unavailableExecutionNodes: [{ executionNodeId: 'local', message: 'offline' }] }
            : {}),
        };
      }
      if (method === NATIVE_WORKER_STATE) return { stateDirectory: '/owned/state' };
      if (method === Methods.NATIVE_SESSION_READ) return { session: host, pendingRequests: [] };
      if (method === NATIVE_WORKER_CLOSE) {
        assert.equal(params?.leaseId, host?.workerLeaseId);
        host = { ...host!, processStopped: true, state: 'closed' };
        return { session: host };
      }
      if (method === NATIVE_WORKER_TRANSFER) throw new Error('Reached transfer boundary');
      if (method === NATIVE_WORKER_ENSURE) {
        if (ensureSucceeds) return { session: host };
        throw ensureFailure ?? stop;
      }
      throw new Error('Unexpected native operation: ' + method);
    },
  },
});
const { dispatchNativeWorker } = await import('./worker.js');
const { canRetryTransientStepFailure, executeStepWithTransientRetry } =
  await import('../../run-engine/transient-step-retry.js');
beforeEach(() => {
  run = makeRun({
    id: 'pending-runtime',
    transport: 'native',
    nativeOwnerPrincipalId: 'owner',
    slotId: vars.slotId,
    status: 'dispatching',
  });
  Object.assign(run, { transport: 'native', nativeOwnerPrincipalId: 'owner' });
  run.agentContexts = [
    {
      id: contextIdFor('primary'),
      runId: run.id,
      slotId: vars.slotId,
      role: 'primary',
      label: 'Primary',
      status: 'launching',
      taskFile: 'tasks/proof/TASK.md',
      runner: 'claude',
      model: 'sonnet',
      nativeSession: {
        sessionId: 'pending-session',
        ownerPrincipalId: 'owner',
        executionNodeId: 'local',
        leaseId: 'lease',
        commandId: 'command',
        stateDirectory: '/owned/state',
        launchDigest: nativeWorkerLaunchDigest(launch),
        safetyTier: 'sandboxed',
      },
    },
  ];
  source = undefined;
  host = undefined;
  preparedOverride = undefined;
  ensureSucceeds = false;
  ensureFailure = undefined;
  runtimeError = undefined;
  listUnavailable = false;
  afterList = undefined;
  inputsChanged = false;
  probesSeeChange = false;
  calls.length = 0;
  launchInputs.length = 0;
});
const reservation = () => run.agentContexts![0].nativeSession;
const dispatch = (extra: Partial<Parameters<typeof dispatchNativeWorker>[0]> = {}) =>
  dispatchNativeWorker({
    runId: run.id,
    vars,
    role: 'primary',
    taskId: 'proof',
    taskFile: 'tasks/proof/TASK.md',
    signalFile: 'tasks/proof/SIGNAL.json',
    runner: 'claude',
    model: 'sonnet',
    safetyTier: 'sandboxed',
    project: {},
    beforeInput: async () => {},
    beforeFreshLaunch: async () => {
      calls.push('runtime-ready');
      if (runtimeError) throw new Error(runtimeError);
    },
    emit: () => {},
    ...extra,
  });

test('pending reservation retry checks runtime before ENSURE can create a worker', async () => {
  await assert.rejects(dispatch(), /Reached ENSURE boundary/);
  assert.deepEqual(calls, [Methods.NATIVE_SESSION_LIST, 'runtime-ready', NATIVE_WORKER_ENSURE]);
});
for (const reason of ['stopped runtime failed to boot', 'unknown browser health'])
  test(`pending reservation refuses ${reason} before ENSURE`, async () => {
    runtimeError = reason;
    await assert.rejects(dispatch(), new RegExp(reason));
    assert.deepEqual(calls, [Methods.NATIVE_SESSION_LIST, 'runtime-ready']);
  });
function hostInfo(overrides: Partial<NativeSessionInfo> = {}): NativeSessionInfo {
  return {
    id: 'pending-session',
    ownerPrincipalId: 'owner',
    executionNodeId: 'local',
    workerManaged: true,
    workerLeaseId: 'lease',
    generation: 'generation',
    hostPid: 1,
    nativeSessionId: 'native-conversation',
    runner: 'claude',
    cwd: '/owned/repo',
    executable: 'claude',
    version: 'fixture',
    mode: 'default',
    accountMode: 'native',
    accountContextId: 'fixture',
    state: 'idle',
    capabilities: {
      modes: ['default'],
      streaming: true,
      tools: true,
      approvals: false,
      questions: false,
      interrupt: true,
      resume: true,
    },
    ...overrides,
  };
}
test('an unconfirmed reply with an existing worker does not boot retained runtime', async () => {
  host = hostInfo();
  await assert.rejects(dispatch(), /Reached ENSURE boundary/);
  assert.deepEqual(calls, [Methods.NATIVE_SESSION_LIST, NATIVE_WORKER_ENSURE]);
});
test('unavailable host presence and cancelled observations never authorize ENSURE', async () => {
  listUnavailable = true;
  await assert.rejects(dispatch(), /presence is unavailable/);
  assert.deepEqual(calls, [Methods.NATIVE_SESSION_LIST]);
  listUnavailable = false;
  afterList = () => {
    run.status = 'cancelled';
  };
  calls.length = 0;
  await assert.rejects(dispatch(), /no longer admitted/);
  assert.deepEqual(calls, [Methods.NATIVE_SESSION_LIST]);
});
test('a refused task verification stops the launch, with or without a launch preflight', async () => {
  const verifyTask = async () => {
    throw new Error('Retained task verification refused: TASK_INPUT_CHANGED');
  };
  // Only a worker launch runs the preflight; a reviewer's owes the verification just the same.
  for (const role of ['primary', 'review'] as const) {
    calls.length = 0;
    run.agentContexts![0].role = role;
    await assert.rejects(
      dispatch({ role, contextId: contextIdFor('primary'), verifyTask }),
      /TASK_INPUT_CHANGED/,
    );
    assert.deepEqual(calls, [], `${role}: nothing reached the native host`);
  }
});
test('a rewrite during LIST forgets the unsent launch, so the retry ENSUREs once on the new inputs', async () => {
  afterList = () => {
    inputsChanged = true;
  };
  await assert.rejects(dispatch(), WorkerLaunchInputsChangedError);
  assert.deepEqual(calls, [Methods.NATIVE_SESSION_LIST]);
  assert.equal(reservation()?.sessionId, 'pending-session', 'the same reservation');
  assert.equal(reservation()?.launchDigest, undefined, 'its launch is forgotten');
  assert.equal(run.agentContexts![0].nativeSessionHistory, undefined, 'no session is invented');
  // The engine's one retry re-reads the inputs: the launch it now prepares differs.
  afterList = undefined;
  inputsChanged = false;
  calls.length = 0;
  const original = launch.environment;
  launch.environment = { set: { LAUNCH_RELOAD_PIN: 'after' }, unset: [] };
  try {
    await assert.rejects(dispatch(), /Reached ENSURE boundary/);
  } finally {
    launch.environment = original;
  }
  assert.deepEqual(calls, [Methods.NATIVE_SESSION_LIST, 'runtime-ready', NATIVE_WORKER_ENSURE]);
  assert.equal(reservation()?.sessionId, 'pending-session');
});
test('a rewrite during the preflight probes leaves the new reservation with no launch recorded', async () => {
  run.agentContexts![0].nativeSession = undefined;
  probesSeeChange = true;
  await assert.rejects(dispatch(), WorkerLaunchInputsChangedError);
  assert.deepEqual(
    calls,
    [NATIVE_WORKER_STATE],
    'nothing reached the host but its state directory',
  );
  assert.ok(reservation(), 'the retry reuses it');
  assert.equal(reservation()?.launchDigest, undefined);
});
test('a superseded attempt never touches the reservation its replay may be reusing', async () => {
  afterList = () => {
    inputsChanged = true;
    run.engineState = { ...run.engineState, generation: (run.engineState?.generation ?? 0) + 1 };
  };
  await assert.rejects(dispatch(), /generation changed/);
  assert.equal(reservation()?.sessionId, 'pending-session');
  assert.ok(reservation()?.launchDigest, 'its launch record stays');
});
test('a rewrite while the host may hold the reservation keeps it for reconciliation', async () => {
  listUnavailable = true;
  afterList = () => {
    inputsChanged = true;
  };
  await assert.rejects(
    dispatch(),
    (error: Error) => error.name === 'NativeWorkerOperationUncertainError',
  );
  assert.equal(reservation()?.sessionId, 'pending-session');
});
test('a bound run launches its native worker on the libraries its task pinned', async (t) => {
  const taskDir = mkdtempSync(path.join(tmpdir(), 'native-pinned-libraries-'));
  t.after(() => rmSync(taskDir, { recursive: true, force: true }));
  const pin = '/home/.farmslot/task-pins/ba9f77';
  mkdirSync(path.join(taskDir, 'artifacts'));
  writeFileSync(
    path.join(taskDir, 'artifacts/harness-provenance.json'),
    JSON.stringify({
      pin,
      bindingIdentity: { libraries: [{ name: 'perps', path: `${pin}/inputs/39/recipe-perps` }] },
    }),
  );
  run.taskFile = path.join(taskDir, 'TASK.md');
  await assert.rejects(dispatch(), /Reached ENSURE boundary/);
  assert.deepEqual(
    [...(launchInputs[0]?.taskLibraries ?? [])],
    [['perps', `${pin}/inputs/39/recipe-perps`]],
  );
});
for (const mode of ['autonomous', 'interactive'] as const)
  test(`a native ${mode} worker launch carries its run mode's question tool`, async () => {
    run.mode = mode;
    await assert.rejects(dispatch(), /Reached ENSURE boundary/);
    assert.equal(launchInputs[0]?.modelQuestions, mode === 'autonomous' ? 'off' : undefined);
  });

function retainedSource(mode: Run['mode'], closed: boolean): Run {
  const retained = makeRun({ id: 'retained-source', slotId: vars.slotId, status: 'done' });
  Object.assign(retained, { mode, transport: 'native', nativeOwnerPrincipalId: 'owner' });
  retained.agentContexts = [
    {
      id: 'retained-primary',
      runId: retained.id,
      slotId: vars.slotId,
      role: 'primary',
      label: 'Primary',
      status: 'complete',
      taskFile: 'tasks/previous/TASK.md',
      runner: 'claude',
      model: 'sonnet',
      runnerSessionId: 'native-conversation',
      nativeSession: {
        sessionId: 'retained-session',
        ownerPrincipalId: 'owner',
        executionNodeId: 'local',
        leaseId: 'retained-lease',
        commandId: 'retained-command',
        generation: 'generation',
        ...(closed ? { closedAt: '2026-11-02T00:00:00.000Z' } : {}),
      },
    },
  ];
  return retained;
}
for (const [from, to, closed] of [
  ['interactive', 'autonomous', false],
  ['autonomous', 'interactive', false],
  // The handoff resumes a closed worker with the new launch.
  ['interactive', 'autonomous', true],
  ['autonomous', 'autonomous', false],
] as const)
  test(`a ${closed ? 'closed' : 'live'} ${from} worker can be reserved for an ${to} run`, async () => {
    source = retainedSource(from, closed);
    run.mode = to;
    run.agentContexts = [];
    await assert.rejects(
      dispatch({ retainedFrom: { runId: source.id, contextId: 'retained-primary' } }),
      /Reached handoff reservation/,
    );
    assert.deepEqual(calls, []);
  });

for (const [effective, requested, stopped, transferred] of [
  ['on', 'off', false, false],
  ['off', 'on', false, false],
  [undefined, 'off', false, false],
  ['off', 'off', false, false],
  ['on', 'off', true, false],
  // Reconcile a lost transfer reply using the lease the host actually reports.
  ['on', 'off', false, true],
] as const)
  test(`native handoff with effective=${effective}, requested=${requested}, stopped=${stopped}, transferred=${transferred} stops only when needed`, async () => {
    run.mode = requested === 'off' ? 'autonomous' : 'interactive';
    source = retainedSource('interactive', stopped);
    const binding = reservation()!;
    binding.generation = 'generation';
    binding.handoffFrom = {
      runId: source.id,
      contextId: 'retained-primary',
      leaseId: 'retained-lease',
    };
    host = hostInfo({
      id: binding.sessionId,
      generation: binding.generation,
      workerLeaseId: transferred ? binding.leaseId : 'retained-lease',
      workerModelQuestions: effective,
      processStopped: stopped,
      state: stopped ? 'closed' : 'idle',
      cwd: vars.remoteRepo,
    });
    await assert.rejects(dispatch(), /Native task lease transfer is unconfirmed/);
    assert.deepEqual(calls, [
      Methods.NATIVE_SESSION_READ,
      ...(!stopped && effective !== requested ? [NATIVE_WORKER_CLOSE] : []),
      NATIVE_WORKER_TRANSFER,
    ]);
  });

test('fresh workers retain the launch machine and canonical checkout for later review display', async () => {
  delete run.agentContexts![0].nativeSession;
  await assert.rejects(
    dispatch(),
    (error) => error instanceof Error && error.message.includes(stop.message),
  );
  assert.deepEqual(run.agentContexts![0].executionLocation, {
    machine: vars.machine,
    checkoutPath: '/owned/repo',
  });
});

test("dispatch gives a capsule trial's reviewer the /tmp guard, and its worker the capsule", async () => {
  const context = run.agentContexts![0]!;
  run.engineState = {
    evalExperiment: {
      experimentId: 'experiment',
      experimentKey: 'key',
      experimentManifestPath: '/manifest.json',
      packagePath: '/package.json',
      candidateStrategyFingerprint: 'fingerprint',
      trialId: 'trial',
      blind: {
        version: 1,
        baseSha: 'a'.repeat(40),
        problemDigest: 'problem',
        referencePatchId: 'patch',
        referenceCommits: [],
        forbiddenInputs: [],
        isolation: { slotId: vars.slotId, slotEpoch: 1, capsulePath: '/capsule' },
      },
    },
  };
  for (const role of ['review', 'review-fix'] as const) {
    context.role = role;
    await assert.rejects(dispatch({ role, contextId: context.id }), /Reached ENSURE boundary/);
  }
  const [reviewer, fix] = launchInputs;
  assert.equal(reviewer?.blind, undefined);
  assert.deepEqual(reviewer?.blindReviewer, {
    FARMSLOT_BLIND_CLAUDE_GUARD: '/capsule/boundary/claude-tmp-guard.mjs',
  });
  assert.equal(fix?.blind?.capsule, '/capsule');
  assert.deepEqual(fix?.blindReviewer, {});
});

test('legacy reviewer upgrade waits for the host receipt and reconciles a lost reply after an ASDF edit', async () => {
  const context = run.agentContexts![0]!;
  context.id = 'retained-reviewer';
  context.role = 'review';
  context.nativeSession = {
    ...context.nativeSession!,
    generation: 'generation',
    acceptedAt: 'accepted',
  };
  preparedOverride = { ...launch, reviewerEnvironmentKeys: ['HOME'] };
  const originalDigest = context.nativeSession.launchDigest;
  const retry = () => dispatch({ role: 'review', contextId: context.id });
  await assert.rejects(retry(), /Reached ENSURE boundary/);
  assert.equal(
    reservation()!.launchDigest,
    originalDigest,
    'an unconfirmed host write must not upgrade the gateway',
  );
  const digest = nativeWorkerLaunchDigest(preparedOverride);
  host = {
    id: 'pending-session',
    generation: 'generation',
    nativeSessionId: 'review-conversation',
    hostPid: 1,
    runner: 'claude',
    model: 'sonnet',
    ownerPrincipalId: 'owner',
    executionNodeId: 'local',
    accountContextId: 'native-local:owner',
    cwd: vars.remoteRepo,
    executable: '/runner',
    version: 'fixture',
    mode: 'default',
    accountMode: 'native',
    state: 'idle',
    workerManaged: true,
    workerLeaseId: 'lease',
    workerLaunchDigest: digest,
    capabilities: {
      modes: ['default'],
      streaming: true,
      tools: true,
      approvals: false,
      questions: false,
      interrupt: true,
      resume: true,
    },
  };
  // The host committed its upgrade, but its previous reply was lost. The gateway still has the legacy hash.
  preparedOverride = {
    ...preparedOverride,
    environment: {
      set: { ASDF_DATA_DIR: '/tools/asdf', ASDF_CONFIG_FILE: '/tools/asdfrc' },
      unset: [],
    },
  };
  ensureSucceeds = true;
  calls.length = 0;
  await assert.rejects(retry(), (error) => error === settled);
  assert.equal(reservation()!.launchDigest, digest);
  assert.equal(reservation()!.sessionId, 'pending-session');
  assert.equal(reservation()!.generation, 'generation');
  assert.deepEqual(calls, [Methods.NATIVE_SESSION_READ, NATIVE_WORKER_ENSURE]);
});

const pendingBundle = () =>
  new ResourceCommandUnavailableError('Runtime status is unavailable', {
    cause: new NodeSupportPendingError('node support bundle still being delivered after 5000ms'),
  });
const isUncertainLaunch = (error: unknown) =>
  error instanceof NativeWorkerOperationUncertainError && error.operation === 'launch';

test('a bundle still delivering before ENSURE clears the reservation and retries on the 2s, 5s, 10s schedule', async () => {
  run.agentContexts![0].nativeSession = undefined;
  run.flowType = 'qa'; // its worker is the primary context, which the retry gate reads
  const failures: Error[] = [];
  const sessions: Array<string | undefined> = [];
  const delays: number[] = [];
  const step = (deliveredAfter: number) =>
    executeStepWithTransientRetry({
      execute: () =>
        dispatch({
          beforeFreshLaunch: async () => {
            assert.ok(reservation()?.launchRequestedAt, 'the launch intent is recorded first');
            sessions.push(reservation()?.sessionId);
            if (failures.length < deliveredAfter) {
              failures.push(pendingBundle());
              throw failures.at(-1);
            }
          },
        }),
      getRun: () => run,
      stepName: 'dispatch',
      isStopped: () => false,
      onRetry: (_attempt, _max, delayMs, error) => {
        assert.equal(error, failures.at(-1), 'the original error, unwrapped');
        assert.equal(reservation(), undefined, 'nothing stale is left for the retry');
        delays.push(delayMs);
      },
      sleep: async () => {},
    });
  await assert.rejects(step(3), /Reached ENSURE boundary/);
  assert.deepEqual(delays, [2_000, 5_000, 10_000]);
  assert.equal(new Set(sessions).size, 4, 'each attempt reserves its own session');
  assert.equal(calls.filter((call) => call === NATIVE_WORKER_ENSURE).length, 1);

  // A bundle that never lands fails the step with its own error and holds no reservation.
  run.agentContexts![0].nativeSession = undefined;
  failures.length = 0;
  calls.length = 0;
  await assert.rejects(step(Infinity), (error) => error === failures.at(-1));
  assert.equal(failures.length, 4);
  assert.equal(reservation(), undefined);
  assert.ok(!calls.includes(NATIVE_WORKER_ENSURE));
});

test('a reservation from an earlier attempt is kept when the bundle is still delivering', async () => {
  run.flowType = 'qa';
  reservation()!.launchRequestedAt = '2026-12-29T00:00:00.000Z';
  const failure = pendingBundle();
  await assert.rejects(
    dispatch({
      beforeFreshLaunch: async () => {
        throw failure;
      },
    }),
    (error) => error === failure,
  );
  assert.equal(reservation()?.sessionId, 'pending-session');
  assert.equal(canRetryTransientStepFailure(run, 'dispatch', failure), false);
});

test('a pending bundle after ENSURE was sent stays uncertain and keeps the reservation', async () => {
  run.agentContexts![0].nativeSession = undefined;
  ensureFailure = pendingBundle();
  await assert.rejects(dispatch(), isUncertainLaunch);
  assert.ok(calls.includes(NATIVE_WORKER_ENSURE));
  assert.ok(reservation()?.launchRequestedAt);
});

test('a pending bundle stays uncertain when the host may hold the reservation', async () => {
  const cases: Array<[string, () => void]> = [
    ['the host lists the session', () => (host = hostInfo({ id: reservation()!.sessionId }))],
    ['the host list is incomplete', () => (listUnavailable = true)],
  ];
  for (const [label, arrange] of cases) {
    run.agentContexts![0].nativeSession = undefined;
    host = undefined;
    listUnavailable = false;
    calls.length = 0;
    let listed = false;
    afterList = () => {
      arrange();
      listed = true;
    };
    await assert.rejects(
      dispatch({
        beforeInput: async () => {
          if (listed) throw pendingBundle();
        },
      }),
      isUncertainLaunch,
      label,
    );
    assert.ok(!calls.includes(NATIVE_WORKER_ENSURE), label);
    assert.ok(reservation()?.launchRequestedAt, label);
  }
});

test('an absence read before ENSURE does not vouch for the host after it', async () => {
  run.agentContexts![0].nativeSession = undefined;
  // ENSURE goes out, the host drops, and the list that would re-prove absence never runs.
  ensureFailure = nativeHostUnavailableError('/root/host.log');
  let lists = 0;
  afterList = () => {
    lists += 1;
    // 1: the first preflight. 2: the host-ready probe. 3: the second preflight.
    if (lists === 3) throw pendingBundle();
  };
  await assert.rejects(dispatch(), isUncertainLaunch);
  assert.equal(lists, 3);
  assert.ok(reservation()?.launchRequestedAt);
});
