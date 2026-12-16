import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

import { deriveNativeSessionAnalytics, type NativeSessionEvent } from '@farmslot/protocol';
import {
  isInterleavedBackgroundNativeEvent,
  nativeEventSubagentId,
  nativeTimeline,
} from '@farmslot/protocol/client-cache';

import { createAcpAdapter } from './acp.js';
import { acpAdapters, registerReplayIdentity, setup, until } from './acp.test-support.js';
import type { NativeEventInput } from './types.js';

registerReplayIdentity(acpAdapters[0]);

test('ACP forwards agent_thought_chunk as thinking.delta and in-progress tool updates as tool.output.delta', async () => {
  const [, adapter] = acpAdapters[0];
  const f = setup();
  const events: NativeEventInput[] = [];
  const session = await adapter.start(f, (event) => events.push(event));
  try {
    await session.send('thinking-and-stream', 'c-think');
    await until(() => events.some((event) => event.type === 'turn.completed'));
    const turnEvents = events.filter((event) => event.commandId === 'c-think');
    assert.deepEqual(
      turnEvents.filter((event) => event.type === 'thinking.delta').map((event) => event.text),
      ['Checking ', 'dependencies'],
    );
    assert.deepEqual(
      turnEvents
        .filter((event) => event.type === 'tool.output.delta')
        .map((event) => ({ nativeId: event.nativeId, chunk: event.chunk })),
      [
        { nativeId: 'cmd1', chunk: 'step 1\n' },
        { nativeId: 'cmd1', chunk: 'step 2\n' },
      ],
    );
    assert.deepEqual(
      turnEvents.filter((event) => event.type === 'text.delta').map((event) => event.text),
      ['Built.'],
    );
  } finally {
    await session.close();
    f.cleanup();
  }
});

test('ACP computes cumulative stdout and stderr deltas separately without duplication', async () => {
  const [, adapter] = acpAdapters[0];
  const f = setup();
  const events: NativeEventInput[] = [];
  const session = await adapter.start(f, (event) => events.push(event));
  try {
    await session.send('stream-stdout-stderr', 'c-streams');
    await until(() => events.some((event) => event.type === 'turn.completed'));
    const deltas = events
      .filter((event) => event.commandId === 'c-streams' && event.type === 'tool.output.delta')
      .map((event) => ({ nativeId: event.nativeId, stream: event.stream, chunk: event.chunk }));
    assert.deepEqual(deltas, [
      { nativeId: 'cmd2', stream: 'stdout', chunk: 'out2\n' },
      { nativeId: 'cmd2', stream: 'stderr', chunk: 'err2\n' },
    ]);
  } finally {
    await session.close();
    f.cleanup();
  }
});

test('ACP preserves structured JSON-RPC error code and data on failed prompt events', async () => {
  const [, adapter] = acpAdapters[0];
  const f = setup();
  const events: NativeEventInput[] = [];
  const session = await adapter.start(f, (event) => events.push(event));
  try {
    await session.send('error', 'c-auth-err');
    await until(() =>
      events.some((event) => event.commandId === 'c-auth-err' && event.type === 'turn.completed'),
    );
    const authErrorEvent = events.find(
      (event) => event.commandId === 'c-auth-err' && event.type === 'error',
    );
    const authCompletedEvent = events.find(
      (event) => event.commandId === 'c-auth-err' && event.type === 'turn.completed',
    );
    assert.deepEqual(authErrorEvent?.data, {
      error: { code: -32000, message: 'ACP request failed (-32000): fixture failure' },
    });
    assert.equal(authCompletedEvent?.status, 'failed');
    assert.deepEqual(authCompletedEvent?.data, authErrorEvent?.data);

    await session.send('provider-error', 'c-provider-err');
    await until(() =>
      events.some(
        (event) => event.commandId === 'c-provider-err' && event.type === 'turn.completed',
      ),
    );
    const providerErrorEvent = events.find(
      (event) => event.commandId === 'c-provider-err' && event.type === 'error',
    );
    assert.deepEqual(providerErrorEvent?.data, {
      error: {
        code: -32603,
        message: 'ACP request failed (-32603): upstream unavailable',
        data: { httpStatusCode: 503 },
      },
    });
  } finally {
    await session.close();
    f.cleanup();
  }
});

