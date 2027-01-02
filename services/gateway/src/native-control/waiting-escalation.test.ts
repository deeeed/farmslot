import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import type { NativeSessionWait } from '@farmslot/agent-runtime/native/supervision';
import {
  emptyNativeSessionWorkLinks,
  type NativeSessionEvent,
  type NativeSessionSummary,
} from '@farmslot/protocol';

import type { SessionLinksRecord, SessionRef } from './session-links-store.js';

const testRoot = mkdtempSync(path.join(tmpdir(), 'farmslot-waiting-escalation-'));
Object.assign(process.env, {
  FARMSLOT_HOME: path.join(testRoot, 'home'),
  FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID: '',
});

const { NodeRequestNotAcceptedError } = await import('../fleet/node-transport-errors.js');
const { createGatewayAuthRuntime } = await import('../security/auth.js');
const { runWithSessionOriginator } = await import('../security/work-originator.js');
const { ensureSessionLinksRecord, setSessionLinksDirForTests } = await import('./session-links.js');
const { prepareNativeSendWithSender } = await import('./session-links-route.js');
const { formatWaitingEscalationMessage } = await import('./child-session-message.js');
const { initNativeWaitingEscalation, NativeWaitingEscalationMonitor } =
  await import('./waiting-escalation.js');

const auth = createGatewayAuthRuntime({ FARMSLOT_HOME: process.env.FARMSLOT_HOME });
const ownerA = auth.writer.createPrincipal(
  { type: 'person', displayName: 'Owner A' },
  [],
  'owner-a',
);
const ownerB = auth.writer.createPrincipal(
  { type: 'person', displayName: 'Owner B' },
  [],
  'owner-b',
);

test.after(() => {
  initNativeWaitingEscalation(false);
  setSessionLinksDirForTests(undefined);
  rmSync(testRoot, { recursive: true, force: true });
});

const PARENT_ID = '11111111-1111-4111-8111-111111111111';
const CHILD_ID = '22222222-2222-4222-8222-222222222222';
const OTHER_PARENT_ID = '33333333-3333-4333-8333-333333333333';
const TS = '2026-12-17T00:01:00Z';
const BASE_SUMMARY: NativeSessionSummary = {
  id: CHILD_ID,
  generation: 'gen-1',
  hostPid: 100,
  runner: 'scripted',
  nativeSessionId: 'ns-child',
  ownerPrincipalId: 'owner-a',
  executionNodeId: 'local',
  accountContextId: 'native-local:owner-a',
  cwd: '/workspace/app',
  executable: 'scripted',
  version: '1.0.0',
  mode: 'default',
  accountMode: 'native',
  state: 'idle',
  capabilities: {
    modes: ['default', 'plan'],
    streaming: true,
    tools: true,
    approvals: true,
    questions: true,
    interrupt: true,
    resume: true,
  },
};

const mkSummary = (o: Partial<NativeSessionSummary> = {}): NativeSessionSummary => ({
  ...BASE_SUMMARY,
  ...o,
});
const mkWait = (s: NativeSessionSummary): NativeSessionWait => ({
  id: s.id,
  name: s.name,
  runner: s.runner,
  ownerPrincipalId: s.ownerPrincipalId,
  executionNodeId: s.executionNodeId,
  ...(s.pendingRequestSince ? { pendingRequestSince: s.pendingRequestSince } : {}),
});
const mkRecord = (o: Partial<SessionLinksRecord> = {}): SessionLinksRecord => ({
  version: 1,
  sessionId: CHILD_ID,
  executionNodeId: 'local',
  ownerPrincipalId: 'owner-a',
  hierarchy: { parentSessionId: PARENT_ID, parentExecutionNodeId: 'local' },
  workLinks: emptyNativeSessionWorkLinks(),
  dismissedAutoLinks: [],
  autoOverflow: emptyNativeSessionWorkLinks(),
  updatedAt: TS,
  ...o,
});
const mkReq = (
  id: string,
  type: 'approval.requested' | 'question.requested' = 'question.requested',
  prompt = 'Proceed with deployment?',
): NativeSessionEvent => ({
  sessionId: CHILD_ID,
  sequence: 10,
  generation: 'gen-1',
  at: TS,
  type,
  request: {
    id,
    title: type === 'approval.requested' ? 'Run shell command' : 'Operator question',
    ...(type === 'question.requested'
      ? { questions: [{ id: 'q1', prompt, options: [{ label: 'Yes' }, { label: 'No' }] }] }
      : { detail: prompt }),
  },
});

