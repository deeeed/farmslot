import assert from 'node:assert/strict';
import test from 'node:test';

import type { AgentContext, WorkerSignalProbeResult } from '@farmslot/protocol';

import '../runtime/mock-pty.test-support.js';

import type {
  ObservabilityReading,
  RunnerSessionDeliveryState,
} from '../runners/observability-types.js';
import { RunnerExecutionError } from '../runners/runner-execution-error.js';
import { makeVars } from '../runners/test-fixtures.js';

import { checkAgentLive } from './run-monitor.js';
import { makeRun } from './test-fixtures.js';
import { agentsWithoutExitEvidence, type WorkerExitReaders } from './worker-exit-evidence.js';

const running: WorkerSignalProbeResult = {
  ok: false,
  code: 'non_terminal',
  message: 'SIGNAL.json exists but status is "running".',
  signalFile: 'SIGNAL.json',
};

function agent(status: AgentContext['status']): AgentContext {
  return {
    id: 'fix-bug',
    role: 'fix-bug',
    label: 'Fix bug',
    runner: 'pi',
    status,
    slotId: null,
    runId: 'ce1c5583',
  };
}

function evidence(contexts: AgentContext[], readers: Partial<WorkerExitReaders>) {
  return agentsWithoutExitEvidence(
    { ...makeRun({ slotId: 'macpro-mm-5' }), agentContexts: contexts },
    readers,
  );
}

test('a live agent without a signal or an exit has no exit evidence', async () => {
  for (const status of ['working', 'unknown'] as const) {
    assert.deepEqual(
      await evidence([agent('working')], {
        signal: async () => running,
        liveness: async () => status,
      }),
      ['fix-bug'],
    );
  }
});

test('a terminal signal or a gone process or pane is exit evidence', async () => {
  const cases: Array<Partial<WorkerExitReaders>> = [
    {
      signal: async () => ({ ...running, ok: true, code: 'ready' }),
      liveness: async () => 'working',
    },
    { signal: async () => running, liveness: async () => 'no-tmux' },
    { signal: async () => running, liveness: async () => 'idle' },
  ];
  for (const readers of cases) assert.deepEqual(await evidence([agent('working')], readers), []);
});

test('a failure the runner reported is no exit evidence: its process is still at its prompt', async () => {
  const still = await evidence([agent('working')], {
    signal: async () => running,
    liveness: async () => {
      throw new RunnerExecutionError('OAuth refresh failed for anthropic: invalid_grant');
    },
  });
  assert.equal(still.length, 1);
});

test('a turn ended on a dropped model connection is no exit evidence', async () => {
  const pane = {
    slot: async () => makeVars(),
    target: async () => ({ target: 'fixture:dev', session: 'fixture' }),
    exec: async () => ({ exitCode: 0, stdout: '42\n', stderr: '' }),
    process: async () => ({ state: 'present' as const, pid: '99' }),
    turn: async (): Promise<ObservabilityReading<RunnerSessionDeliveryState>> => ({
      value: 'idle',
      source: 'hook',
      confidence: 'high',
      observedAt: Date.now(),
      failure: 'terminated',
      failureKind: 'transport',
    }),
  };
  assert.deepEqual(
    await evidence([agent('working')], {
      signal: async () => running,
      liveness: (slotId, runner, runId, role, contextId) =>
        checkAgentLive(slotId, runner, runId, role, contextId, pane),
    }),
    ['fix-bug'],
  );
});

test('agents recorded as finished need no evidence', async () => {
  assert.deepEqual(
    await evidence([agent('complete'), agent('failed'), agent('idle')], {
      signal: async () => assert.fail('finished agents are not probed'),
      liveness: async () => assert.fail('finished agents are not probed'),
    }),
    [],
  );
});

test('an unlaunched or released native worker context has no running process to leave behind', async () => {
  const unlaunched: AgentContext = { ...agent('launching'), runner: 'claude' };
  const released: AgentContext = {
    ...agent('working'),
    runner: 'claude',
    nativeSession: {
      sessionId: 'sess-1',
      leaseId: 'lease-1',
      commandId: 'cmd-1',
      ownerPrincipalId: 'farm-automation',
      executionNodeId: 'macwork',
      stateDirectory: '/tmp/sess-1',
      launchDigest: 'digest-1',
      effort: 'high',
      safetyTier: 'dangerous',
      launchRequestedAt: '2026-12-06T13:00:00.000Z',
      releasedAt: '2026-12-06T13:05:00.000Z',
    },
  };
  let probed = false;
  assert.deepEqual(
    await agentsWithoutExitEvidence(
      {
        ...makeRun({ slotId: 'macwork-mmedev-4' }),
        transport: 'native',
        agentContexts: [unlaunched, released],
      },
      {
        signal: async () => {
          probed = true;
          return running;
        },
        liveness: async () => {
          probed = true;
          return 'unknown';
        },
      },
    ),
    [],
  );
  assert.equal(probed, false);
});

test('a native worker context with a launch-requested session binding is still probed', async () => {
  const bound: AgentContext = {
    ...agent('launching'),
    runner: 'claude',
    nativeSession: {
      sessionId: 'sess-2',
      leaseId: 'lease-2',
      commandId: 'cmd-2',
      ownerPrincipalId: 'farm-automation',
      executionNodeId: 'macwork',
      stateDirectory: '/tmp/sess-2',
      launchDigest: 'digest-2',
      effort: 'high',
      safetyTier: 'dangerous',
      launchRequestedAt: '2026-12-06T13:00:00.000Z',
    },
  };
  assert.deepEqual(
    await agentsWithoutExitEvidence(
      {
        ...makeRun({ slotId: 'macwork-mmedev-4' }),
        transport: 'native',
        agentContexts: [bound],
      },
      {
        signal: async () => running,
        liveness: async () => 'unknown',
      },
    ),
    ['fix-bug'],
  );
});