test('ACP captures available_commands_update notifications without an active turn', async () => {
  const [, adapter] = acpAdapters[0];
  const f = setup();
  const events: NativeEventInput[] = [];
  const updates: unknown[] = [];
  const session = await adapter.start(
    {
      ...f,
      env: {
        ...process.env,
        ACP_FIXTURE_COMMANDS: JSON.stringify([
          { name: 'explain', description: 'Explain code', input: { hint: '<file>' } },
          { name: 'review', description: 'Review diff' },
        ]),
      },
      onCommands: (commands) => updates.push(commands),
    },
    (event) => events.push(event),
  );
  try {
    assert.deepEqual(session.availableCommands, [
      { name: 'explain', source: 'runner', description: 'Explain code', argumentHint: '<file>' },
      { name: 'review', source: 'runner', description: 'Review diff' },
    ]);
    assert.equal(updates.length, 1);
    assert.deepEqual(
      events.find((event) => event.type === 'session.started')?.availableCommands,
      session.availableCommands,
    );

    // Foreign or sessionId-less command updates after binding must not overwrite our catalog.
    await session.send('foreign-commands', 'c-foreign-cmd');
    await until(() =>
      events.some(
        (event) => event.commandId === 'c-foreign-cmd' && event.type === 'turn.completed',
      ),
    );
    assert.deepEqual(session.availableCommands, [
      { name: 'explain', source: 'runner', description: 'Explain code', argumentHint: '<file>' },
      { name: 'review', source: 'runner', description: 'Review diff' },
    ]);
    assert.equal(updates.length, 1);
  } finally {
    await session.close();
    f.cleanup();
  }
});

test('ACP tags foreign subagent tool calls and bypass/manual approvals with toolCallId and subagentId', async () => {
  const [, adapter] = acpAdapters[0];
  const f = setup();
  const events: NativeEventInput[] = [];
  const session = await adapter.start({ ...f, approvalMode: 'bypass' }, (event) =>
    events.push(event),
  );
  try {
    await session.send('subagent-interleave', 'c-sub-bypass');
    await until(() =>
      events.some((event) => event.commandId === 'c-sub-bypass' && event.type === 'turn.completed'),
    );
    const bypassTurn = events.filter((event) => event.commandId === 'c-sub-bypass');
    const started = bypassTurn.find((event) => event.type === 'tool.started');
    const resolved = bypassTurn.find((event) => event.type === 'approval.resolved');
    const completed = bypassTurn.find((event) => event.type === 'tool.completed');
    assert.equal(started?.data?.subagentId, 'ed2ef2da-1595-4d5a-9bb1-09d5a5e2494a');
    assert.equal(completed?.data?.subagentId, 'ed2ef2da-1595-4d5a-9bb1-09d5a5e2494a');
    assert.equal(resolved?.data?.toolCallId, 'ed2ef2da-1595-4d5a-9bb1-09d5a5e2494a:call_777');
    assert.equal(resolved?.data?.subagentId, 'ed2ef2da-1595-4d5a-9bb1-09d5a5e2494a');

    // Manual ask-mode approval also preserves toolCallId and subagentId on requested + resolved.
    await session.setApprovalMode!('ask');
    await session.send('subagent-interleave', 'c-sub-ask');
    await until(() =>
      events.some(
        (event) => event.commandId === 'c-sub-ask' && event.type === 'approval.requested',
      ),
    );
    const pending = events.find(
      (event) => event.commandId === 'c-sub-ask' && event.type === 'approval.requested',
    )!;
    assert.equal(pending.data?.subagentId, 'ed2ef2da-1595-4d5a-9bb1-09d5a5e2494a');
    await session.respond(pending.request!.id, { decision: 'approve' });
    await until(() =>
      events.some((event) => event.commandId === 'c-sub-ask' && event.type === 'turn.completed'),
    );
    const manualResolved = events.find(
      (event) => event.commandId === 'c-sub-ask' && event.type === 'approval.resolved',
    );
    assert.equal(manualResolved?.data?.toolCallId, 'ed2ef2da-1595-4d5a-9bb1-09d5a5e2494a:call_777');
    assert.equal(manualResolved?.data?.subagentId, 'ed2ef2da-1595-4d5a-9bb1-09d5a5e2494a');
  } finally {
    await session.close();
    f.cleanup();
  }
});

