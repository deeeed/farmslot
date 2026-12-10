import assert from 'node:assert/strict';
import test from 'node:test';

import type {
  AgentContext,
  AgentContextSelector,
  NativeSessionReadResult,
  Run,
} from '@farmslot/protocol';

import type { SlotVars } from '../core/config.js';
import { makeRun } from '../run-engine/test-fixtures.js';

await import('../runtime/mock-pty.test-support.js');
const { readAgentContextProgress, readRunProgress, runDecisionWaitingStatus } =
  await import('./run-progress.js');

function fixRun(transport: 'native' | 'tmux', status: AgentContext['status'] = 'blocked'): Run {
  return {
    ...makeRun({ status: 'fixing' }),
    transport,
    steps: [{ name: 'dispatch', status: 'done' }],
    agentContexts: [
      {
        id: 'fix',
        role: 'review-fix',
        runId: 'run-1',
        slotId: 'slot-1',
        label: 'Fix',
        target: { target: '%owned', session: 'owned', paneId: '%owned' },
        runner: 'codex',
        status,
        nativeCommandId: 'command-1',
        promptDeliveryStartedAt: '2026-10-12T00:00:00.000Z',
        promptAcceptance: {
          deliveryStartedAt: '2026-10-12T00:00:00.000Z',
          turnToken: 'turn-1',
          runner: 'codex',
          sessionId: 'session-1',
          sessionPath: '/tmp/session-1',
          observedAt: 1,
        },
      },
    ],
  };
}

const slot = { slotId: 'slot-1', remoteRepo: '/tmp/owned' } as SlotVars;
const reading = <T>(value: T) => ({
  value,
  confidence: 'high' as const,
  source: 'hook' as const,
  observedAt: Date.now(),
});

for (const transport of ['native', 'tmux'] as const) {
  test(`${transport} terminal blocked fix preserves structured idle and waiting`, async () => {
    const run = fixRun(transport);
    for (const kind of ['idle', 'awaiting-input'] as const) {
      const progress = await readRunProgress(run, {
        native: async (_id, role) =>
          ({
            session: { state: role === 'review-fix' && kind !== 'idle' ? 'waiting' : 'idle' },
          }) as NativeSessionReadResult,
        nativeFixActive: async () => false,
        slot: async () => slot,
        target: async (_slot, selector) => ({
          target: selector?.role === 'review-fix' ? '%owned' : '%primary',
          session: 'owned',
        }),
        activity: async (_vars, target) => reading(target === '%owned' ? kind : 'idle'),
        turn: async () => reading('idle'),
        turnActive: async () => false,
      });
      assert.equal(progress.kind, kind);
    }
  });

  test(`${transport} fixing requires the exact accepted active turn`, async () => {
    const run = fixRun(transport, 'working');
    for (const active of [false, true]) {
      const progress = await readRunProgress(run, {
        native: async (_id, role) =>
          ({
            session: { state: role === 'review-fix' ? 'running' : 'idle' },
          }) as NativeSessionReadResult,
        nativeFixActive: async () => active,
        slot: async () => slot,
        target: async (_slot, selector) => ({
          target: selector?.role === 'review-fix' ? '%owned' : '%primary',
          session: 'owned',
        }),
        activity: async (_vars, target) => reading(target === '%owned' ? 'tool-running' : 'idle'),
        turn: async (_vars, target) => reading(target === '%owned' ? 'active' : 'idle'),
        turnActive: async (_vars, _target, _runner, token) => {
          assert.equal(token, 'turn-1');
          return active;
        },
      });
      assert.equal(progress.kind, active ? 'making-progress' : 'unproven');
      assert.equal(
        runDecisionWaitingStatus(run, progress, 'human_gate'),
        active ? 'fixing' : 'reconciling',
      );
    }
  });
}

test('pane-only progress cannot establish idle or fixing', async () => {
  const run = fixRun('tmux');
  const progress = await readRunProgress(run, {
    slot: async () => slot,
    target: async (_slot, selector) => ({
      target: selector?.role === 'review-fix' ? '%owned' : '%primary',
      session: 'owned',
    }),
    activity: async () => ({ ...reading('idle'), source: 'pane' }),
    turn: async () => null,
  });
  assert.equal(progress.kind, 'unproven');
});

test('a ready idle no-change gate waits for its operator', () => {
  const run = makeRun({ status: 'monitoring' });
  assert.equal(
    runDecisionWaitingStatus(run, { kind: 'idle' }, 'no_change', {
      state: 'ready',
      reasons: [],
      identity: { runId: run.id, generation: 0 },
    }),
    'human-gating',
  );
});

