import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  emptyNativeSessionWorkLinks,
  type NativeSessionEvent,
  type NativeSessionSummary,
  type Principal,
} from '@farmslot/protocol';

import type { SessionLinksRecord, SessionRef } from './session-links-store.js';

const testRoot = mkdtempSync(path.join(tmpdir(), 'farmslot-waiting-escalation-'));
Object.assign(process.env, {
  FARMSLOT_HOME: path.join(testRoot, 'home'),
  FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID: '',
});

const { createGatewayAuthRuntime } = await import('../security/auth.js');
const { runWithSessionOriginator } = await import('../security/work-originator.js');
const { ensureSessionLinksRecord, setSessionLinksDirForTests } = await import('./session-links.js');
const { prepareNativeSendWithSender } = await import('./session-links-route.js');
const { formatWaitingEscalationMessage, NativeWaitingEscalationMonitor } =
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
  setSessionLinksDirForTests(undefined);
  rmSync(testRoot, { recursive: true, force: true });
});

const PARENT_ID = '11111111-1111-4111-8111-111111111111';
const CHILD_ID = '22222222-2222-4222-8222-222222222222';
const OTHER_PARENT_ID = '33333333-3333-4333-8333-333333333333';
const BASE_CAPS = {
  modes: ['default', 'plan'] as Array<'default' | 'plan'>,
  streaming: true,
  tools: true,
  approvals: true,
  questions: true,
  interrupt: true,
  resume: true,
};

const makeSummary = (overrides: Partial<NativeSessionSummary> = {}): NativeSessionSummary => ({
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
  capabilities: BASE_CAPS,
  ...overrides,
});

const makeRecord = (overrides: Partial<SessionLinksRecord> = {}): SessionLinksRecord => ({
  version: 1,
  sessionId: CHILD_ID,
  executionNodeId: 'local',
  ownerPrincipalId: 'owner-a',
  hierarchy: { parentSessionId: PARENT_ID, parentExecutionNodeId: 'local' },
  workLinks: emptyNativeSessionWorkLinks(),
  dismissedAutoLinks: [],
  autoOverflow: emptyNativeSessionWorkLinks(),
  updatedAt: '2026-12-17T00:00:00Z',
  ...overrides,
});

const makePendingEvent = (
  id: string,
  type: 'approval.requested' | 'question.requested' = 'question.requested',
  prompt = 'Proceed with deployment?',
): NativeSessionEvent => ({
  sessionId: CHILD_ID,
  sequence: 10,
  generation: 'gen-1',
  at: '2026-12-17T00:01:00Z',
  type,
  request: {
    id,
    title: type === 'approval.requested' ? 'Run shell command' : 'Operator question',
    ...(type === 'question.requested'
      ? { questions: [{ id: 'q1', prompt, options: [{ label: 'Yes' }, { label: 'No' }] }] }
      : { detail: prompt }),
  },
});

function createTestMonitor(opts: {
  records: SessionLinksRecord[];
  getSessions: () => NativeSessionSummary[];
  getPending: (sessionId: string) => NativeSessionEvent[];
  onSend: (owner: string, params: { sessionId: string; text: string }) => Promise<void> | void;
}) {
  return new NativeWaitingEscalationMonitor({
    getRecords: () => opts.records,
    getRecord: (ref: SessionRef) =>
      opts.records.find(
        (r) => r.executionNodeId === ref.executionNodeId && r.sessionId === ref.sessionId,
      ),
    listSessions: async (owner, node) =>
      opts.getSessions().filter((s) => s.ownerPrincipalId === owner && s.executionNodeId === node),
    readSession: async (_owner, _node, sessionId) => ({
      session: opts.getSessions().find((s) => s.id === sessionId)!,
      pendingRequests: opts.getPending(sessionId),
    }),
    sendToSession: async (owner, params) => {
      await opts.onSend(owner, params);
    },
  });
}

test('waiting child escalates once per requestId, deduplicates second poll, and clears on resolve', async () => {
  const records = [
    makeRecord({ sessionId: PARENT_ID, hierarchy: undefined, title: 'lead' }),
    makeRecord({ sessionId: CHILD_ID, title: 'worker-w2' }),
  ];
  let sessions = [
    makeSummary({ id: PARENT_ID, name: 'lead', state: 'running' }),
    makeSummary({
      id: CHILD_ID,
      name: 'worker-w2',
      state: 'waiting',
      pendingRequestSince: '2026-12-17T00:01:00Z',
    }),
  ];
  let pendingRequests: NativeSessionEvent[] = [makePendingEvent('req-1')];
  const sent: Array<{ sessionId: string; text: string }> = [];
  const monitor = createTestMonitor({
    records,
    getSessions: () => sessions,
    getPending: () => pendingRequests,
    onSend: (_o, p) => {
      sent.push({ sessionId: p.sessionId, text: p.text });
    },
  });

  await monitor.sweep();
  assert.equal(sent.length, 1);
  assert.equal(sent[0]!.sessionId, PARENT_ID);
  assert.match(
    sent[0]!.text,
    /^\[from: worker-w2 \| waiting\].*req-1.*Proceed with deployment\?.*#native\?sessionId=22222222/u,
  );
  assert.equal(monitor.trackedRequestCount('local', CHILD_ID), 1);

  // Second poll with same open request does not re-queue.
  await monitor.sweep();
  assert.equal(sent.length, 1);

  // Resolve clears dedup; next request escalates cleanly; closing child clears dedup.
  pendingRequests = [];
  sessions = [
    makeSummary({ id: PARENT_ID, name: 'lead', state: 'running' }),
    makeSummary({ id: CHILD_ID, name: 'worker-w2', state: 'running' }),
  ];
  await monitor.sweep();
  assert.equal(monitor.trackedRequestCount('local', CHILD_ID), 0);

  pendingRequests = [makePendingEvent('req-2', 'approval.requested', 'yarn publish')];
  sessions = [
    makeSummary({ id: PARENT_ID, name: 'lead', state: 'idle' }),
    makeSummary({
      id: CHILD_ID,
      name: 'worker-w2',
      state: 'waiting',
      pendingRequestSince: '2026-12-17T00:02:00Z',
    }),
  ];
  await monitor.sweep();
  assert.equal(sent.length, 2);
  assert.match(sent[1]!.text, /approval req-2.*yarn publish/u);

  sessions = [
    makeSummary({ id: PARENT_ID, state: 'idle' }),
    makeSummary({ id: CHILD_ID, state: 'closed' }),
  ];
  await monitor.sweep();
  assert.equal(monitor.trackedRequestCount('local', CHILD_ID), 0);
});