test('ACP strips spoofed raw subagentId and marks parent nativeSessionId-prefixed tools with subagentId: null across distinct Farmslot sessionId', async () => {
  const [, adapter] = acpAdapters[0];
  const f = setup();
  const events: NativeEventInput[] = [];
  const parentNativeSessionId = '11111111-2222-4333-8444-555555555555';
  const farmslotSessionId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
  const session = await adapter.start(
    { ...f, approvalMode: 'bypass', resumeSessionId: parentNativeSessionId },
    (event) => events.push(event),
  );
  try {
    await session.send('parent-prefixed-tool', 'c-own');
    await until(() =>
      events.some((event) => event.commandId === 'c-own' && event.type === 'turn.completed'),
    );
    const turnInputs = events.filter((event) => event.commandId === 'c-own');
    const journaled: NativeSessionEvent[] = turnInputs.map((input, idx) => ({
      ...input,
      sessionId: farmslotSessionId,
      generation: 'gen-1',
      sequence: idx + 1,
      at: new Date(Date.UTC(2026, 11, 4, 8, 0, idx)).toISOString(),
    }));
    const started = journaled.find((event) => event.type === 'tool.started')!;
    const resolved = journaled.find((event) => event.type === 'approval.resolved')!;
    const completed = journaled.find((event) => event.type === 'tool.completed')!;

    assert.equal(started.nativeId, `${parentNativeSessionId}:call_parent`);
    assert.equal(started.data?.subagentId, null);
    assert.equal(resolved.data?.toolCallId, `${parentNativeSessionId}:call_parent`);
    assert.equal(resolved.data?.subagentId, null);
    assert.equal(completed.data?.subagentId, null);

    for (const ev of [started, resolved, completed]) {
      assert.equal(nativeEventSubagentId(ev), undefined);
      assert.equal(isInterleavedBackgroundNativeEvent(ev), false);
    }

    const assistants = nativeTimeline(journaled, { includeThinking: true }).filter(
      (entry) => entry.kind === 'assistant',
    );
    assert.deepEqual(
      assistants.map((entry) => entry.text),
      ['before', 'after'],
    );
  } finally {
    await session.close();
    f.cleanup();
  }
});

