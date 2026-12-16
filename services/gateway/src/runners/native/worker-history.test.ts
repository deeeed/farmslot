import assert from 'node:assert/strict';
import test from 'node:test';

import {
  type AgentContext,
  Methods,
  type NativeWorkerControlTarget,
  type NativeWorkerSessionBinding,
  type Run,
} from '@farmslot/protocol';

import { nativeWorkerHistoryBinding, resolveNativeWorkerHistoryRead } from './worker-history.js';

const binding: NativeWorkerSessionBinding = {
  sessionId: 'session',
  leaseId: 'old-lease',
  generation: 'generation',
  executionNodeId: 'local',
  ownerPrincipalId: 'owner',
  commandId: 'command',
  releasedAt: 'released',
};
const target: NativeWorkerControlTarget = {
  runId: 'run',
  contextId: 'fix',
  leaseId: binding.leaseId,
  generation: binding.generation!,
};
const owner = {
  id: 'owner',
  runId: 'run',
  slotId: 'slot',
  nativeSession: { ...binding, leaseId: 'new-lease' },
  nativeSessionHistory: [binding],
} as AgentContext;
const context = {
  id: 'fix',
  runId: 'run',
  slotId: 'slot',
  nativeSessionOwner: {
    contextId: owner.id,
    sessionId: binding.sessionId,
    leaseId: binding.leaseId,
  },
} as AgentContext;
const run = {
  id: 'run',
  transport: 'native',
  status: 'monitoring',
  agentContexts: [owner, context],
} as Run;

test('task history resolves an exact archived owner lease without adopting its successor', () => {
  assert.deepEqual(nativeWorkerHistoryBinding(run, target), { binding, readOnly: true });
  assert.equal(nativeWorkerHistoryBinding(run, { ...target, leaseId: 'new-lease' }), undefined);
  assert.equal(nativeWorkerHistoryBinding(run, { ...target, generation: 'other' }), undefined);
  assert.equal(
    nativeWorkerHistoryBinding(
      { ...run, agentContexts: [{ ...owner, nativeSessionHistory: [] }, context] },
      target,
    ),
    undefined,
  );
  assert.equal(
    nativeWorkerHistoryBinding(
      { ...run, agentContexts: [owner, { ...context, slotId: 'other' }] },
      target,
    ),
    undefined,
  );
  assert.equal(
    nativeWorkerHistoryBinding(
      { ...run, agentContexts: [owner, { ...context, nativeSession: binding }] },
      target,
    ),
    undefined,
  );
});

test('a released attempt serves its subagent reads but never another owner or lease', () => {
  const params = { sessionId: binding.sessionId, executionNodeId: 'local' };
  const subagentRead = Methods.NATIVE_SESSION_SUBAGENT_READ;
  assert.deepEqual(resolveNativeWorkerHistoryRead(run, target, subagentRead, params), {
    binding,
    readOnly: true,
  });
  assert.throws(
    () =>
      resolveNativeWorkerHistoryRead(
        { ...run, nativeOwnerPrincipalId: 'someone-else' },
        target,
        subagentRead,
        params,
      ),
    /unavailable or stale/,
  );
  assert.throws(
    () =>
      resolveNativeWorkerHistoryRead(
        run,
        { ...target, leaseId: 'stale-lease' },
        subagentRead,
        params,
      ),
    /unavailable or stale/,
  );
  assert.throws(
    () =>
      resolveNativeWorkerHistoryRead(run, target, subagentRead, {
        ...params,
        sessionId: 'other-session',
      }),
    /unavailable or stale/,
  );
  // A released attempt has no current workspace to read.
  assert.throws(
    () =>
      resolveNativeWorkerHistoryRead(run, target, Methods.NATIVE_SESSION_WORKSPACE_READ, params),
    /Current workspace is unavailable/,
  );
});