function mkMonitor(opts: {
  records: SessionLinksRecord[];
  getSessions: () => NativeSessionSummary[];
  getPending: (id: string) => NativeSessionEvent[];
  onSend: (
    o: string,
    p: { executionNodeId: string; sessionId: string; commandId: string; text: string },
  ) => unknown;
  onRead?: (id: string) => void;
  listWaits?: (o: string, n: string) => Promise<readonly NativeSessionWait[]>;
}) {
  return new NativeWaitingEscalationMonitor({
    getRecords: () => opts.records,
    getRecord: (ref: SessionRef) =>
      opts.records.find(
        (r) => r.executionNodeId === ref.executionNodeId && r.sessionId === ref.sessionId,
      ),
    listWaits:
      opts.listWaits ??
      (async (o, n) =>
        opts
          .getSessions()
          .filter(
            (s) =>
              s.ownerPrincipalId === o &&
              s.executionNodeId === n &&
              !s.workerManaged &&
              s.pendingRequestSince,
          )
          .map(mkWait)),
    readSession: async (_o, _n, id) => {
      opts.onRead?.(id);
      const found = opts.getSessions().find((s) => s.id === id);
      if (!found) throw new Error(`Unknown session ${id}`);
      return { session: found, pendingRequests: opts.getPending(id) };
    },
    cancelQueued: async () => ({}),
    sendToSession: async (o, p) => opts.onSend(o, p),
  });
}

test('waiting child escalates once via listWaits, skips idle reads, deduplicates, and clears on resolve', async () => {
  const records = [
    mkRecord({ sessionId: PARENT_ID, hierarchy: undefined, title: 'lead' }),
    mkRecord({ sessionId: CHILD_ID, title: 'worker-w2' }),
  ];
  let sessions = [
    mkSummary({ id: PARENT_ID, name: 'lead', state: 'running' }),
    mkSummary({ id: CHILD_ID, name: 'worker-w2', state: 'running' }),
  ];
  let pending: NativeSessionEvent[] = [];
  const sent: Array<{ sessionId: string; text: string }> = [];
  const reads: string[] = [];
  const mon = mkMonitor({
    records,
    getSessions: () => sessions,
    getPending: () => pending,
    onRead: (id) => reads.push(id),
    onSend: (_o, p) => {
      sent.push({ sessionId: p.sessionId, text: p.text });
      return {
        commandId: p.commandId,
        queued: true,
        state: 'pending',
        submitted: false,
        accepted: false,
      };
    },
  });

  await mon.sweep();
  assert.equal(reads.length, 0);
  assert.equal(sent.length, 0);

  pending = [mkReq('req-1')];
  sessions = [
    mkSummary({ id: PARENT_ID, name: 'lead', state: 'running' }),
    mkSummary({ id: CHILD_ID, name: 'worker-w2', state: 'waiting', pendingRequestSince: TS }),
  ];
  await mon.sweep();
  assert.equal(sent.length, 1);
  assert.equal(sent[0]!.sessionId, PARENT_ID);
  assert.match(
    sent[0]!.text,
    /^\[from: worker-w2 \| waiting\].*req-1.*Proceed with deployment\?.*farmslot:\/\/view\/#native\?sessionId=22222222/u,
  );
  assert.equal(mon.trackedRequestCount('local', CHILD_ID), 1);

  await mon.sweep();
  assert.equal(sent.length, 1);

  pending = [];
  sessions = [
    mkSummary({ id: PARENT_ID, name: 'lead', state: 'running' }),
    mkSummary({ id: CHILD_ID, name: 'worker-w2', state: 'running' }),
  ];
  const readsBefore = reads.length;
  await mon.sweep();
  assert.equal(mon.trackedRequestCount('local', CHILD_ID), 0);
  assert.equal(reads.length, readsBefore);

  pending = [mkReq('req-2', 'approval.requested', 'yarn publish')];
  sessions = [
    mkSummary({ id: PARENT_ID, name: 'lead', state: 'idle' }),
    mkSummary({ id: CHILD_ID, name: 'worker-w2', state: 'waiting', pendingRequestSince: TS }),
  ];
  await mon.sweep();
  assert.equal(sent.length, 2);
  assert.match(sent[1]!.text, /approval req-2.*yarn publish/u);
});

