import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import type { ManagedTaskDebrief, Run } from '@farmslot/protocol';

import { createRun, deleteRun, getRun, updateRun } from '../runs/store.js';

import {
  codexDebriefRoute,
  piDebriefRoute,
  projectPiDebriefText,
  readRetainedDebriefConversation,
} from './debrief-context.js';
import { archiveRunnerSessionsForSlotRelease } from './session-archive.js';
import { getRunnerSessionHistoryProvider } from './worker-session-history.js';

test('a retained Pi model change supplies its exact provider and latest model', () => {
  const lines = [
    { type: 'model_change', provider: 'openai', modelId: 'earlier' },
    { type: 'model_change', provider: 'anthropic', modelId: 'current' },
    { type: 'message', message: { role: 'user', content: 'Why was proof rerun?' } },
    { type: 'message', message: { role: 'toolResult', content: 'Excluded tool result.' } },
  ].map((row) => JSON.stringify(row));
  assert.deepEqual(piDebriefRoute(lines), { provider: 'anthropic', model: 'current' });
  assert.deepEqual(
    projectPiDebriefText(lines).map(({ text }) => text),
    ['Why was proof rerun?'],
  );
  assert.equal(getRunnerSessionHistoryProvider('pi'), null);
  assert.equal(
    piDebriefRoute([...lines, '{"type":"model_change","modelId":"unknown"}']),
    undefined,
  );
});

test('a generic Codex provider label does not establish authorization', () => {
  const turn = '{"type":"turn_context","payload":{"model":"gpt-6-codex"}}';
  assert.equal(
    codexDebriefRoute(['{"type":"session_meta","payload":{"model_provider":"openai"}}', turn]),
    undefined,
  );
  assert.deepEqual(
    codexDebriefRoute(['{"type":"session_meta","payload":{"model_provider":"codex-lb"}}', turn]),
    { provider: 'codex-lb', model: 'gpt-6-codex' },
  );
});

test('a native Claude session whose path only the run metrics hold is a retained conversation', async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'fs-debrief-native-claude-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const sessionPath = path.join(directory, 'session-1.jsonl');
  const line = JSON.stringify({ type: 'user', message: { role: 'user', content: 'Fix it.' } });
  await writeFile(sessionPath, `${line}\n`);
  const created = createRun({
    flowType: 'dev',
    mode: 'autonomous',
    project: 'farmslot-farm',
    ticketOrPr: `DEBRIEF-${process.pid}`,
    runner: 'claude',
  });
  t.after(async () => {
    updateRun(created.id, { status: 'done', completedAt: new Date().toISOString() });
    await deleteRun(created.id);
  });
  updateRun(created.id, {
    metrics: {
      ...created.metrics,
      runner: 'claude',
      runnerSessionId: 'session-1',
      runnerSessionPath: sessionPath,
    },
    agentContexts: [
      {
        id: 'dev',
        role: 'dev',
        label: 'Dev',
        slotId: 'slot-1',
        runId: created.id,
        runner: 'claude',
        runnerSessionId: 'session-1',
        runnerSessionPath: null,
        signalAttemptId: 'attempt-1',
        status: 'complete',
        updatedAt: new Date().toISOString(),
      },
    ],
  });
  await archiveRunnerSessionsForSlotRelease({
    vars: { host: 'localhost', machine: 'test', sshTarget: 'localhost' },
    runId: created.id,
  });
  const run = getRun(created.id)!;
  const journal: ManagedTaskDebrief = {
    status: 'preparing',
    bundle: {
      storeId: 'store',
      bundleDigest: 'a'.repeat(64),
      taskKey: 'task',
      manifestDigest: 'b'.repeat(64),
    },
    manifestDigest: 'b'.repeat(64),
    attemptId: 'attempt-1',
    generation: 0,
    contextId: 'dev',
    runner: 'claude',
    sessionId: 'session-1',
  };
  const read = (metrics: Partial<Run['metrics']> = {}) =>
    readRetainedDebriefConversation(
      { ...run, metrics: { ...run.metrics, ...metrics } },
      run.agentContexts![0]!,
      journal,
    );
  assert.equal((await read())?.transcript, `${line}\n`);
  // Another session's or another file's metrics never vouch for this archive.
  assert.equal(await read({ runnerSessionId: 'session-2' }), undefined);
  assert.equal(await read({ runnerSessionPath: `${sessionPath}.other` }), undefined);
});
