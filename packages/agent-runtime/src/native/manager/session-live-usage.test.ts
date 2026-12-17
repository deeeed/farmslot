import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import type { NativeSessionInfo } from '@farmslot/protocol';

import { NativeAttachmentStore } from '../attachments.js';
import { NativeWorkerHistory } from '../worker-history.js';

import { appendSessionEvent } from './events.js';
import { loadPersistedSessions, persistRecord } from './journal.js';
import { listSessions, readSession } from './session-control.js';
import { type ManagerState, NativeCommandReceipts, type SessionRecord } from './types.js';

function makeState(root: string): ManagerState {
  return {
    root,
    executionNodeId: 'local',
    sessions: new Map(),
    waitingSessions: new Set(),
    attachments: new NativeAttachmentStore(root),
    conversationGeneration: 'host-gen-1',
    processObservations: new Map(),
    delivering: new Map(),
    persisted: new WeakMap(),
    archived: new WeakSet(),
    dormant: new WeakMap(),
    hydrated: new Set(),
    upgradePrepared: false,
    pendingAdmissions: 0,
    scheduleQueuedInput: () => {},
  };
}

function makeSessionInfo(id: string, runner: string, model: string): NativeSessionInfo {
  return {
    id,
    generation: 'gen-1',
    hostPid: process.pid,
    runner,
    nativeSessionId: `native-${id}`,
    ownerPrincipalId: 'owner-1',
    executionNodeId: 'local',
    accountContextId: 'account-1',
    cwd: '/tmp/workspace',
    executable: '/bin/false',
    version: '1.0.0',
    model,
    mode: 'default',
    accountMode: 'native',
    state: 'running',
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
}

function makeRecord(info: NativeSessionInfo): SessionRecord {
  return {
    workerHistory: new NativeWorkerHistory(),
    conversations: new Map(),
    info,
    events: [],
    commands: new NativeCommandReceipts(),
    pendingRequests: new Map(),
    context: {},
    sending: false,
  };
}

test('listSessions, readSession, and settled dormant summaries expose standardized liveUsage and analytics', () => {
  const root = mkdtempSync(join(tmpdir(), 'farmslot-live-cost-'));
  try {
    const state = makeState(root);
    const id = '11111111-1111-4111-8111-111111111111';
    const record = makeRecord(makeSessionInfo(id, 'claude', 'claude-sonnet-5'));
    state.sessions.set(id, record);
    persistRecord(state, record);

    appendSessionEvent(state, record, {
      type: 'turn.usage',
      commandId: 'cmd-1',
      turnId: 'turn-1',
      usage: { inputTokens: 10_000, outputTokens: 2_000 },
      data: { model: 'claude-sonnet-5' },
    });
    appendSessionEvent(state, record, {
      type: 'turn.completed',
      commandId: 'cmd-1',
      turnId: 'turn-1',
      status: 'completed',
      usage: { inputTokens: 10_000, outputTokens: 2_000, costUsd: 0.42 },
    });

    const listed = listSessions(state, 'owner-1');
    assert.equal(listed.length, 1);
    assert.equal(listed[0]!.liveUsage?.costUsd, 0.42);
    assert.equal(listed[0]!.liveUsage?.costSource, 'reported');
    assert.equal(listed[0]!.liveUsage?.available, true);

    const read = readSession(state, 'owner-1', id);
    assert.equal(read.session.liveUsage?.costUsd, 0.42);
    assert.equal(read.analytics?.reportedCostUsd, 0.42);

    // Close the session so it settles and writes a dormant summary, then reload in a fresh host.
    appendSessionEvent(state, record, {
      type: 'session.closed',
      status: 'completed',
      data: { processStopped: true, exitCode: 0, signal: null },
    });

    const reloaded = makeState(root);
    loadPersistedSessions(reloaded, () => assert.fail('a closed session was not running'));
    const reloadedList = listSessions(reloaded, 'owner-1');
    assert.equal(reloadedList.length, 1);
    assert.equal(reloadedList[0]!.liveUsage?.costUsd, 0.42);
    assert.equal(reloadedList[0]!.liveUsage?.costSource, 'reported');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