test('retries failed/non-admitted sends with same commandId, excludes starting/closed/cross-principal/self parents, and runs nodes concurrently', async () => {
  const crossId = '44444444-4444-4444-8444-444444444444';
  const closedChildId = '55555555-5555-4555-8555-555555555555';
  const startingChildId = '66666666-6666-4666-8666-666666666666';
  const startingParentId = '77777777-7777-4777-8777-777777777777';
  const records = [
    mkRecord({
      sessionId: CHILD_ID,
      hierarchy: { parentSessionId: CHILD_ID, parentExecutionNodeId: 'local' },
    }),
    mkRecord({ sessionId: OTHER_PARENT_ID, ownerPrincipalId: 'owner-b', hierarchy: undefined }),
    mkRecord({
      sessionId: crossId,
      hierarchy: { parentSessionId: OTHER_PARENT_ID, parentExecutionNodeId: 'local' },
    }),
    mkRecord({
      sessionId: closedChildId,
      hierarchy: { parentSessionId: PARENT_ID, parentExecutionNodeId: 'local' },
    }),
    mkRecord({
      sessionId: startingChildId,
      hierarchy: { parentSessionId: startingParentId, parentExecutionNodeId: 'local' },
    }),
  ];
  let sessions = [
    mkSummary({ id: PARENT_ID, state: 'closed' }),
    mkSummary({ id: OTHER_PARENT_ID, state: 'idle', ownerPrincipalId: 'owner-b' }),
    mkSummary({ id: startingParentId, state: 'starting' }),
    mkSummary({ id: CHILD_ID, state: 'waiting', pendingRequestSince: TS }),
    mkSummary({ id: crossId, state: 'waiting', pendingRequestSince: TS }),
    mkSummary({ id: closedChildId, state: 'waiting', pendingRequestSince: TS }),
    mkSummary({ id: startingChildId, state: 'waiting', pendingRequestSince: TS }),
  ];
  const sent: string[] = [];
  const mon = mkMonitor({
    records,
    getSessions: () => sessions,
    getPending: (id) => [mkReq(`req-${id.slice(0, 4)}`)],
    onSend: (_o, p) => sent.push(p.sessionId),
  });
  await mon.sweep();
  assert.equal(sent.length, 0);

  sessions = sessions.map((s) => (s.id === startingParentId ? { ...s, state: 'idle' } : s));
  await mon.sweep();
  assert.deepEqual(sent, [startingParentId]);

  // Transient compaction error + real NodeRequestNotAcceptedError both release reservation and retry with identical commandId.
  const retryCmds: string[] = [];
  let attempt = 0;
  const retrying = mkMonitor({
    records: [mkRecord({ sessionId: CHILD_ID })],
    getSessions: () => [
      mkSummary({ id: PARENT_ID, state: 'idle' }),
      mkSummary({ id: CHILD_ID, state: 'waiting', pendingRequestSince: TS }),
    ],
    getPending: () => [mkReq('req-retry')],
    onSend: (_o, p) => {
      attempt += 1;
      retryCmds.push(p.commandId);
      if (attempt === 1) throw new Error('Context compaction is unconfirmed');
      if (attempt === 2) throw new NodeRequestNotAcceptedError('macpro', 'draining');
      return {
        commandId: p.commandId,
        queued: true,
        state: 'pending',
        submitted: false,
        accepted: false,
      };
    },
  });
  await retrying.sweep();
  assert.equal(retrying.trackedRequestCount('local', CHILD_ID), 0);
  await retrying.sweep();
  assert.equal(retrying.trackedRequestCount('local', CHILD_ID), 0);
  await retrying.sweep();
  assert.equal(retrying.trackedRequestCount('local', CHILD_ID), 1);
  await retrying.sweep();
  assert.equal(attempt, 3);
  assert.equal(new Set(retryCmds).size, 1);

  // Per-group inFlight + targeted notifyNode: while remote macpro RPC is held pending,
  // a fresh local approval arriving AFTER the initial local pass escalates immediately on notifyNode('local').
  const localChild1 = '88888888-8888-4888-8888-888888888888';
  const localChild2 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const remoteChild = '99999999-9999-4999-8999-999999999999';
  let releaseRemote!: () => void;
  const remoteWait = new Promise<readonly NativeSessionWait[]>((resolve) => {
    releaseRemote = () => resolve([]);
  });
  let localWaits: NativeSessionWait[] = [
    mkWait(mkSummary({ id: localChild1, state: 'waiting', pendingRequestSince: TS })),
  ];
  const localRecords = [
    mkRecord({ sessionId: remoteChild, executionNodeId: 'macpro' }),
    mkRecord({ sessionId: localChild1 }),
    mkRecord({ sessionId: localChild2 }),
  ];
  const escalatedIds: string[] = [];
  let recordListScans = 0;
  const concurrent = new NativeWaitingEscalationMonitor({
    getRecords: () => {
      recordListScans += 1;
      return localRecords;
    },
    getRecord: (ref) =>
      localRecords.find(
        (r) => r.executionNodeId === ref.executionNodeId && r.sessionId === ref.sessionId,
      ),
    listWaits: async (_o, n) => (n === 'macpro' ? remoteWait : localWaits),
    readSession: async (_o, _n, id) => {
      const s =
        id === PARENT_ID
          ? mkSummary({ id: PARENT_ID, state: 'idle' })
          : mkSummary({ id, state: 'waiting', pendingRequestSince: TS });
      return { session: s, pendingRequests: [mkReq(`req-${id.slice(0, 4)}`)] };
    },
    cancelQueued: async () => ({}),
    sendToSession: async (_o, p) => {
      escalatedIds.push(p.text);
    },
  });
  concurrent.start();
  for (let i = 0; i < 40 && escalatedIds.length < 1; i += 1) {
    await new Promise((r) => setTimeout(r, 5));
  }
  assert.equal(escalatedIds.length, 1);

  // Remote RPC is still held pending; fresh local child approval + notifyNode('local') escalates immediately
  // without waiting for macpro or re-scanning all historical records.
  const scansBeforeNotify = recordListScans;
  localWaits = [
    ...localWaits,
    mkWait(mkSummary({ id: localChild2, state: 'waiting', pendingRequestSince: TS })),
  ];
  concurrent.notifyNode('local', 'owner-a');
  for (let i = 0; i < 40 && escalatedIds.length < 2; i += 1) {
    await new Promise((r) => setTimeout(r, 5));
  }
  assert.equal(escalatedIds.length, 2);
  assert.match(escalatedIds[1]!, /aaaaaaaa/u);
  assert.equal(recordListScans, scansBeforeNotify);
  releaseRemote();
  concurrent.stop();

  const fallback = formatWaitingEscalationMessage(
    { id: CHILD_ID, executionNodeId: 'macpro' },
    mkReq('req-9', 'question.requested', 'Approve release?') as Parameters<
      typeof formatWaitingEscalationMessage
    >[1],
  );
  assert.match(
    fallback,
    /^\[from: 22222222 \| waiting\].*on macpro.*req-9.*farmslot:\/\/view\/#native\?/u,
  );
});

