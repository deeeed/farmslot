import assert from 'node:assert/strict';
import test from 'node:test';

import {
  NATIVE_WORKER_ENSURE,
  NATIVE_WORKER_TRANSFER,
  type RefreshAndRehydrateClient,
} from '@farmslot/agent-runtime/native';
import {
  type AgentContext,
  Methods,
  type NativeSessionCreateParams,
  type NativeSessionInfo,
  type Run,
} from '@farmslot/protocol';

import { makeRun } from '../../run-engine/test-fixtures.js';

import {
  nodeLaunchRelease,
  nodeReleasedSessions,
  refreshGatewayLocalNativeHost,
  sessionsNeedingAPerson,
} from './host-refresh.js';

const context = (
  role: AgentContext['role'],
  sessionId: string,
  executionNodeId = 'local',
): AgentContext => ({
  id: `${role}-${sessionId}`,
  role,
  label: role,
  status: 'idle',
  slotId: 'macwork-mmt-2',
  runId: 'run',
  nativeSession: {
    sessionId,
    executionNodeId,
    ownerPrincipalId: 'farm-automation',
    leaseId: 'lease',
    commandId: 'command',
  },
});

/** makeRun keeps only its own fields; contexts and the workspace target are set after. */
function run(overrides: Partial<Run>, extra: Pick<Run, 'agentContexts'> & Partial<Run>): Run {
  return Object.assign(makeRun(overrides), extra);
}

function needingAPerson(runs: Run[], ids: string[]) {
  return sessionsNeedingAPerson(
    runs,
    ids.map((id) => ({ id })),
  );
}

test('an active run’s own worker, CI fix and static review workspace keep the host; reviewers and review fixes do not', () => {
  const pipeline = run(
    { id: '2137ec52-6d2f-4cad-80f9-a60766346929', status: 'blocked' },
    {
      agentContexts: [
        context('dev', 'worker'),
        context('primary', 'primary-worker'),
        context('fix-bug', 'fix-bug-worker'),
        context('review', 'reviewer'),
        context('review-fix', 'review-fixer'),
        context('ci-fix', 'ci-fixer'),
      ],
    },
  );
  const workspace = run(
    { id: 'aaaabbbb-0000-0000-0000-000000000000', status: 'reviewing' },
    {
      agentContexts: [context('review', 'workspace')],
      reviewWorkspaceTarget: { machine: 'macwork' },
    },
  );

  assert.deepEqual(
    [
      ...needingAPerson(
        [pipeline, workspace],
        [
          'worker',
          'primary-worker',
          'fix-bug-worker',
          'reviewer',
          'review-fixer',
          'ci-fixer',
          'workspace',
          'copilot',
        ],
      ),
    ],
    [
      ['worker', 'dev worker of run 2137ec52'],
      ['primary-worker', 'primary worker of run 2137ec52'],
      ['fix-bug-worker', 'fix-bug worker of run 2137ec52'],
      ['ci-fixer', 'ci-fix worker of run 2137ec52'],
      ['workspace', 'static review workspace of run aaaabbbb'],
    ],
  );
});

test('finished runs, other nodes and sessions not live on the host keep nothing', () => {
  const done = run({ status: 'done' }, { agentContexts: [context('dev', 'old-worker')] });
  const remote = run(
    { status: 'blocked' },
    { agentContexts: [context('dev', 'remote-worker', 'macpro')] },
  );
  const gone = run({ status: 'blocked' }, { agentContexts: [context('dev', 'stopped')] });

  assert.equal(needingAPerson([done, remote, gone], ['old-worker', 'remote-worker']).size, 0);
});

test('a node launch may stop its owner’s bound sessions there that no active run keeps', () => {
  const active = run(
    { id: '2137ec52-6d2f-4cad-80f9-a60766346929', status: 'blocked' },
    {
      agentContexts: [
        context('dev', 'worker', 'macpro'),
        context('review', 'reviewer', 'macpro'),
        context('review', 'local-reviewer'),
      ],
    },
  );
  const done = run({ status: 'done' }, { agentContexts: [context('dev', 'old-worker', 'macpro')] });
  const otherOwner = context('review', 'foreign', 'macpro');
  otherOwner.nativeSession!.ownerPrincipalId = 'someone-else';
  const foreign = run({ status: 'blocked' }, { agentContexts: [otherOwner] });

  assert.deepEqual(nodeReleasedSessions([active, done, foreign], 'macpro', 'farm-automation'), [
    'reviewer',
    'old-worker',
  ]);
  // A session an active run keeps is kept even when a finished run also bound it.
  const reused = run(
    { status: 'done' },
    { agentContexts: [context('review', 'worker', 'macpro')] },
  );
  assert.deepEqual(nodeReleasedSessions([reused, active], 'macpro', 'farm-automation'), [
    'reviewer',
  ]);
});