test('loop guards block self-parent, closed/missing parent, cross-principal parent, and unreachable retries', async () => {
  const crossId = '44444444-4444-4444-8444-444444444444';
  const closedChildId = '55555555-5555-4555-8555-555555555555';
  const records = [
    makeRecord({
      sessionId: CHILD_ID,
      hierarchy: { parentSessionId: CHILD_ID, parentExecutionNodeId: 'local' },
    }),
    makeRecord({ sessionId: OTHER_PARENT_ID, ownerPrincipalId: 'owner-b', hierarchy: undefined }),
    makeRecord({
      sessionId: crossId,
      hierarchy: { parentSessionId: OTHER_PARENT_ID, parentExecutionNodeId: 'local' },
    }),
    makeRecord({
      sessionId: closedChildId,
      hierarchy: { parentSessionId: PARENT_ID, parentExecutionNodeId: 'local' },
    }),
  ];
  const sessions = [
    makeSummary({ id: PARENT_ID, state: 'closed' }),
    makeSummary({ id: OTHER_PARENT_ID, state: 'idle', ownerPrincipalId: 'owner-b' }),
    makeSummary({ id: CHILD_ID, state: 'waiting', pendingRequestSince: '2026-12-17T00:01:00Z' }),
    makeSummary({ id: crossId, state: 'waiting', pendingRequestSince: '2026-12-17T00:01:00Z' }),
    makeSummary({
      id: closedChildId,
      state: 'waiting',
      pendingRequestSince: '2026-12-17T00:01:00Z',
    }),
  ];
  const sent: unknown[] = [];
  const monitor = createTestMonitor({
    records,
    getSessions: () => sessions,
    getPending: (id) => [makePendingEvent(`req-${id.slice(0, 4)}`)],
    onSend: (_o, p) => {
      sent.push(p);
    },
  });
  await monitor.sweep();
  assert.equal(sent.length, 0);

  // Unreachable parent mid-send must not duplicate on a second sweep.
  let attempts = 0;
  const unreachable = createTestMonitor({
    records: [makeRecord({ sessionId: CHILD_ID })],
    getSessions: () => [
      makeSummary({ id: PARENT_ID, state: 'idle' }),
      makeSummary({ id: CHILD_ID, state: 'waiting', pendingRequestSince: '2026-12-17T00:01:00Z' }),
    ],
    getPending: () => [makePendingEvent('req-unreachable')],
    onSend: () => {
      attempts += 1;
      throw new Error('Parent node offline');
    },
  });
  await unreachable.sweep();
  await unreachable.sweep();
  assert.equal(attempts, 1);

  const fallback = formatWaitingEscalationMessage(
    { id: CHILD_ID, executionNodeId: 'macpro' },
    makePendingEvent('req-9', 'question.requested', 'Approve release?') as Parameters<
      typeof formatWaitingEscalationMessage
    >[1],
  );
  assert.match(fallback, /^\[from: 22222222 \| waiting\].*on macpro.*req-9/u);
});

test('prepareNativeSendWithSender enforces principal scope, strips advisory fields, and avoids double-tagging', () => {
  setSessionLinksDirForTests(path.join(testRoot, 'links'));
  const asPrincipal = <T>(principal: Principal, fn: () => T): T =>
    runWithSessionOriginator(principal, fn);

  ensureSessionLinksRecord({
    id: CHILD_ID,
    executionNodeId: 'local',
    ownerPrincipalId: ownerA.id,
    name: 'worker-w2',
  });

  const tagged = asPrincipal(ownerA, () =>
    prepareNativeSendWithSender(
      {
        sessionId: PARENT_ID,
        commandId: 'cmd-1',
        text: 'Build finished',
        senderSessionId: CHILD_ID,
        senderExecutionNodeId: 'local',
      },
      ownerA,
    ),
  ) as Record<string, unknown>;
  assert.equal(tagged.text, '[from: worker-w2] Build finished');
  assert.equal('senderSessionId' in tagged, false);

  const preserved = asPrincipal(ownerA, () =>
    prepareNativeSendWithSender(
      {
        sessionId: PARENT_ID,
        commandId: 'cmd-2',
        text: '[from: worker-w2] Already tagged',
        senderSessionId: CHILD_ID,
      },
      ownerA,
    ),
  ) as Record<string, unknown>;
  assert.equal(preserved.text, '[from: worker-w2] Already tagged');

  assert.throws(
    () =>
      asPrincipal(ownerB, () =>
        prepareNativeSendWithSender(
          {
            sessionId: PARENT_ID,
            commandId: 'cmd-3',
            text: 'Spoofed sender',
            senderSessionId: CHILD_ID,
          },
          ownerB,
        ),
      ),
    (error: unknown) => (error as { code?: string }).code === 'AUTH_FORBIDDEN',
  );
});
