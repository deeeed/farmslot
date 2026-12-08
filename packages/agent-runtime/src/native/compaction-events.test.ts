import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  deriveNativeSessionAnalytics,
  type NativeContextCompactionRequest,
  type NativeSessionEvent,
} from '@farmslot/protocol';

import { claudeNativeAdapter } from './claude.js';
import { codexNativeAdapter } from './codex.js';
import { NativeConversationJournal } from './conversation.js';
import { NativeSessionManager } from './manager.js';
import { piNativeAdapter } from './pi.js';
import type { NativeAdapterSession, NativeEventInput } from './types.js';

async function waitFor(predicate: () => boolean, label: string, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    assert(Date.now() < deadline, `Timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

test('Claude emits context.compacted for both interactive /compact and auto compact_boundary frames', async (t) => {
  const fixture = `#!${process.execPath}
const flag = process.argv.includes('--resume') ? '--resume' : '--session-id';
const session_id = process.argv[process.argv.indexOf(flag) + 1];
const send = m => process.stdout.write(JSON.stringify(m) + '\\n');
require('node:readline').createInterface({input:process.stdin}).on('line', line => {
 const m = JSON.parse(line);
 if (m.type === 'control_request' && m.request.subtype === 'initialize') {
  send({ type: 'control_response', response: { request_id: m.request_id, subtype: 'success', response: {} } });
  return;
 }
 if (m.type === 'user') {
  if (typeof m.message.content === 'string' && m.message.content.startsWith('/compact')) {
   send({ type: 'system', subtype: 'compact_boundary', session_id, uuid: 'b-manual', compact_metadata: { trigger: 'manual', pre_tokens: 18000, post_tokens: 3500 } });
   send({ type: 'result', session_id, subtype: 'success', is_error: false });
   return;
  }
  send({ type: 'system', subtype: 'compact_boundary', session_id, uuid: 'b-auto', compact_metadata: { trigger: 'auto', pre_tokens: 148000, post_tokens: 32000 } });
  send({ ...m, session_id });
  send({ type: 'stream_event', session_id, event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Done' } } });
  send({ type: 'result', session_id, subtype: 'success', is_error: false });
 }
});
`;
  const cwd = await mkdtemp(join(tmpdir(), 'farmslot-claude-compaction-'));
  const executable = join(cwd, 'claude');
  await writeFile(executable, fixture, { mode: 0o700 });
  let session: NativeAdapterSession | undefined;
  t.after(async () => {
    await session?.close();
    await rm(cwd, { recursive: true, force: true });
  });

  const events: NativeEventInput[] = [];
  session = await claudeNativeAdapter.start({ cwd, executable }, (event) => events.push(event));

  await session.send('/compact keep tests', 'cmd-1');
  await waitFor(
    () => events.some((e) => e.commandId === 'cmd-1' && e.type === 'turn.completed'),
    'claude manual compact',
  );
  await session.send('Continue work', 'cmd-2');
  await waitFor(
    () => events.some((e) => e.commandId === 'cmd-2' && e.type === 'turn.completed'),
    'claude auto compact turn',
  );

  const compacted = events.filter((e) => e.type === 'context.compacted');
  assert.equal(compacted.length, 2);
  assert.deepEqual(compacted[0]?.compaction, {
    trigger: 'manual',
    boundaryId: 'b-manual',
    preTokens: 18_000,
    postTokens: 3_500,
  });
  assert.deepEqual(compacted[1]?.compaction, {
    trigger: 'auto',
    boundaryId: 'b-auto',
    preTokens: 148_000,
    postTokens: 32_000,
  });
});

test('Codex excludes contextCompaction from tool events and emits context.compacted on item/completed', async (t) => {
  const fixture = `#!${process.execPath}
const send = m => process.stdout.write(JSON.stringify(m) + '\\n');
require('node:readline').createInterface({input:process.stdin}).on('line', line => {
 const m = JSON.parse(line);
 if (m.method === 'initialize') { send({ id: m.id, result: {} }); return; }
 if (m.method === 'thread/start') { send({ id: m.id, result: { thread: { id: 'thread-1' }, model: 'gpt-5.4' } }); return; }
 if (m.method === 'turn/start') {
  send({ id: m.id, result: { turn: { id: 'turn-1' } } });
  send({ method: 'turn/started', params: { threadId: 'thread-1', turn: { id: 'turn-1' } } });
  send({ method: 'item/started', params: { threadId: 'thread-1', item: { id: 'cmp-1', type: 'contextCompaction' } } });
  send({ method: 'item/completed', params: { threadId: 'thread-1', item: { id: 'cmp-1', type: 'contextCompaction', preTokens: 110000, postTokens: 28000 } } });
  send({ method: 'item/agentMessage/delta', params: { threadId: 'thread-1', itemId: 'msg-1', delta: 'Resumed after compact' } });
  send({ method: 'turn/completed', params: { threadId: 'thread-1', turn: { id: 'turn-1', status: 'completed' } } });
 }
});
`;
  const cwd = await mkdtemp(join(tmpdir(), 'farmslot-codex-compaction-'));
  const executable = join(cwd, 'codex');
  await writeFile(executable, fixture, { mode: 0o700 });
  let session: NativeAdapterSession | undefined;
  t.after(async () => {
    await session?.close();
    await rm(cwd, { recursive: true, force: true });
  });

  const events: NativeEventInput[] = [];
  session = await codexNativeAdapter.start({ cwd, executable, approvalMode: 'bypass' }, (event) =>
    events.push(event),
  );

  await session.send('Keep going', 'cmd-1');
  await waitFor(() => events.some((e) => e.type === 'turn.completed'), 'codex turn completion');

  assert.equal(
    events.some((e) => e.type === 'tool.started' || e.type === 'tool.completed'),
    false,
    'contextCompaction must not be emitted as a generic tool call',
  );
  const compacted = events.filter((e) => e.type === 'context.compacted');
  assert.equal(compacted.length, 1);
  assert.deepEqual(compacted[0]?.compaction, {
    trigger: 'auto',
    boundaryId: 'cmp-1',
    preTokens: 110_000,
    postTokens: 28_000,
  });
});

test('Pi emits context.compacted for auto_compaction_end and compaction both during and between turns', async (t) => {
  const fixture = `#!${process.execPath}
const send = m => process.stdout.write(JSON.stringify(m) + '\\n');
require('node:readline').createInterface({input:process.stdin}).on('line', line => {
 const m = JSON.parse(line);
 if (m.type === 'get_state') {
  send({ type: 'response', id: m.id, command: 'get_state', success: true, data: { sessionId: 'pi-1', model: { id: 'm1', provider: 'openai' } } });
  // Emit a compaction between turns before any prompt is active.
  setTimeout(() => {
   send({ type: 'auto_compaction_end', result: { firstKeptEntryId: 'pi-b-idle', tokensBefore: 95000, tokensAfter: 24000 } });
   send({ type: 'auto_compaction_end', aborted: true, result: { firstKeptEntryId: 'pi-b-aborted', tokensBefore: 50000 } });
  }, 20);
  return;
 }
 if (m.type === 'get_commands') {
  send({ type: 'response', id: m.id, command: 'get_commands', success: true, data: { commands: [] } });
  return;
 }
 if (m.type === 'prompt') {
  send({ type: 'response', id: m.id, command: 'prompt', success: true, data: {} });
  send({ type: 'agent_start' });
  send({ type: 'compaction', boundaryId: 'pi-b-turn', preTokens: 130000, postTokens: 30000 });
  send({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'Compacted' } });
  send({ type: 'agent_settled', aborted: false });
 }
});
`;
  const cwd = await mkdtemp(join(tmpdir(), 'farmslot-pi-compaction-'));
  const executable = join(cwd, 'pi');
  await writeFile(executable, fixture, { mode: 0o700 });
  let session: NativeAdapterSession | undefined;
  t.after(async () => {
    await session?.close();
    await rm(cwd, { recursive: true, force: true });
  });

  const events: NativeEventInput[] = [];
  session = await piNativeAdapter.start({ cwd, executable }, (event) => events.push(event));

  await waitFor(
    () =>
      events.some(
        (e) => e.type === 'context.compacted' && e.compaction?.boundaryId === 'pi-b-idle',
      ),
    'pi idle compaction',
  );
  await session.send('Hello Pi', 'cmd-pi-1');
  await waitFor(() => events.some((e) => e.type === 'turn.completed'), 'pi turn completion');

  const compacted = events.filter((e) => e.type === 'context.compacted');
  assert.equal(compacted.length, 2);
  assert.deepEqual(compacted[0]?.compaction, {
    trigger: 'auto',
    boundaryId: 'pi-b-idle',
    preTokens: 95_000,
    postTokens: 24_000,
  });
  assert.deepEqual(compacted[1]?.compaction, {
    trigger: 'manual',
    boundaryId: 'pi-b-turn',
    preTokens: 130_000,
    postTokens: 30_000,
  });
});

test('compactWorkerSession emits context.compacted that deduplicates cleanly with session.contextCompactions', async (t) => {
  const fixture = `#!${process.execPath}
if (process.argv.includes('--version')) { console.log('2.1.322'); process.exit(0); }
const flag = process.argv.includes('--resume') ? '--resume' : '--session-id';
const session = process.argv[process.argv.indexOf(flag) + 1];
const send = m => process.stdout.write(JSON.stringify({ ...m, session_id: m.session_id ?? session }) + '\\n');
require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
 const m = JSON.parse(line);
 if (m.type === 'control_request' && m.request.subtype === 'initialize') {
  send({ type: 'system', subtype: 'init' });
  send({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id, response: {} } });
  return;
 }
 if (m.type === 'user' && typeof m.message.content === 'string' && m.message.content.startsWith('/compact ')) {
  send({ type: 'system', subtype: 'compact_boundary', uuid: 'worker-b-1', compact_metadata: { trigger: 'manual', pre_tokens: 120000, post_tokens: 25000, duration_ms: 15 } });
  setTimeout(() => send({ type: 'result', subtype: 'success', is_error: false }), 10);
 }
});
`;
  const dir = await mkdtemp(join(tmpdir(), 'farmslot-worker-compaction-'));
  const executable = join(dir, 'claude');
  await writeFile(executable, fixture, { mode: 0o755 });
  const manager = new NativeSessionManager(join(dir, 'sessions'));
  let sessionId: string | undefined;
  t.after(async () => {
    if (sessionId) await manager.close('owner', sessionId);
    await rm(dir, { recursive: true, force: true });
  });

  const leaseId = 'lease-1';
  const session = await manager.create(
    'owner',
    { runner: 'claude', model: 'claude-sonnet-4-6', cwd: dir },
    { leaseId, executable, environment: { set: {}, unset: [] }, safetyTier: 'dangerous' },
  );
  sessionId = session.id;
  const request: NativeContextCompactionRequest = {
    operationId: 'op-worker-1',
    lineageId: 'lin-1',
    packetDigest: 'a'.repeat(64),
    nativeSessionId: session.nativeSessionId,
    focus: 'Retain key review findings',
  };
  const confirmed = await manager.compactWorker(
    'owner',
    session.id,
    session.generation,
    leaseId,
    request,
  );
  assert.equal(confirmed.status, 'confirmed');

  const read = manager.read('owner', session.id);
  const compacted = read.events.filter((event) => event.type === 'context.compacted');
  assert.equal(compacted.length, 1);
  assert.deepEqual(compacted[0]?.compaction, {
    trigger: 'manual',
    boundaryId: 'worker-b-1',
    preTokens: 120_000,
    postTokens: 25_000,
  });

  // Feeding both session.contextCompactions AND the journal events must deduplicate to 1.
  const analytics = deriveNativeSessionAnalytics({
    session: read.session,
    events: read.events,
  });
  assert.equal(analytics.compactionCount, 1);
  assert.equal(analytics.compactionTokensReclaimed, 95_000);
});

test('NativeConversationJournal preserves lifetime turns, messages, and compaction counters across 400-row eviction', () => {
  const journal = new NativeConversationJournal('host-gen-1');
  const sessionInfo = {
    id: 'sess-evict',
    generation: 'gen-1',
    hostPid: 1,
    runner: 'codex',
    nativeSessionId: 'native-evict',
    ownerPrincipalId: 'owner',
    executionNodeId: 'local',
    accountContextId: 'acct',
    cwd: '/repo',
    executable: 'codex',
    version: '1.0.0',
    mode: 'default' as const,
    accountMode: 'native' as const,
    state: 'idle' as const,
    capabilities: {
      modes: ['default' as const],
      streaming: true,
      tools: true,
      approvals: false,
      questions: false,
      interrupt: true,
      resume: true,
    },
  };
  const events: NativeSessionEvent[] = [];
  let seq = 0;
  for (let turn = 1; turn <= 140; turn++) {
    const cmdId = `c-${turn}`;
    events.push({
      sessionId: 'sess-evict',
      generation: 'gen-1',
      sequence: ++seq,
      at: '2026-12-08T00:00:00.000Z',
      type: 'command.submitted',
      commandId: cmdId,
      text: `Prompt ${turn}`,
    });
    events.push({
      sessionId: 'sess-evict',
      generation: 'gen-1',
      sequence: ++seq,
      at: '2026-12-08T00:00:01.000Z',
      type: 'text.delta',
      commandId: cmdId,
      text: `Reply ${turn}`,
    });
    if (turn === 5 || turn === 80) {
      events.push({
        sessionId: 'sess-evict',
        generation: 'gen-1',
        sequence: ++seq,
        at: '2026-12-08T00:00:02.000Z',
        type: 'context.compacted',
        commandId: cmdId,
        compaction: {
          trigger: 'auto',
          boundaryId: `b-${turn}`,
          preTokens: 100_000,
          postTokens: 30_000,
        },
      });
    }
    events.push({
      sessionId: 'sess-evict',
      generation: 'gen-1',
      sequence: ++seq,
      at: '2026-12-08T00:00:03.000Z',
      type: 'turn.completed',
      commandId: cmdId,
      status: 'completed',
    });
  }
  journal.commit({
    session: sessionInfo,
    events,
    cursor: seq,
    hasMore: false,
    commands: [],
    pendingRequests: [],
  });
  const reset = journal.resume();
  assert.equal(reset.kind, 'reset');
  assert.ok(reset.snapshot.historyBefore > 0, 'expected >400 events to evict early rows');
  assert.equal(reset.snapshot.analytics?.totalTurns, 140);
  assert.equal(reset.snapshot.analytics?.totalUserMessages, 140);
  assert.equal(reset.snapshot.analytics?.totalAssistantMessages, 140);
  assert.equal(reset.snapshot.analytics?.compactionCount, 2);
  assert.equal(reset.snapshot.analytics?.compactionTokensReclaimed, 140_000);
});