test('an ensure’s own session is never on its release list; a transfer’s is', () => {
  const finished = run(
    { status: 'done' },
    {
      agentContexts: [context('review', 'target', 'macpro'), context('review', 'other', 'macpro')],
    },
  );
  const release = (method: string) =>
    nodeLaunchRelease([finished], 'macpro', 'farm-automation', method, { sessionId: 'target' });
  assert.deepEqual(release(Methods.NATIVE_SESSION_ENSURE), ['other']);
  assert.deepEqual(release(NATIVE_WORKER_ENSURE), ['other']);
  assert.deepEqual(release(NATIVE_WORKER_TRANSFER), ['target', 'other']);
});

function makeNativeSession(overrides: Partial<NativeSessionInfo> = {}): NativeSessionInfo {
  return {
    id: 'copilot-c8c9669e',
    generation: 'gen-1',
    hostPid: 4242,
    runner: 'codex',
    model: 'gpt-5.4',
    nativeSessionId: 'thread-copilot-1',
    ownerPrincipalId: 'owner-1',
    executionNodeId: 'local',
    accountContextId: 'native-local:owner-1',
    cwd: '/tmp/repo',
    executable: '/usr/local/bin/codex',
    version: '1.0.0',
    mode: 'default',
    approvalMode: 'ask',
    accountMode: 'native',
    state: 'idle',
    processStopped: false,
    capabilities: {
      modes: ['default', 'plan'],
      streaming: true,
      tools: true,
      approvals: true,
      questions: true,
      interrupt: true,
      resume: true,
    },
    ...overrides,
  };
}

test('refreshGatewayLocalNativeHost warms the replacement host and re-hydrates idle Co-Pilot and standalone sessions', async () => {
  const copilot = makeNativeSession({
    id: 'copilot-c8c9669e',
    nativeSessionId: 'thread-copilot-1',
    approvalMode: 'bypass',
  });
  const standalone = makeNativeSession({
    id: 'chat-2',
    name: 'sparks',
    nativeSessionId: 'thread-chat-2',
  });
  const warmReviewer = makeNativeSession({
    id: 'reviewer-1',
    workerManaged: true,
    nativeSessionId: 'thread-reviewer-1',
  });
  const activeDev = makeNativeSession({
    id: 'dev-1',
    workerManaged: true,
    nativeSessionId: 'thread-dev-1',
  });

  const activeRun = run(
    { id: '2137ec52-6d2f-4cad-80f9-a60766346929', status: 'blocked' },
    { agentContexts: [context('dev', 'dev-1'), context('review', 'reviewer-1')] },
  );
  const workerPolicy = async (workers: NativeSessionInfo[]) =>
    sessionsNeedingAPerson([activeRun], workers);

  const created: NativeSessionCreateParams[] = [];
  const rehydratedIds: string[] = [];
  const logs: Array<{ level: 'info' | 'warn'; message: string }> = [];
  let warmCount = 0;
  let live: NativeSessionInfo[] = [copilot, activeDev];

  const client: RefreshAndRehydrateClient = {
    refreshStaleHost: async (policy) => {
      const kept = policy ? await policy(live) : new Map<string, string>();
      if (kept.size > 0) {
        return {
          refreshed: false,
          busy: [...kept.entries()].map(([id, reason]) => `${id} (${reason})`),
        };
      }
      return { refreshed: true, busy: [] };
    },
    warm: async () => {
      warmCount += 1;
    },
    create: async (_owner, params) => {
      created.push(params);
      const original = [copilot, standalone].find(
        (item) => item.nativeSessionId === params.resumeSessionId,
      )!;
      return { ...original, generation: 'gen-2', state: 'idle', processStopped: false };
    },
  };

  // Active run worker keeps the host and logs a wait notice.
  const waiting = await refreshGatewayLocalNativeHost(client, {
    workerKeepPolicy: workerPolicy,
    onLog: (level, message) => logs.push({ level, message }),
  });
  assert.equal(waiting.refreshed, false);
  assert.equal(warmCount, 0);
  assert.equal(created.length, 0);
  assert.ok(logs.some((entry) => entry.level === 'warn' && entry.message.includes('dev-1')));

  // When only Co-Pilot, standalone chat, and warm reviewer are idle -> refreshes, warms, and re-hydrates Co-Pilot + standalone chat.
  live = [copilot, standalone, warmReviewer];
  const result = await refreshGatewayLocalNativeHost(client, {
    workerKeepPolicy: workerPolicy,
    onRehydrated: (session) => {
      rehydratedIds.push(session.id);
    },
    onLog: (level, message) => logs.push({ level, message }),
  });
  assert.deepEqual(result, {
    refreshed: true,
    busy: [],
    warmed: true,
    rehydrateAttempted: 2,
    rehydrated: 2,
  });
  assert.equal(warmCount, 1);
  assert.deepEqual(
    created.map((params) => params.resumeSessionId),
    ['thread-copilot-1', 'thread-chat-2'],
  );
  assert.equal(created[0].approvalMode, 'bypass');
  assert.deepEqual(rehydratedIds, ['copilot-c8c9669e', 'chat-2']);
});