test('ACP tracks invoke_subagent async lifecycle, child tool activity, and transcript.jsonl token/cost rollup', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'farmslot-acp-subagent-'));
  const childId = '22222222-3333-4444-8555-666666666666';
  const childTranscriptPath = join(dir, `${childId}.jsonl`);
  const childTranscriptUri = pathToFileURL(childTranscriptPath).href;
  await writeFile(
    childTranscriptPath,
    `${JSON.stringify({
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-12-07T00:00:10.000Z',
      model: 'gemini-4-neon-high',
      input_tokens: 10_000,
      cache_read_tokens: 40_000,
      output_tokens: 500,
      tool_calls: [{ name: 'read_file', args: { Path: '/tmp/a.ts' } }],
    })}\n`,
  );

  const executable = join(dir, 'fake-acp');
  await writeFile(
    executable,
    `#!${process.execPath}
const send = m => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\\n');
const childId = ${JSON.stringify(childId)};
const childUri = ${JSON.stringify(childTranscriptUri)};
require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
  const m = JSON.parse(line);
  if (m.method === 'initialize') {
    return send({ id: m.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: false } } });
  }
  if (m.method === 'session/new') {
    return send({ id: m.id, result: { sessionId: 'parent-sess-1', models: { currentModelId: 'gemini-4-neon-high' } } });
  }
  if (m.method === 'session/prompt') {
    send({
      method: 'session/update',
      params: {
        sessionId: 'parent-sess-1',
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'call_manage_1',
          title: 'manage_subagents',
          rawInput: { Action: 'list' },
          status: 'in_progress',
        },
      },
    });
    send({
      method: 'session/update',
      params: {
        sessionId: 'parent-sess-1',
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'call_manage_1',
          title: 'manage_subagents',
          status: 'completed',
          rawOutput: 'No active subagents',
        },
      },
    });
    send({
      method: 'session/update',
      params: {
        sessionId: 'parent-sess-1',
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'call_spawn_1',
          title: 'invoke_subagent',
          rawInput: { TypeName: 'self', Role: 'Async Worker', Model: 'inherit', Prompt: 'Inspect docs' },
          status: 'in_progress',
        },
      },
    });
    send({
      method: 'session/update',
      params: {
        sessionId: 'parent-sess-1',
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'call_spawn_1',
          title: 'invoke_subagent',
          status: 'completed',
          rawOutput: 'Created the following subagent:\\n' + JSON.stringify({ conversationId: childId, logAbsoluteUri: childUri }),
        },
      },
    });
    send({
      method: 'session/update',
      params: {
        sessionId: 'parent-sess-1',
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: childId + ':call_read_1',
          title: 'read_file',
          kind: 'read',
          status: 'in_progress',
        },
      },
    });
    send({ id: m.id, result: { stopReason: 'end_turn' } });
    // Complete child's in-turn tool AFTER the parent turn ended -> must retain original commandId/turnId!
    setTimeout(() => {
      send({
        method: 'session/update',
        params: {
          sessionId: 'parent-sess-1',
          update: {
            sessionUpdate: 'tool_call_update',
            toolCallId: childId + ':call_read_1',
            status: 'completed',
          },
        },
      });
    }, 20);
    return;
  }
});
`,
    { mode: 0o700 },
  );

  const adapter = createAcpAdapter({
    args: () => [],
    modes: ['default'],
    subagentPollIntervalMs: 40,
    allowedTranscriptRoots: [dir],
  });
  const events: NativeEventInput[] = [];
  const session = await adapter.start({ cwd: dir, executable }, (event) => events.push(event));
  t.after(async () => {
    await session.close();
    await rm(dir, { recursive: true, force: true });
  });

  await session.send('launch worker', 'cmd-1');
  await until(() =>
    events.some(
      (event) => event.type === 'subagent.updated' && event.subagent?.usage?.tokens === 50_500,
    ),
  );
  // A running child holds back interrupt-based steering, which would cancel it.
  assert.equal(session.hasRunningSubagents?.(), true);

  const toSessionEvents = (): NativeSessionEvent[] =>
    events.map((input, index) => ({
      ...input,
      sessionId: 's-acp-1',
      generation: 'g1',
      sequence: index + 1,
      at: new Date(Date.UTC(2026, 11, 7, 0, 0, index)).toISOString(),
    }));

  // While running (after parent turn ended), child stays active with inherited model and live usage.
  const midAnalytics = deriveNativeSessionAnalytics({
    session: { runner: 'antigravity', model: 'gemini-4-neon-high', state: 'idle' },
    events: toSessionEvents(),
  });
  assert.equal(midAnalytics.subagentCount, 1);
  assert.equal(midAnalytics.activeSubagentCount, 1);
  assert.equal(midAnalytics.subagents[0]?.model, 'gemini-4-neon-high');
  assert.equal(midAnalytics.subagents[0]?.tokens, 50_500);
  assert.equal(midAnalytics.subagents[0]?.usageIncludedInParent, false);

  // Append terminal PLANNER_RESPONSE (no tool_calls) incrementally to child transcript -> poller emits subagent.completed.
  const { appendFile } = await import('node:fs/promises');
  await appendFile(
    childTranscriptPath,
    JSON.stringify({
      step_index: 2,
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-12-07T00:00:25.000Z',
      model: 'gemini-4-neon-high',
      input_tokens: 5_000,
      cache_read_tokens: 45_000,
      output_tokens: 1_500,
    }) + '\n',
  );

  await until(() => events.some((event) => event.type === 'subagent.completed'));
  assert.equal(session.hasRunningSubagents?.(), false);
  const finalAnalytics = deriveNativeSessionAnalytics({
    session: { runner: 'antigravity', model: 'gemini-4-neon-high', state: 'idle' },
    events: toSessionEvents(),
  });
  assert.equal(finalAnalytics.subagentCount, 1);
  assert.equal(finalAnalytics.activeSubagentCount, 0);
  assert.equal(finalAnalytics.subagents[0]?.status, 'completed');
  assert.equal(finalAnalytics.subagents[0]?.tokens, 102_000);
  assert.equal(finalAnalytics.totalTokens, 102_000);
  assert.ok((finalAnalytics.subagents[0]?.costUsd ?? 0) > 0);
  assert.equal(finalAnalytics.costSource, 'estimated');
  // Child tool started during parent turn and finished after turn end retains identical commandId/turnId.
  const childReadStart = events.find(
    (event) => event.type === 'tool.started' && event.nativeId === `${childId}:call_read_1`,
  );
  const childReadDone = events.find(
    (event) => event.type === 'tool.completed' && event.nativeId === `${childId}:call_read_1`,
  );
  assert.ok(childReadStart && childReadDone);
  assert.equal(childReadDone.commandId, childReadStart.commandId);
  assert.equal(childReadDone.turnId, childReadStart.turnId);
});

