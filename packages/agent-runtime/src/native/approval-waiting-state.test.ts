import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import type { NativeSessionInfo } from '@farmslot/protocol';

import { appendSessionEvent } from './manager/events.js';
import { type ManagerState, NativeCommandReceipts, type SessionRecord } from './manager/types.js';
import { NativeAttachmentStore } from './attachments.js';
import { setup, until } from './durability.test-support.js';
import { NativeSessionManager } from './manager.js';
import { NativeWorkerHistory } from './worker-history.js';

function makeManagerState(root: string): ManagerState {
  return {
    root,
    executionNodeId: 'local',
    sessions: new Map(),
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

test('NativeSessionManager reports waiting during a live approval prompt and returns to idle after respond', async () => {
  const fixture = setup();
  const manager = new NativeSessionManager(fixture.root);
  const session = await manager.create('owner', { runner: 'codex', cwd: fixture.cwd });
  try {
    await manager.send('owner', session.id, 'approval', 'approval');
    await until(() => manager.read('owner', session.id).pendingRequests.length === 1);
    const waiting = manager.read('owner', session.id);
    assert.equal(waiting.session.state, 'waiting');
    assert.equal(manager.inspect('owner', session.id).state, 'waiting');
    // A supervisor sees how long the request has waited from the list alone.
    const [row] = manager.list('owner');
    assert.equal(row.pendingRequestSince, waiting.pendingRequests[0]!.at);
    assert.equal(typeof row.turnStartedAt, 'string');

    const requestId = waiting.pendingRequests[0]!.request!.id;
    await manager.respond('owner', session.id, requestId, { decision: 'approve' });
    await until(() => manager.read('owner', session.id).session.state === 'idle');
    assert.equal(manager.read('owner', session.id).pendingRequests.length, 0);
    const [settled] = manager.list('owner');
    assert.equal(settled.pendingRequestSince, undefined);
    assert.equal(settled.turnStartedAt, undefined);
  } finally {
    for (const item of manager.list('owner')) await manager.close('owner', item.id);
    fixture.restore();
  }
});
