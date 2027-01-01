import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import type { NativeSessionInfo } from '@farmslot/protocol';

import { appendSessionEvent } from './manager/events.js';
import { type ManagerState, NativeCommandReceipts, type SessionRecord } from './manager/types.js';
import { waitingSince } from './manager/waiting-since.js';
import { NativeAttachmentStore } from './attachments.js';
import { setup, until } from './durability.test-support.js';
import { NativeSessionManager } from './manager.js';
import { NativeWorkerHistory } from './worker-history.js';

function makeManagerState(root: string): ManagerState {
  return {
    root,
    executionNodeId: 'local',
    sessions: new Map(),
    waitingSessions: new Set(),
    archived: new WeakSet(),
    dormant: new WeakMap(),
    persisted: new WeakMap(),
    delivering: new Map(),
    processObservations: new Map(),
    conversationGeneration: 'conv-1',
    upgradePrepared: false,
    pendingAdmissions: 0,
    attachments: new NativeAttachmentStore(root),
    scheduleQueuedInput: () => {},
  };
}

function makeRecord(sessionId: string): SessionRecord {
  const info: NativeSessionInfo = {
    id: sessionId,
    generation: 'gen-1',
    executionNodeId: 'local',
    ownerPrincipalId: 'owner',
    runner: 'claude',
    nativeSessionId: 'native-1',
    accountContextId: 'account-1',
    cwd: '/fixture',
    executable: 'claude',
    version: '1.0.0',
    mode: 'default',
    accountMode: 'native',
    state: 'idle',
    processPid: 4242,
    hostPid: process.pid,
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
  return {
    workerHistory: new NativeWorkerHistory(),
    conversations: new Map(),
    info,
    context: {},
    commands: new NativeCommandReceipts(),
    events: [],
    pendingRequests: new Map(),
    sending: false,
  };
}

test('approval.requested and question.requested transition session state to waiting until all pending requests resolve', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'native-approval-state-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const state = makeManagerState(root);
  const record = makeRecord('session-1');

  appendSessionEvent(state, record, { type: 'turn.started', commandId: 'cmd-1' });
  assert.equal(record.info.state, 'running');

  appendSessionEvent(state, record, {
    type: 'approval.requested',
    nativeId: 'req-1',
    request: { id: 'req-1', title: 'Allow runner action?', detail: 'Read' },
  });
  assert.equal(record.info.state, 'waiting');
  assert.equal(record.pendingRequests.size, 1);

  // A second overlapping request keeps state in waiting until both are resolved.
  appendSessionEvent(state, record, {
    type: 'question.requested',
    nativeId: 'req-2',
    request: {
      id: 'req-2',
      title: 'Answer runner questions',
      questions: [{ id: 'q1', prompt: 'Continue?', options: [{ label: 'Yes' }] }],
    },
  });
  assert.equal(record.info.state, 'waiting');
  assert.equal(record.pendingRequests.size, 2);

  // A late turn.started must not overwrite waiting while requests remain pending.
  appendSessionEvent(state, record, { type: 'turn.started', commandId: 'cmd-1' });
  assert.equal(record.info.state, 'waiting');

  appendSessionEvent(state, record, { type: 'approval.resolved', nativeId: 'req-1' });
  assert.equal(record.info.state, 'waiting');
  assert.equal(record.pendingRequests.size, 1);

  appendSessionEvent(state, record, { type: 'approval.resolved', nativeId: 'req-2' });
  assert.equal(record.info.state, 'running');
  assert.equal(record.pendingRequests.size, 0);

  appendSessionEvent(state, record, {
    type: 'turn.completed',
    commandId: 'cmd-1',
    status: 'completed',
  });
  assert.equal(record.info.state, 'idle');
});

test('waitingSince never reports pendingRequestSince for queued input or transient waiting without unanswered requests', () => {
  const record = makeRecord('session-queued');
  record.info.state = 'waiting';
  record.commands.set('cmd-queued', {
    commandId: 'cmd-queued',
    generation: record.info.generation,
    text: 'follow-up',
    state: 'pending',
    queued: true,
    submitted: false,
    accepted: false,
    queuedAt: '2026-12-18T10:00:00.000Z',
  });
  assert.deepEqual(waitingSince(record), {
    queuedInputSince: '2026-12-18T10:00:00.000Z',
  });

  // An open unanswered request sets pendingRequestSince + pendingRequestId.
  record.pendingRequests.set('gen-1:req-1', {
    sessionId: record.info.id,
    generation: record.info.generation,
    sequence: 1,
    at: '2026-12-18T10:01:00.000Z',
    type: 'approval.requested',
    request: { id: 'gen-1:req-1', title: 'Approve?' },
  });
  assert.deepEqual(waitingSince(record), {
    pendingRequestSince: '2026-12-18T10:01:00.000Z',
    pendingRequestId: 'gen-1:req-1',
    queuedInputSince: '2026-12-18T10:00:00.000Z',
  });

  // Once answered (responseState: 'unknown'), pendingRequestSince clears while queuedInputSince remains.
  record.pendingRequests.set('gen-1:req-1', {
    ...record.pendingRequests.get('gen-1:req-1')!,
    responseState: 'unknown',
  });
  assert.deepEqual(waitingSince(record), {
    queuedInputSince: '2026-12-18T10:00:00.000Z',
  });
});

test('the native host projects an open standalone approval and drops it after progress', async (t) => {
  const fixture = setup();
  const manager = new NativeSessionManager(fixture.root);
  const session = await manager.create('owner', {
    runner: 'codex',
    cwd: fixture.cwd,
    approvalMode: 'ask',
  });
  const idle = manager.listWaits('owner');
  assert.deepEqual(idle, []);
  const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
  let activeWaitBytes = 0;
  try {
    await manager.send('owner', session.id, 'approval', 'approval');
    await until(() => manager.read('owner', session.id).pendingRequests.length === 1);
    const waiting = manager.read('owner', session.id);
    assert.equal(waiting.session.state, 'waiting');
    const [full] = manager.list('owner');
    assert.equal(full.pendingRequestSince, waiting.pendingRequests[0]!.at);
    assert.equal(typeof full.turnStartedAt, 'string');

    const active = manager.listWaits('owner');
    activeWaitBytes = bytes(active);
    assert.deepEqual(JSON.parse(JSON.stringify(active)), [
      {
        id: session.id,
        executionNodeId: 'local',
        ownerPrincipalId: 'owner',
        runner: 'codex',
        pendingRequestSince: waiting.pendingRequests[0]!.at,
      },
    ]);

    await manager.respond('owner', session.id, waiting.pendingRequests[0]!.request!.id, {
      decision: 'approve',
    });
    await until(() => manager.read('owner', session.id).session.state === 'idle');
    assert.deepEqual(manager.listWaits('owner'), []);
  } finally {
    try {
      await manager.close('owner', session.id);
      const retained = manager.list('owner');
      const settled = manager.listWaits('owner');
      assert.equal(retained.length, 1);
      assert.deepEqual(settled, []);
      t.diagnostic(
        `Host JSON payload bytes: idle ${bytes(idle)}, one active wait ${activeWaitBytes}, one retained session ${bytes(retained)} → ${bytes(settled)}`,
      );
    } finally {
      fixture.restore();
    }
  }
});