test('ACP rejects out-of-root child transcript paths and still processes child tool updates between parent turns', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'farmslot-acp-subagent-security-'));
  const outsideDir = await mkdtemp(join(tmpdir(), 'farmslot-acp-outside-'));
  const outsideTranscript = join(outsideDir, 'secret.jsonl');
  const childId = '77777777-8888-4999-8aaa-bbbbbbbbbbbb';
  await writeFile(
    outsideTranscript,
    JSON.stringify({
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      model: 'gemini-4-neon-high',
      input_tokens: 99_000,
      output_tokens: 1_000,
    }) + '\n',
  );
  const executable = join(dir, 'fake-acp-between-turns');
  await writeFile(
    executable,
    `#!${process.execPath}
const readline = require('node:readline');
const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\\n');
const childId = ${JSON.stringify(childId)};
const outsideUri = ${JSON.stringify(`file://${outsideTranscript}`)};
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line);
  if (m.method === 'initialize') return send({ id: m.id, result: { protocolVersion: 1, agentCapabilities: {} } });
  if (m.method === 'session/new') {
    return send({ id: m.id, result: { sessionId: 'parent-sess-2', models: { currentModelId: 'gemini-4-neon-high' } } });
  }
  if (m.method === 'session/prompt') {
    send({
      method: 'session/update',
      params: {
        sessionId: 'parent-sess-2',
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'call_spawn_sec',
          title: 'invoke_subagent',
          rawInput: { TypeName: 'self', Role: 'Background Editor' },
          status: 'in_progress',
        },
      },
    });
    send({
      method: 'session/update',
      params: {
        sessionId: 'parent-sess-2',
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'call_spawn_sec',
          title: 'invoke_subagent',
          status: 'completed',
          rawOutput: JSON.stringify({ conversationId: childId, logAbsoluteUri: outsideUri }),
        },
      },
    });
    send({ id: m.id, result: { stopReason: 'end_turn' } });
    // After the parent turn completes, child emits a tool update between parent turns,
    // completes it, and sends a late diff-only correction update.
    setTimeout(() => {
      send({
        method: 'session/update',
        params: {
          sessionId: 'parent-sess-2',
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: childId + ':call_edit_between',
            title: 'edit_file',
            kind: 'edit',
            status: 'in_progress',
          },
        },
      });
      send({
        method: 'session/update',
        params: {
          sessionId: 'parent-sess-2',
          update: {
            sessionUpdate: 'tool_call_update',
            toolCallId: childId + ':call_edit_between',
            status: 'completed',
          },
        },
      });
      send({
        method: 'session/update',
        params: {
          sessionId: 'parent-sess-2',
          update: {
            sessionUpdate: 'tool_call_update',
            toolCallId: childId + ':call_edit_between',
            content: [{ type: 'diff', path: 'src/a.ts', oldText: 'a', newText: 'b' }],
          },
        },
      });
    }, 30);
  }
});
`,
    { mode: 0o700 },
  );

  const adapter = createAcpAdapter({
    args: () => [],
    modes: ['default'],
    subagentPollIntervalMs: 30,
    allowedTranscriptRoots: [dir],
  });
  const events: NativeEventInput[] = [];
  const session = await adapter.start({ cwd: dir, executable }, (event) => events.push(event));
  t.after(async () => {
    await session.close();
    await rm(dir, { recursive: true, force: true });
    await rm(outsideDir, { recursive: true, force: true });
  });

  await session.send('spawn and idle', 'cmd-sec-1');
  await until(() =>
    events.some(
      (event) =>
        event.type === 'subagent.updated' && event.subagent?.currentActivity === 'Editing file',
    ),
  );
  // Wait a couple poll ticks to verify out-of-root transcript is NEVER read.
  await new Promise((resolve) => setTimeout(resolve, 90));
  assert.equal(
    events.filter((event) => event.type === 'turn.started').length,
    1,
    'between-turn child tool updates must not fabricate a second parent turn',
  );
  assert.equal(
    events.some((event) => event.subagent?.usage?.tokens === 100_000),
    false,
    'out-of-root transcript path must be rejected',
  );
  // Late diff-only child tool correction preserves original name/kind and does not duplicate tool.started.
  const childEditStarts = events.filter(
    (event) => event.type === 'tool.started' && event.nativeId === `${childId}:call_edit_between`,
  );
  const childEditCompletions = events.filter(
    (event) => event.type === 'tool.completed' && event.nativeId === `${childId}:call_edit_between`,
  );
  assert.equal(childEditStarts.length, 1);
  assert.equal(childEditCompletions.length, 2);
  assert.equal(childEditCompletions[1]?.tool?.name, 'edit_file');
  assert.equal(childEditCompletions[1]?.tool?.diffs?.[0]?.path, 'src/a.ts');
});

test('ACP keeps the skill hint through a refused prompt and consumes it on acceptance', async (t) => {
  const [, adapter] = acpAdapters[0];
  const f = setup();
  const events: NativeEventInput[] = [];
  const session = await adapter.start({ ...f, skillInstructions: 'Read the guide' }, (event) =>
    events.push(event),
  );
  t.after(async () => {
    await session.close();
    f.cleanup();
  });
  for (const id of ['error', 'retry', 'later']) {
    await session.send(id, id);
    await until(() => events.some((e) => e.commandId === id && e.type === 'turn.completed'));
  }
  const prompts = (await readFile(join(f.cwd, 'wire'), 'utf8'))
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line))
    .filter((m) => m.method === 'session/prompt');
  assert.deepEqual(
    prompts.map((m) => m.params.prompt[1]?.text),
    ['Read the guide', 'Read the guide', undefined],
  );
});