test('notifyNode is a no-op when orchestration is disabled (unstarted or stopped monitor)', async () => {
  let calls = 0;
  const inactive = mkMonitor({
    records: [mkRecord({ sessionId: CHILD_ID })],
    getSessions: () => [
      mkSummary({ id: PARENT_ID, state: 'idle' }),
      mkSummary({ id: CHILD_ID, state: 'waiting', pendingRequestSince: TS }),
    ],
    getPending: () => [mkReq('req-disabled')],
    listWaits: async () => {
      calls += 1;
      return [];
    },
    onSend: () => {
      calls += 1;
    },
  });
  inactive.notifyNode('local', 'owner-a');
  await Promise.resolve();
  assert.equal(calls, 0);
});

test('prepareNativeSendWithSender reuses canonical nativeSession claim, enforces scope, preserves slash commands and steer', () => {
  setSessionLinksDirForTests(path.join(testRoot, 'links'));
  ensureSessionLinksRecord({
    id: CHILD_ID,
    executionNodeId: 'local',
    ownerPrincipalId: ownerA.id,
    name: 'worker-w2',
  });
  const claim = { sessionId: CHILD_ID, executionNodeId: 'local' };

  const tagged = runWithSessionOriginator(ownerA, () =>
    prepareNativeSendWithSender(
      { sessionId: PARENT_ID, commandId: 'c1', text: 'Build finished', nativeSession: claim },
      ownerA,
    ),
  ) as Record<string, unknown>;
  assert.equal(tagged.text, '[from: worker-w2] Build finished');
  assert.equal('nativeSession' in tagged, false);

  const slash = runWithSessionOriginator(ownerA, () =>
    prepareNativeSendWithSender(
      { sessionId: PARENT_ID, commandId: 'c2', text: '/compact focus', nativeSession: claim },
      ownerA,
    ),
  ) as Record<string, unknown>;
  assert.equal(slash.text, '/compact focus');

  const steered = runWithSessionOriginator(ownerA, () =>
    prepareNativeSendWithSender(
      {
        sessionId: PARENT_ID,
        commandId: 'c3',
        delivery: 'steer',
        text: 'Pause now',
        nativeSession: claim,
      },
      ownerA,
    ),
  ) as Record<string, unknown>;
  assert.equal(steered.text, 'Pause now');

  assert.throws(
    () =>
      runWithSessionOriginator(ownerA, () =>
        prepareNativeSendWithSender(
          {
            sessionId: PARENT_ID,
            commandId: 'c4',
            text: 'Bad',
            nativeSession: { sessionId: 'bad' },
          },
          ownerA,
        ),
      ),
    (e: unknown) => (e as { code?: string }).code === 'INVALID_PARAMS',
  );
  assert.throws(
    () =>
      runWithSessionOriginator(ownerB, () =>
        prepareNativeSendWithSender(
          { sessionId: PARENT_ID, commandId: 'c5', text: 'Spoof', nativeSession: claim },
          ownerB,
        ),
      ),
    (e: unknown) => (e as { code?: string }).code === 'AUTH_FORBIDDEN',
  );
});