test('confirmed stopped native failure permits recovery; uncertain shutdown does not', async () => {
  const run = fixRun('native');
  for (const stopped of [false, true]) {
    const progress = await readRunProgress(run, {
      native: async () =>
        ({ session: { state: 'failed', processStopped: stopped } }) as NativeSessionReadResult,
    });
    assert.equal(progress.kind, stopped ? 'idle' : 'unproven');
    assert.equal(
      runDecisionWaitingStatus(run, progress, 'native-worker-recovery'),
      stopped ? 'blocked' : 'reconciling',
    );
  }
});

test('the owned primary worker keeps progressing between turns while its background job runs', async () => {
  const run = fixRun('tmux');
  const context: AgentContext = {
    ...run.agentContexts![0],
    id: 'primary',
    role: 'primary',
    runner: 'claude',
  };
  for (const background of ['active', 'idle', 'unknown'] as const) {
    const progress = await readAgentContextProgress(run, context, {
      slot: async () => slot,
      target: async () => ({ target: '%owned', session: 'owned' }),
      taskProgress: async () => null,
      activity: async () => reading('idle'),
      turn: async () => reading('idle'),
      background: async () => reading(background),
    });
    assert.equal(
      progress.kind,
      background === 'active' ? 'making-progress' : background === 'idle' ? 'idle' : 'unproven',
    );
    assert.equal(
      runDecisionWaitingStatus(run, progress, 'interactive_handoff'),
      background === 'active' ? 'monitoring' : background === 'idle' ? 'blocked' : 'reconciling',
    );
  }
});

test('a reviewer whose native session was closed and released does not keep the worker busy', async () => {
  // 22b57685: the worker is idle at its prompt; a blocked reviewer's session was closed
  // (04:30Z) and released (07:24Z), and reading it made the whole run unproven.
  const run: Run = {
    ...makeRun({ status: 'reconciling' }),
    transport: 'tmux',
    steps: [{ name: 'dispatch', status: 'done' }],
    agentContexts: [
      {
        id: 'dev',
        role: 'dev',
        runId: 'run-1',
        slotId: 'slot-1',
        label: 'Worker',
        target: { target: 'audiolab-4:dev', session: 'audiolab-4', paneId: '%24' },
        runner: 'claude',
        status: 'waiting',
      },
      {
        id: 'rev-closed',
        role: 'review',
        runId: 'run-1',
        slotId: 'slot-1',
        label: 'Reviewer',
        runner: 'claude',
        status: 'blocked',
        nativeSession: {
          sessionId: 'reviewer-session',
          commandId: 'review-command',
          generation: 'review-generation',
          leaseId: 'lease',
          executionNodeId: 'node',
          ownerPrincipalId: 'owner',
          closedAt: '2026-10-31T04:30:30.359Z',
          releasedAt: '2026-10-31T07:24:05.889Z',
        },
      },
    ],
  };
  let nativeReads = 0;
  const progress = await readRunProgress(run, {
    slot: async () => slot,
    target: async () => ({ target: 'audiolab-4:dev', session: 'audiolab-4' }),
    taskProgress: async () => null,
    activity: async () => reading('idle'),
    turn: async () => reading('idle'),
    background: async () => reading('idle'),
    native: async () => {
      nativeReads++;
      throw new Error('Native worker session, generation or task lease changed');
    },
  });
  assert.equal(progress.kind, 'idle');
  assert.equal(nativeReads, 0, 'a released session is not read');
});

test('a worker still launching at a handoff keeps its unconfirmed progress', async () => {
  const run = fixRun('tmux', 'launching');
  run.flowType = 'fix-bug';
  const context = run.agentContexts![0]!;
  context.role = 'fix-bug';
  context.target = { target: 'owned:bugfix', session: 'owned', paneId: '%288' };
  run.steps = [...run.steps, { name: 'finalize', status: 'running' }];
  let retainedReads = 0;
  const progress = await readRunProgress(run, {
    slot: async () => slot,
    target: async () => ({ target: '%288', session: 'owned' }),
    taskProgress: async () => null,
    activity: async () => null,
    turn: async () => null,
    background: async () => null,
    retainedTarget: async () => {
      retainedReads++;
      return { state: 'absent' };
    },
  });
  assert.equal(progress.kind, 'unproven');
  assert.equal(retainedReads, 0, 'a runner not started yet is not read as exited');
});

