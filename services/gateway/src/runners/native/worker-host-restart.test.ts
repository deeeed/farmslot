import assert from 'node:assert/strict';
import { beforeEach, mock, test } from 'node:test';

import { NATIVE_WORKER_ENSURE, NATIVE_WORKER_STATE } from '@farmslot/agent-runtime/native';
import {
  NATIVE_HOST_VERSION_SKEW,
  nativeHostUnavailableError,
} from '@farmslot/agent-runtime/native/host-unavailable';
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

await import('../../runtime/mock-pty.test-support.js');
const core = await import('../../core/index.js');
const slotIO = await import('../../core/slot-io.js');
const node = await import('./node.js');
const agents = await import('../../agents/contexts.js');
const store = await import('../../runs/store.js');
const owners = await import('../../security/native-worker-owner.js');
const { makeRun } = await import('../../run-engine/test-fixtures.js');
const { makeVars } = await import('../test-fixtures.js');
const launch: NativeWorkerLaunch = {
  leaseId: 'lease',
  safetyTier: 'sandboxed',
  environment: { set: {}, unset: [] },
};
const vars = makeVars({ slotId: 'restart-slot', remoteRepo: '/owned/repo', repo: '/owned/repo' });
let run: Run;
/** Replies the host gives, in order: a restart, then the host that came back. */
let hostDown: number;
let ensureFailure: Error | undefined;
let ensureFailures: Error[] = [];
let ensureSnapshot: NativeSessionInfo | undefined;
let session: NativeSessionInfo | undefined;
const calls: string[] = [];
let onProbe: (() => void) | undefined;
let onSkewSleep: ((ms: number) => void) | undefined;
mock.module('../../core/index.js', {
  namedExports: {
    ...core,
    readSlotRow: async () => ({ current_run_id: run.id, phase: 'dispatching' }),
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
    getRun: () => run,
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
      if (!existing) throw new Error('No reservation to patch');
      const resolved = options?.resolvePatch ? options.resolvePatch(existing) : patch;
      if (!resolved) return null;
      Object.assign(existing, resolved);
      return existing;
    },
  },
});
mock.module('./worker-launch.js', {
  namedExports: { prepareNativeWorkerLaunch: async () => ({ launch }) },
});
mock.module('../../run-engine/worker-launch-preflight.js', {
  namedExports: {
    WorkerLaunchInputsChangedError: class extends Error {},
    admitWorkerLaunch: async () => async () => {},
  },
});
mock.module('./node.js', {
  namedExports: {
    ...node,
    routeNativeExecution: async (_owner: string, method: string) => {
      calls.push(method);
      if (method === Methods.NATIVE_SESSION_LIST) {
        onProbe?.();
        // The host is down for the launch's own preflight and for the probes after it.
        if (hostDown > 0) {
          hostDown -= 1;
          throw Object.assign(
            new Error('Native host unavailable; refresh it from the login context'),
            {
              code: 'NATIVE_SOURCE_UNAVAILABLE',
            },
          );
        }
        return { sessions: session ? [session] : [] };
      }
      if (method === NATIVE_WORKER_STATE) return { stateDirectory: '/owned/state' };
      if (method === NATIVE_WORKER_ENSURE) {
        const queued = ensureFailures.shift();
        if (queued) throw queued;
        if (ensureFailure) throw ensureFailure;
        session = ensureSnapshot ?? hostInfo();
        return { session };
      }
      // The launch got past ENSURE; what it does with a live worker is tested elsewhere.
      throw new Error('Reached post-ENSURE boundary');
    },
  },
});
const hostWait = await import('./host-wait.js');
/** A test clock: the wait's own sleeps are what it spends. */
let clock = 0;
mock.module('./host-wait.js', {
  namedExports: {
    ...hostWait,
    waitForNativeHostReady: (input: Parameters<typeof hostWait.waitForNativeHostReady>[0]) =>
      hostWait.waitForNativeHostReady({
        ...input,
        now: () => clock,
        sleep: async (ms: number) => {
          clock += ms;
        },
      }),
    retryOnNativeHostVersionSkew: <T>(
      input: Parameters<typeof hostWait.retryOnNativeHostVersionSkew<T>>[0],
    ) =>
      hostWait.retryOnNativeHostVersionSkew({
        ...input,
        now: () => clock,
        sleep: async (ms: number, signal?: AbortSignal) => {
          if (signal?.aborted) {
            throw signal.reason instanceof Error ? signal.reason : new Error('Aborted');
          }
          clock += ms;
          onSkewSleep?.(ms);
          if (signal?.aborted) {
            throw signal.reason instanceof Error ? signal.reason : new Error('Aborted');
          }
        },
      }),
  },
});
const { dispatchNativeWorker } = await import('./worker.js');
function hostInfo(overrides: Partial<NativeSessionInfo> = {}): NativeSessionInfo {
  return {
    id: 'restart-session',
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
beforeEach(() => {
  run = makeRun({
    id: 'host-restart',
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
        sessionId: 'restart-session',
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
  calls.length = 0;
  clock = 0;
  hostDown = 0;
  session = undefined;
  ensureFailure = undefined;
  ensureFailures = [];
  ensureSnapshot = undefined;
  onProbe = undefined;
  onSkewSleep = undefined;
});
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
    },
    emit: () => {},
    ...extra,
  });
const ensures = () => calls.filter((call) => call === NATIVE_WORKER_ENSURE).length;

test('a host restarting mid-launch is waited out, and the launch sends ENSURE once more', async () => {
  // The preflight list and the first two probes find no host; the third one answers.
  hostDown = 3;
  await assert.rejects(dispatch(), /Reached post-ENSURE boundary/);
  assert.equal(ensures(), 1, 'ENSURE is sent once, after the host answers');
  assert.equal(clock, 2_000, 'the wait spent two probe intervals');
  assert.deepEqual(calls, [
    // The preflight's own list, the three probes, then the preflight again: the
    // launch re-reads host state before it runs anything on the host that came back.
    Methods.NATIVE_SESSION_LIST,
    Methods.NATIVE_SESSION_LIST,
    Methods.NATIVE_SESSION_LIST,
    Methods.NATIVE_SESSION_LIST,
    Methods.NATIVE_SESSION_LIST,
    'runtime-ready',
    NATIVE_WORKER_ENSURE,
    Methods.NATIVE_SESSION_READ,
  ]);
});

test('ENSURE refused by a host that never answered is retried once after the wait', async () => {
  ensureFailure = nativeHostUnavailableError('/root/host.log');
  onProbe = () => {
    // The host comes back between the refused ENSURE and the next probe.
    if (ensures() > 0) ensureFailure = undefined;
  };
  await assert.rejects(dispatch(), /Reached post-ENSURE boundary/);
  assert.equal(ensures(), 2, 'the refused send plus one retry');
  assert.equal(run.agentContexts![0].nativeSession?.sessionId, 'restart-session');
});

test('a host that never comes back refuses the launch with the wait named', async () => {
  ensureFailure = nativeHostUnavailableError('/root/host.log');
  hostDown = 500;
  await assert.rejects(dispatch(), (error: Error) => {
    assert.match(error.message, /Native worker launch is unconfirmed/);
    assert.match(error.message, /stayed unavailable: waited 120 s of 120 s/);
    return true;
  });
  assert.equal(ensures(), 0, 'the preflight never got to send anything');
  assert.equal(clock, hostWait.NATIVE_HOST_WAIT_MS);
});

test('a step with less budget than the ceiling waits only that long', async () => {
  ensureFailure = nativeHostUnavailableError('/root/host.log');
  hostDown = 500;
  await assert.rejects(
    dispatch({ hostWaitBudgetMs: 5_000 }),
    /stayed unavailable: waited 5 s of 5 s/,
  );
  assert.equal(clock, 5_000);
});

test('a cancelled run ends the wait instead of holding its slot for the window', async () => {
  ensureFailure = nativeHostUnavailableError('/root/host.log');
  // The host stays down, so only the cancel can end this wait.
  hostDown = 500;
  let probes = 0;
  onProbe = () => {
    // Cancelled while the wait is already running, not before it starts.
    if (probes++ === 1) run.status = 'cancelled';
  };
  await assert.rejects(dispatch(), /no longer admitted|cancelled/);
  assert.equal(ensures(), 0);
  assert.equal(clock, 1_000, 'one probe interval, not the window');
});

test('a refusal that is not a host that never answered is not waited out', async () => {
  ensureFailure = new Error('Native worker reservation belongs to another execution context');
  await assert.rejects(dispatch(), /belongs to another execution context/);
  assert.equal(ensures(), 1);
  assert.equal(clock, 0, 'nothing is spent waiting');
});

test('a SOURCE failure from ENSURE is not retried as a passive preflight read', async () => {
  ensureFailure = Object.assign(new Error('Native source changed after a request'), {
    code: 'NATIVE_SOURCE_UNAVAILABLE',
  });
  await assert.rejects(dispatch(), /Native source changed after a request/);
  assert.equal(ensures(), 1);
  assert.equal(clock, 0, 'a possibly served mutation must not be retried');
});

test('initial thrown ENSURE and replayed failed ENSURE reservation both surface RUNNER_AUTH_REQUIRED', async () => {
  ensureFailure = Object.assign(
    new Error('Native runner claude on local requires authentication: CLI is not signed in'),
    {
      code: 'RUNNER_AUTH_REQUIRED',
      userAction: 'Sign in to claude on local by running `claude auth login`, then retry.',
    },
  );
  await assert.rejects(dispatch(), (error: unknown) => {
    assert.ok(error instanceof Error);
    assert.equal((error as { code?: string }).code, 'RUNNER_AUTH_REQUIRED');
    assert.match((error as { userAction?: string }).userAction ?? '', /claude auth login/);
    return true;
  });

  // Idempotent replay returning the saved stopped/failed reservation with errorCode intact.
  ensureFailure = undefined;
  ensureSnapshot = hostInfo({
    state: 'failed',
    processStopped: true,
    errorCode: 'RUNNER_AUTH_REQUIRED',
    error: 'Native runner claude on local requires authentication: CLI is not signed in',
    errorUserAction: 'Sign in to claude on local by running `claude auth login`, then retry.',
  });
  await assert.rejects(dispatch(), (error: unknown) => {
    assert.ok(error instanceof Error);
    assert.equal((error as { code?: string }).code, 'RUNNER_AUTH_REQUIRED');
    assert.match((error as { userAction?: string }).userAction ?? '', /claude auth login/);
    assert.doesNotMatch(error.message, /Native worker reservation is terminal/);
    return true;
  });
});

test('terminal ENSURE stamps closedAt only on processStopped and preserves uncertain error on save failure', async () => {
  // 1. Missing processPid alone does NOT confirm stop: closedAt must stay unset.
  ensureSnapshot = hostInfo({
    state: 'closed',
    processStopped: false,
    processPid: undefined,
  });
  await assert.rejects(dispatch(), /Native worker reservation is terminal/);
  assert.equal(
    run.agentContexts![0].nativeSession?.closedAt,
    undefined,
    'missing processPid without processStopped must not stamp closedAt',
  );

  // 2. Host-confirmed processStopped stamps closedAt so subsequent dispatch replay can restart cleanly.
  ensureSnapshot = hostInfo({
    state: 'closed',
    processStopped: true,
    processPid: undefined,
  });
  await assert.rejects(dispatch(), /Native worker reservation is terminal/);
  assert.ok(
    run.agentContexts![0].nativeSession?.closedAt,
    'confirmed stopped terminal ENSURE session must stamp closedAt so replay can restart cleanly',
  );

  // 3. Even if persisting closedAt fails (e.g. binding disappeared), NativeWorkerOperationUncertainError is preserved.
  const { handleTerminalEnsureSession } = await import('./worker-terminal-ensure.js');
  const { NativeWorkerOperationUncertainError } = await import('./worker-error.js');
  const saveFailure = new Error('binding superseded');
  await assert.rejects(
    handleTerminalEnsureSession({
      info: hostInfo({ state: 'closed', processStopped: true }),
      binding: run.agentContexts![0].nativeSession!,
      context: { completedAt: undefined },
      runner: 'claude',
      save: async () => {
        throw saveFailure;
      },
    }),
    (error: unknown) =>
      error instanceof NativeWorkerOperationUncertainError &&
      error.operation === 'launch' &&
      error.cause === saveFailure,
  );
});

const skewRefusal = (busy = '02254faf-1111-2222-3333-444444444444 (running)') =>
  Object.assign(
    new Error(
      `Native host runtime version skew: node 0.53.0 (build 6cb0082e8548), host 0.53.0 (build a82e5f69d26e). Existing sessions remain available; new launches fail until the host is refreshed. Busy: ${busy}.`,
    ),
    { code: NATIVE_HOST_VERSION_SKEW },
  );

test('NATIVE_HOST_VERSION_SKEW waits with backoff, updates step progress, and launches once host drains', async () => {
  run.steps = [{ name: 'dispatch', status: 'running', startedAt: new Date().toISOString() }];
  ensureFailures = [skewRefusal(), skewRefusal()];
  const emitted: Array<{ event: string; payload: unknown }> = [];
  await assert.rejects(
    dispatch({
      hostSkewWaitBudgetMs: 60_000,
      emit: (event, payload) => {
        emitted.push({ event, payload });
      },
    }),
    /Reached post-ENSURE boundary/,
  );
  assert.equal(ensures(), 3, 'two skew refusals followed by the successful ENSURE');
  assert.equal(
    calls.filter((call) => call === 'runtime-ready').length,
    1,
    'beforeFreshLaunch runs once, not on every skew retry',
  );
  assert.equal(clock, 6_000, 'stepped backoff 2s + 4s');
  assert.match(
    run.steps[0]?.detail ?? '',
    /Waiting for native host refresh on local \(2s\/60s\) \(02254faf-1111-2222-3333-444444444444 \(running\)\)/,
  );
  assert.equal(emitted.filter((entry) => entry.event === 'dispatch.step').length, 2);
});

test('NATIVE_HOST_VERSION_SKEW transitioning into host restart bridges cleanly into host ready wait', async () => {
  ensureFailures = [skewRefusal(), nativeHostUnavailableError('/root/host.log')];
  await assert.rejects(dispatch({ hostSkewWaitBudgetMs: 60_000 }), /Reached post-ENSURE boundary/);
  assert.equal(ensures(), 3, 'skew refusal, restart refusal, then successful launch');
});

test('skew -> host unavailable -> skew shares one bounded skew budget', async () => {
  const { NativeWorkerOperationUncertainError } = await import('./worker-error.js');
  ensureFailures = [skewRefusal(), nativeHostUnavailableError('/root/host.log')];
  ensureFailure = skewRefusal();
  await assert.rejects(dispatch({ hostSkewWaitBudgetMs: 6_000 }), (error: unknown) => {
    assert.ok(error instanceof Error);
    assert.equal(error instanceof NativeWorkerOperationUncertainError, false);
    assert.equal((error as { code?: string }).code, NATIVE_HOST_VERSION_SKEW);
    return true;
  });
  assert.equal(clock, 6_000, 'second skew phase only uses the remaining budget');
});

test('NATIVE_HOST_VERSION_SKEW timeout fails deterministically without NativeWorkerOperationUncertainError', async () => {
  const { NativeWorkerOperationUncertainError } = await import('./worker-error.js');
  const { wrapRetainedNativeLaunchError } = await import('./host-skew-launch.js');
  ensureFailure = skewRefusal();
  await assert.rejects(dispatch({ hostSkewWaitBudgetMs: 10_000 }), (error: unknown) => {
    assert.ok(error instanceof Error);
    assert.equal(
      error instanceof NativeWorkerOperationUncertainError,
      false,
      'deterministic pre-admission skew refusal must never set nativeWorkerOperationUncertain',
    );
    assert.equal((error as { code?: string }).code, NATIVE_HOST_VERSION_SKEW);
    assert.doesNotMatch(error.message, /Native worker launch is unconfirmed/);
    assert.match(error.message, /remained on an older runtime after waiting 10 s of 10 s/);
    // Retained dispatch wrapper also preserves the deterministic skew refusal.
    assert.equal(wrapRetainedNativeLaunchError(error), error);
    return true;
  });
  assert.equal(clock, 10_000);
});

test('cancellation or AbortSignal during NATIVE_HOST_VERSION_SKEW wait exits immediately without uncertainty', async () => {
  const { NativeWorkerOperationUncertainError } = await import('./worker-error.js');
  ensureFailure = skewRefusal();
  onSkewSleep = () => {
    run.status = 'cancelled';
  };
  await assert.rejects(dispatch({ hostSkewWaitBudgetMs: 60_000 }), (error: unknown) => {
    assert.ok(error instanceof Error);
    assert.equal(error instanceof NativeWorkerOperationUncertainError, false);
    assert.match(error.message, /no longer admitted/);
    return true;
  });
  assert.equal(ensures(), 1);
  assert.equal(clock, 2_000);

  // AbortSignal exits before waiting further and is never wrapped as uncertain.
  run.status = 'dispatching';
  clock = 0;
  calls.length = 0;
  const controller = new AbortController();
  onSkewSleep = () => {
    controller.abort(new Error('run aborted during host skew wait'));
  };
  await assert.rejects(
    dispatch({ hostSkewWaitBudgetMs: 60_000, signal: controller.signal }),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.equal(error instanceof NativeWorkerOperationUncertainError, false);
      assert.match(error.message, /run aborted during host skew wait/);
      return true;
    },
  );
  assert.equal(ensures(), 1);
});
