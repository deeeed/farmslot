import assert from 'node:assert/strict';
import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';

import { NATIVE_SESSION_MAX_ACTIVE_SUBAGENTS } from '@farmslot/protocol';

import type { NativeEventInput } from '../types.js';
import { NativeWorkerHistory } from '../worker-history.js';

import { appendSessionEvent } from './events.js';
import { loadPersistedSessions, persistRecord } from './journal.js';
import { listSessions } from './session-control.js';
import { makeInfo, makeState, OWNER } from './session-state.test-support.js';
import { NativeCommandReceipts, type SessionRecord } from './types.js';

const ID = '33333333-3333-4333-8333-333333333333';

function start(t: TestContext) {
  const state = makeState();
  t.after(() => rmSync(state.root, { recursive: true, force: true }));
  const record: SessionRecord = {
    workerHistory: new NativeWorkerHistory(),
    conversations: new Map(),
    info: makeInfo(ID, { state: 'running' }),
    events: [],
    commands: new NativeCommandReceipts(),
    pendingRequests: new Map(),
    context: {},
    sending: false,
  };
  state.sessions.set(ID, record);
  persistRecord(state, record);
  const append = (event: NativeEventInput) => appendSessionEvent(state, record, event);
  const child = (
    type: 'subagent.started' | 'subagent.updated' | 'subagent.completed' | 'subagent.failed',
    id: string,
    extra: { currentActivity?: string; async?: boolean } = {},
  ) =>
    append({ type, nativeId: id, subagent: { id, label: `Child ${id}`, async: true, ...extra } });
  const row = () => listSessions(state, OWNER)[0]!;
  const conversationSession = () => record.conversations.get('')?.metadata?.session;
  const labels = () => row().activeSubagents?.map(({ label }) => label);
  const revision = () => readFileSync(join(state.root, 'metadata.json'), 'utf8');
  return { state, append, child, row, conversationSession, labels, revision };
}

test('a listed session names its running subagents, and only a changed set notifies lists', (t) => {
  const { child, row, conversationSession, labels, revision } = start(t);
  assert.equal(row().activeSubagentCount, undefined);

  let seen = revision();
  const notified = () => {
    const changed = revision() !== seen;
    seen = revision();
    return changed;
  };
  child('subagent.started', 'a');
  assert.equal(notified(), true);
  assert.equal(conversationSession()?.activeSubagentCount, 1);
  child('subagent.started', 'b');
  assert.equal(notified(), true);
  assert.deepEqual([row().activeSubagentCount, labels()], [2, ['Child a', 'Child b']]);
  assert.deepEqual(
    conversationSession()?.activeSubagents?.map(({ label }) => label),
    ['Child a', 'Child b'],
  );
  assert.ok(Date.parse(row().activeSubagents![0]!.startedAt!) <= Date.now());

  child('subagent.updated', 'a', { currentActivity: 'Reading file' });
  assert.equal(notified(), false, 'activity is not in a row');

  child('subagent.completed', 'a');
  assert.equal(notified(), true);
  assert.deepEqual([row().activeSubagentCount, labels()], [1, ['Child b']]);
  assert.equal(conversationSession()?.activeSubagentCount, 1);
  child('subagent.failed', 'b');
  assert.equal(notified(), true);
  assert.equal('activeSubagents' in row(), false);
  assert.equal('activeSubagentCount' in row(), false);
  assert.equal(conversationSession()?.activeSubagentCount, undefined);
});

test('a list never reads the journal, caps its rows but not its count, and prefers retained rows', (t) => {
  const { state, child, row } = start(t);
  for (let index = 0; index < 30; index++) child('subagent.started', `n${index}`);
  rmSync(join(state.root, `${ID}.journal`));
  assert.equal(row().activeSubagentCount, 30);
  assert.equal(row().activeSubagents!.length, NATIVE_SESSION_MAX_ACTIVE_SUBAGENTS);
  assert.equal(row().activeSubagents![0]!.label, 'Child n6');
});

test('a turn end settles its own subagents, and a session end every one, also after a restart', (t) => {
  const { state, append, child, labels, row } = start(t);
  append({ type: 'turn.started', turnId: 'turn-1' });
  child('subagent.started', 'sync', { async: false });
  child('subagent.started', 'background');
  append({ type: 'turn.completed', turnId: 'turn-1', status: 'interrupted' });
  assert.deepEqual(labels(), ['Child background']);

  append({ type: 'session.closed', status: 'completed', data: { processStopped: true } });
  assert.equal(row().activeSubagentCount, undefined);
  const next = makeState(state.root);
  loadPersistedSessions(next, () => assert.fail('a closed session was not running'));
  assert.equal(listSessions(next, OWNER)[0]!.activeSubagentCount, undefined);
});