test('a publication gate recovers only a confirmed vanished worker', async () => {
  const run = fixRun('tmux', 'waiting');
  run.flowType = 'fix-bug';
  const context = run.agentContexts![0]!;
  context.role = 'fix-bug';
  context.runnerSessionId = 'saved-session';
  context.runnerSessionPath = '/tmp/saved-session.jsonl';
  context.target = { target: 'owned:bugfix', session: 'owned', paneId: '%288' };
  run.status = 'reconciling';
  run.decisions = [
    {
      id: 'gate',
      type: 'engine_human_gate',
      title: 'Gate',
      description: '',
      actions: [],
      createdAt: '2026-10-30T00:00:00Z',
      payload: {
        kind: 'ready',
        prNumber: null,
        repo: null,
        branch: 'fix',
        diffStat: { files: 0, additions: 0, deletions: 0 },
        workerReport: '',
      },
    },
  ];
  for (const present of [false, true]) {
    const progress = await readRunProgress(run, {
      slot: async () => slot,
      target: async () => ({ target: '%288', session: 'owned' }),
      taskProgress: async () => null,
      activity: async () => null,
      turn: async () => null,
      background: async () => null,
      retainedTarget: async () =>
        present ? { state: 'unknown', reason: 'node unreachable' } : { state: 'absent' },
    });
    assert.equal(progress.kind, present ? 'unproven' : 'idle');
    assert.equal(
      runDecisionWaitingStatus(run, progress, 'human_gate'),
      present ? 'reconciling' : 'human-gating',
    );
  }
  run.decisions = [];
  let retainedReads = 0;
  const progress = await readRunProgress(run, {
    slot: async () => slot,
    target: async () => ({ target: '%288', session: 'owned' }),
    taskProgress: async () => null,
    activity: async () => null,
    turn: async () => null,
    background: async () => null,
    retainedTarget: async () => {
      retainedReads++;
      return { state: 'absent' };
    },
  });
  assert.equal(progress.kind, 'unproven');
  assert.equal(retainedReads, 0, 'ordinary monitoring keeps its existing recovery policy');
});

test('COMPLETE and FINALIZE recover only a confirmed vanished worker', async () => {
  const run = fixRun('tmux', 'working');
  run.flowType = 'fix-bug';
  const context = run.agentContexts![0]!;
  context.role = 'fix-bug';
  context.runnerSessionId = 'saved-session';
  context.runnerSessionPath = '/tmp/saved-session.jsonl';
  context.target = { target: 'owned:bugfix', session: 'owned', paneId: '%0' };
  const readers = (state: 'absent' | 'unknown') => ({
    slot: async () => slot,
    target: async () => ({ target: '%0', session: 'owned' }),
    taskProgress: async () => null,
    activity: async () => null,
    turn: async () => null,
    background: async () => null,
    retainedTarget: async () =>
      state === 'absent'
        ? { state: 'absent' as const }
        : { state: 'unknown' as const, reason: 'node unreachable' },
  });
  for (const settling of [
    [{ name: 'complete', status: 'running' }],
    // An artifact-only run skips its gate and rechecks readiness in FINALIZE.
    [
      { name: 'complete', status: 'done' },
      { name: 'human-gate', status: 'skipped' },
      { name: 'finalize', status: 'running' },
    ],
  ] as Run['steps'][]) {
    run.steps = [{ name: 'monitor', status: 'done' }, ...settling];
    assert.equal((await readRunProgress(run, readers('absent'))).kind, 'idle');
    assert.equal((await readRunProgress(run, readers('unknown'))).kind, 'unproven');
  }
  run.steps = [
    { name: 'monitor', status: 'running' },
    { name: 'complete', status: 'pending' },
  ];
  assert.equal(
    (await readRunProgress(run, readers('absent'))).kind,
    'unproven',
    'monitoring keeps its existing recovery policy',
  );
});

test('a rehosted publication worker is observed in its exact resumed pane', async () => {
  const run = fixRun('tmux', 'waiting');
  const context = run.agentContexts![0]!;
  run.decisions = [
    {
      id: 'gate',
      type: 'engine_human_gate',
      title: 'Gate',
      description: '',
      actions: [],
      createdAt: '2026-10-30T00:00:00Z',
      payload: {
        kind: 'ready',
        prNumber: null,
        repo: null,
        branch: 'fix',
        diffStat: { files: 0, additions: 0, deletions: 0 },
        workerReport: '',
      },
    },
  ];
  context.role = 'primary';
  context.target = { target: '%1', session: 'owned', paneId: '%1' };
  for (const active of [false, true]) {
    let probes = 0;
    const progress = await readAgentContextProgress(run, context, {
      slot: async () => slot,
      target: async () => ({ target: '%owned', session: 'owned' }),
      taskProgress: async () => null,
      activity: async (_vars, target) =>
        target === '%new' ? reading(active ? 'tool-running' : 'idle') : null,
      turn: async (_vars, target) =>
        target === '%new' ? reading(active ? 'active' : 'idle') : null,
      background: async (_vars, target) => (target === '%new' ? reading('idle') : null),
      retainedTarget: async () => {
        probes++;
        return { state: 'present', target: '%new' };
      },
    });
    assert.equal(progress.kind, active ? 'making-progress' : 'idle');
    assert.equal(probes, 1);
  }
});

function completedHandoff(): Run {
  const run = makeRun({
    id: 'chained-completion',
    flowType: 'pr-complete',
    status: 'completing',
    slotId: 'slot-1',
  });
  const primary: AgentContext = {
    id: 'primary',
    role: 'primary',
    label: 'Primary',
    status: 'working',
    runId: run.id,
    slotId: run.slotId,
    target: null,
    taskFile: null,
    signalFile: null,
    runner: 'claude',
    runnerSessionId: null,
    runnerSessionPath: null,
  };
  const worker: AgentContext = {
    id: 'dev',
    role: 'dev',
    label: 'Worker',
    status: 'working',
    runId: run.id,
    slotId: run.slotId,
    runner: 'claude',
    target: { session: 'owned', window: 'dev', pane: '%419', target: 'owned:dev' },
    runnerSessionId: 'worker-session',
    runnerSessionPath: '/tmp/worker-session.jsonl',
    signalAttemptId: 'worker-attempt',
    taskFile: 'tasks/owned/TASK.md',
    signalFile: 'tasks/owned/SIGNAL.json',
  };
  return {
    ...run,
    agentContexts: [primary, worker],
    steps: [
      { name: 'dispatch', status: 'done' },
      {
        name: 'monitor',
        status: 'done',
        outputs: { workerSignal: { status: 'complete', attemptId: 'worker-attempt' } },
      },
      { name: 'complete', status: 'running' },
    ],
  };
}

const handedOffReaders = (kind: 'idle' | 'active' | 'unknown') => ({
  slot: async () => slot,
  taskProgress: async () => null,
  target: async (_slot: string, selector?: AgentContextSelector) => ({
    target: selector?.contextId === 'primary' ? '%empty' : '%419',
    session: 'owned',
  }),
  activity: async (_vars: SlotVars, target: string) =>
    target === '%419' && kind !== 'unknown'
      ? reading(kind === 'active' ? ('tool-running' as const) : ('idle' as const))
      : null,
  turn: async (_vars: SlotVars, target: string) =>
    target === '%419' && kind !== 'unknown'
      ? reading(kind === 'active' ? ('active' as const) : ('idle' as const))
      : null,
  background: async (_vars: SlotVars, target: string) =>
    target === '%419' && kind !== 'unknown' ? reading('idle' as const) : null,
  retainedTarget: async () => ({
    state: 'unknown' as const,
    reason: 'Runner operation is unconfirmed',
  }),
});

test('completed handoff observes the recorded worker instead of an empty primary placeholder', async () => {
  const run = completedHandoff();
  const observed: Array<string | null | undefined> = [];
  const idle = handedOffReaders('idle');
  assert.equal(
    (
      await readRunProgress(run, {
        ...idle,
        target: async (slot, selector) => {
          observed.push(selector?.contextId);
          return idle.target(slot, selector);
        },
      })
    ).kind,
    'idle',
  );
  assert.deepEqual(observed, ['dev'], 'an empty primary placeholder is not a second execution');
  assert.equal((await readRunProgress(run, handedOffReaders('active'))).kind, 'making-progress');
  assert.equal((await readRunProgress(run, handedOffReaders('unknown'))).kind, 'unproven');
});

test('completed handoff requires one exact attempt owner and never drops real uncertain work', async () => {
  for (const changed of [
    'attempt',
    'launching',
    'owned-primary',
    'delivery',
    'ambiguous',
  ] as const) {
    const run = completedHandoff();
    const primary = run.agentContexts![0]!;
    const worker = run.agentContexts![1]!;
    if (changed === 'attempt') worker.signalAttemptId = 'another-attempt';
    if (changed === 'launching') primary.status = 'launching';
    if (changed === 'owned-primary')
      primary.target = { session: 'owned', target: '%422', paneId: '%422' };
    if (changed === 'delivery') run.steps[0]!.outputs = { promptDeliveryUncertain: true };
    if (changed === 'ambiguous') run.agentContexts!.push({ ...worker, id: 'another-worker' });
    assert.equal((await readRunProgress(run, handedOffReaders('idle'))).kind, 'unproven', changed);
  }
  const monitoring = completedHandoff();
  monitoring.steps = [
    { name: 'monitor', status: 'running' },
    { name: 'complete', status: 'pending' },
  ];
  assert.equal((await readRunProgress(monitoring, handedOffReaders('idle'))).kind, 'unproven');
});

test('a completed handoff canonicalizes a recorded legacy pane before confirming runner exit', async () => {
  const run = completedHandoff();
  const worker = run.agentContexts![1]!;
  run.agentContexts = [{ ...worker, id: 'primary', role: 'primary' }];
  for (const state of ['absent', 'unknown'] as const) {
    let reads = 0;
    const progress = await readRunProgress(run, {
      ...handedOffReaders('unknown'),
      retainedTarget: async (_vars, context) => {
        reads++;
        assert.equal(context.target?.paneId, '%419');
        return state === 'absent' ? { state } : { state, reason: 'Process inventory unavailable' };
      },
    });
    assert.equal(reads, 1);
    assert.equal(progress.kind, state === 'absent' ? 'idle' : 'unproven');
  }
  assert.equal(
    run.agentContexts[0]?.target?.paneId,
    undefined,
    'reading never rewrites stored context',
  );
});

test('native pending approval requests report awaiting-input even when session state still reads running', async () => {
  const approvalEvent = {
    sessionId: 'session-1',
    generation: 'gen-1',
    sequence: 5,
    at: '2026-12-09T00:00:00.000Z',
    type: 'approval.requested' as const,
    nativeId: 'req-1',
    request: { id: 'gen-1:req-1', title: 'Allow runner action?', detail: 'Read' },
  };
  const session: NativeSessionReadResult['session'] = {
    id: 'session-1',
    generation: 'gen-1',
    workerLeaseId: 'lease-1',
    ownerPrincipalId: 'owner',
    executionNodeId: 'local',
    runner: 'claude',
    nativeSessionId: 'conv-1',
    accountContextId: 'account-1',
    cwd: '/tmp/owned',
    executable: 'claude',
    version: '1.0.0',
    mode: 'default',
    accountMode: 'native',
    state: 'running',
    processPid: 1234,
    hostPid: 1233,
    processStopped: false,
    capabilities: {
      modes: ['default'],
      streaming: true,
      tools: true,
      approvals: true,
      questions: true,
      interrupt: true,
      resume: true,
    },
  };
  for (const role of ['primary', 'review-fix'] as const) {
    const run = fixRun('native', 'working');
    run.status = role === 'primary' ? 'monitoring' : 'fixing';
    run.agentContexts![0]!.role = role;
    const pendingProgress = await readRunProgress(run, {
      native: async (): Promise<NativeSessionReadResult> => ({
        session,
        events: [approvalEvent],
        cursor: 5,
        hasMore: false,
        commands: [],
        pendingRequests: [approvalEvent],
      }),
      nativeFixActive: async () => true,
    });
    assert.equal(pendingProgress.kind, 'awaiting-input', role);
    assert.equal(
      runDecisionWaitingStatus(run, pendingProgress, 'interactive_handoff'),
      'blocked',
      role,
    );

    const resumedProgress = await readRunProgress(run, {
      native: async (): Promise<NativeSessionReadResult> => ({
        session,
        events: [],
        cursor: 6,
        hasMore: false,
        commands: [],
        pendingRequests: [],
      }),
      nativeFixActive: async () => true,
    });
    assert.equal(resumedProgress.kind, 'making-progress', role);
  }
});

test('native context-too-large snapshot reports awaiting-input and blocks immediately', async () => {
  const session: NativeSessionReadResult['session'] = {
    id: 'session-413',
    generation: 'gen-1',
    workerLeaseId: 'lease-1',
    ownerPrincipalId: 'owner',
    executionNodeId: 'local',
    runner: 'pi',
    nativeSessionId: 'conv-413',
    accountContextId: 'account-1',
    cwd: '/tmp/owned',
    executable: 'pi',
    version: '1.0.0',
    mode: 'default',
    accountMode: 'native',
    state: 'idle',
    errorCode: 'context-too-large',
    error: '413 ContentTooLarge: payload exceeds limit',
    processPid: 1234,
    hostPid: 1233,
    processStopped: false,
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
  const run = fixRun('native', 'working');
  run.status = 'monitoring';
  const progress = await readRunProgress(run, {
    native: async (): Promise<NativeSessionReadResult> => ({
      session,
      events: [],
      cursor: 2,
      hasMore: false,
      commands: [],
      pendingRequests: [],
    }),
  });
  assert.equal(progress.kind, 'awaiting-input');
  assert.equal(progress.reason, 'context-too-large');
  assert.equal(runDecisionWaitingStatus(run, progress, 'context_too_large'), 'blocked');
});
