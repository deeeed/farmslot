import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { deriveNativeSessionAnalytics, type NativeSessionEvent } from '@farmslot/protocol';

import { claudeNativeAdapter } from './claude.js';
import type { NativeAdapterSession, NativeEventInput } from './types.js';

const fixture = `#!${process.execPath}
const flag = process.argv.includes('--resume') ? '--resume' : '--session-id';
const session_id = process.argv[process.argv.indexOf(flag) + 1];
const send = m => process.stdout.write(JSON.stringify(m) + '\\n');
require('node:readline').createInterface({input:process.stdin}).on('line', line => {
 const m = JSON.parse(line);
 if (m.type === 'control_request') {
  send({type:'control_response',response:{request_id:m.request_id,subtype:'success',response:{}}});
  return;
 }
 if (m.type === 'user') {
  send({...m,session_id});
  send({type:'stream_event',session_id,event:{type:'message_start',message:{id:'msg-1'}}});
  send({type:'stream_event',session_id,event:{type:'content_block_delta',index:0,delta:{type:'thinking_delta',thinking:'Analyzing '}}});
  send({type:'stream_event',session_id,event:{type:'content_block_delta',index:0,delta:{type:'thinking_delta',thinking:'edge cases'}}});
  send({type:'stream_event',session_id,event:{type:'content_block_delta',index:1,delta:{type:'text_delta',text:'Here is the fix.'}}});
  send({type:'result',session_id,subtype:'success',is_error:false});
 }
});
`;

test('Claude stream-json forwards thinking_delta alongside text_delta', async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), 'farmslot-claude-thinking-'));
  const executable = join(cwd, 'claude');
  await writeFile(executable, fixture, { mode: 0o700 });
  let session: NativeAdapterSession | undefined;
  t.after(async () => {
    await session?.close();
    await rm(cwd, { recursive: true, force: true });
  });
  const events: NativeEventInput[] = [];
  session = await claudeNativeAdapter.start({ cwd, executable }, (event) => events.push(event));
  await session.send('Investigate the crash', 'cmd-1');
  const deadline = Date.now() + 5_000;
  while (!events.some((event) => event.type === 'turn.completed')) {
    assert(Date.now() < deadline, 'Claude turn timed out');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.deepEqual(
    events
      .filter((event) => event.commandId === 'cmd-1' && event.type === 'thinking.delta')
      .map((event) => ({ nativeId: event.nativeId, text: event.text })),
    [
      { nativeId: '0', text: 'Analyzing ' },
      { nativeId: '0', text: 'edge cases' },
    ],
  );
  assert.deepEqual(
    events
      .filter((event) => event.commandId === 'cmd-1' && event.type === 'text.delta')
      .map((event) => event.text),
    ['Here is the fix.'],
  );
});

test('Claude stream-json preserves structured provider error metadata on failed result events', async (t) => {
  const errorFixture = `#!${process.execPath}
const flag = process.argv.includes('--resume') ? '--resume' : '--session-id';
const session_id = process.argv[process.argv.indexOf(flag) + 1];
const send = m => process.stdout.write(JSON.stringify(m) + '\\n');
require('node:readline').createInterface({input:process.stdin}).on('line', line => {
 const m = JSON.parse(line);
 if (m.type === 'control_request') {
  send({type:'control_response',response:{request_id:m.request_id,subtype:'success',response:{}}});
  return;
 }
 if (m.type === 'user') {
  send({...m,session_id});
  send({type:'assistant',session_id,error:'rate_limit',message:{content:[]}});
  send({type:'result',session_id,subtype:'error_during_execution',is_error:true,status_code:429,error:{type:'rate_limit_error',message:'Too many requests'},result:'Rate limit exceeded'});
 }
});
`;
  const cwd = await mkdtemp(join(tmpdir(), 'farmslot-claude-error-meta-'));
  const executable = join(cwd, 'claude');
  await writeFile(executable, errorFixture, { mode: 0o700 });
  let session: NativeAdapterSession | undefined;
  t.after(async () => {
    await session?.close();
    await rm(cwd, { recursive: true, force: true });
  });
  const events: NativeEventInput[] = [];
  session = await claudeNativeAdapter.start({ cwd, executable }, (event) => events.push(event));
  await session.send('Review PR', 'cmd-err');
  const deadline = Date.now() + 5_000;
  while (!events.some((event) => event.type === 'turn.completed')) {
    assert(Date.now() < deadline, 'Claude error turn timed out');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  const errorEvent = events.find(
    (event) => event.commandId === 'cmd-err' && event.type === 'error',
  );
  const completedEvent = events.find(
    (event) => event.commandId === 'cmd-err' && event.type === 'turn.completed',
  );
  assert.equal(errorEvent?.text, 'Rate limit exceeded');
  assert.deepEqual(errorEvent?.data, {
    subtype: 'error_during_execution',
    httpStatusCode: 429,
    error: { type: 'rate_limit_error', message: 'Too many requests' },
  });
  assert.equal(completedEvent?.status, 'failed');
  assert.equal(completedEvent?.data?.httpStatusCode, 429);
  assert.deepEqual(completedEvent?.data?.error, {
    type: 'rate_limit_error',
    message: 'Too many requests',
  });
});

test('Claude stream-json surfaces advertised commands from initialize/init and confirms interactive /compact', async (t) => {
  const commandFixture = `#!${process.execPath}
const flag = process.argv.includes('--resume') ? '--resume' : '--session-id';
const session_id = process.argv[process.argv.indexOf(flag) + 1];
const send = m => process.stdout.write(JSON.stringify(m) + '\\n');
require('node:readline').createInterface({input:process.stdin}).on('line', line => {
 const m = JSON.parse(line);
 if (m.type === 'control_request' && m.request.subtype === 'initialize') {
  send({
   type: 'control_response',
   response: {
    request_id: m.request_id,
    subtype: 'success',
    response: {
     commands: [{ name: 'review', description: 'Review diff', argumentHint: '[ref]' }],
     skills: [{ name: 'brainstorm', description: 'Refine an idea' }],
    },
   },
  });
  return;
 }
 if (m.type === 'user') {
  send({ type: 'system', subtype: 'init', session_id, slash_commands: ['review', 'pr-comments', 'clear'], skills: ['brainstorm'] });
  if (typeof m.message.content === 'string' && m.message.content.startsWith('/compact')) {
   send({ type: 'system', subtype: 'compact_boundary', session_id, uuid: 'b-1', compact_metadata: { trigger: 'manual', pre_tokens: 9000, post_tokens: 1800 } });
   send({ type: 'result', session_id, subtype: 'success', is_error: false });
   return;
  }
  send({ type: 'system', subtype: 'compact_boundary', session_id, uuid: 'b-auto', compact_metadata: { trigger: 'auto', pre_tokens: 50000, post_tokens: 12000 } });
  send({ ...m, session_id });
  send({ type: 'stream_event', session_id, event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Normal reply' } } });
  send({ type: 'result', session_id, subtype: 'success', is_error: false });
 }
});
`;
  const cwd = await mkdtemp(join(tmpdir(), 'farmslot-claude-cmds-'));
  const executable = join(cwd, 'claude');
  await writeFile(executable, commandFixture, { mode: 0o700 });
  let session: NativeAdapterSession | undefined;
  t.after(async () => {
    await session?.close();
    await rm(cwd, { recursive: true, force: true });
  });
  const events: NativeEventInput[] = [];
  const commandUpdates: unknown[] = [];
  session = await claudeNativeAdapter.start(
    {
      cwd,
      executable,
      onCommands: (commands) => commandUpdates.push(commands),
    },
    (event) => events.push(event),
  );
  assert.deepEqual(session.availableCommands, [
    { name: 'brainstorm', source: 'skill', description: 'Refine an idea' },
    { name: 'review', source: 'runner', description: 'Review diff', argumentHint: '[ref]' },
  ]);

  await session.send('/compact focus on auth', 'cmd-compact');
  const deadline = Date.now() + 5_000;
  while (
    !events.some((event) => event.commandId === 'cmd-compact' && event.type === 'turn.completed')
  ) {
    assert(Date.now() < deadline, 'Claude interactive compact timed out');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.deepEqual(
    session.availableCommands?.map((item) => item.name),
    ['brainstorm', 'review', 'pr-comments'],
  );
  assert(commandUpdates.length >= 2);
  assert.equal(
    events.find((event) => event.commandId === 'cmd-compact' && event.type === 'text.delta')?.text,
    'Context compacted (9,000 → 1,800 tokens).',
  );
  assert.equal(
    events.find((event) => event.commandId === 'cmd-compact' && event.type === 'command.accepted')
      ?.text,
    '/compact focus on auth',
  );

  // Auto-compaction during an ordinary turn must NOT splice a compaction notice into the reply.
  await session.send('Explain auth flow', 'cmd-normal');
  const normalDeadline = Date.now() + 5_000;
  while (
    !events.some((event) => event.commandId === 'cmd-normal' && event.type === 'turn.completed')
  ) {
    assert(Date.now() < normalDeadline, 'Claude normal turn timed out');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.deepEqual(
    events
      .filter((event) => event.commandId === 'cmd-normal' && event.type === 'text.delta')
      .map((event) => event.text),
    ['Normal reply'],
  );
});

test('Claude Agent with run_in_background stays running across turn.completed and settles on task_notification with inherited model', async (t) => {
  const bgFixture = `#!${process.execPath}
const flag = process.argv.includes('--resume') ? '--resume' : '--session-id';
const session_id = process.argv[process.argv.indexOf(flag) + 1];
const send = m => process.stdout.write(JSON.stringify(m) + '\\n');
let turnCount = 0;
require('node:readline').createInterface({input:process.stdin}).on('line', line => {
  const m = JSON.parse(line);
  if (m.type === 'control_request') {
    send({type:'control_response',response:{request_id:m.request_id,subtype:'success',response:{}}});
    return;
  }
  if (m.type === 'user') {
    turnCount += 1;
    if (turnCount === 1) {
      send({type:'system',subtype:'init',session_id,model:'claude-sonnet-4-6'});
      send({...m,session_id});
      send({
        type:'assistant',
        session_id,
        message:{
          model:'claude-sonnet-4-6',
          content:[{
            type:'tool_use',
            id:'toolu_bg_1',
            name:'Agent',
            input:{
              description:'Audit background suite',
              subagent_type:'Explore',
              run_in_background:true,
              prompt:'Inspect tests in background.',
            },
          }],
        },
      });
      send({
        type:'user',
        session_id,
        message:{
          content:[{
            type:'tool_result',
            tool_use_id:'toolu_bg_1',
            content:'Agent launched in background.',
          }],
        },
      });
      send({type:'result',session_id,subtype:'success',is_error:false});
      setTimeout(() => {
        send({type:'system',subtype:'task_started',session_id,tool_use_id:'toolu_bg_1',task_id:'bg-task-42'});
      }, 10);
      setTimeout(() => {
        send({type:'system',subtype:'task_progress',session_id,task_id:'bg-task-42',last_tool_name:'Grep'});
      }, 25);
      setTimeout(() => {
        send({type:'system',subtype:'task_notification',session_id,task_id:'bg-task-42',status:'completed',usage:{total_tokens:18000,duration_ms:4200}});
      }, 60);
    }
  }
});
`;
  const cwd = await mkdtemp(join(tmpdir(), 'farmslot-claude-bg-subagent-'));
  const executable = join(cwd, 'claude');
  await writeFile(executable, bgFixture, { mode: 0o700 });
  let session: NativeAdapterSession | undefined;
  t.after(async () => {
    await session?.close();
    await rm(cwd, { recursive: true, force: true });
  });
  const events: NativeEventInput[] = [];
  session = await claudeNativeAdapter.start({ cwd, executable }, (event) => events.push(event));
  await session.send('Run background audit', 'cmd-bg');

  const waitFor = async (pred: () => boolean) => {
    const deadline = Date.now() + 5_000;
    while (!pred()) {
      assert(Date.now() < deadline, 'Claude background subagent test timed out');
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  };

  await waitFor(() =>
    events.some(
      (e) => e.type === 'subagent.updated' && e.subagent?.childSessionId === 'bg-task-42',
    ),
  );
  const toSessionEvents = (): NativeSessionEvent[] =>
    events.map((input, idx) => ({
      ...input,
      sessionId: 's-claude-bg',
      generation: 'g1',
      sequence: idx + 1,
      at: new Date(Date.UTC(2026, 11, 7, 0, 0, idx)).toISOString(),
    }));

  const afterTurn = deriveNativeSessionAnalytics({
    session: { runner: 'claude', state: 'idle' },
    events: toSessionEvents(),
  });
  assert.equal(afterTurn.subagentCount, 1);
  assert.equal(afterTurn.activeSubagentCount, 1);
  assert.equal(afterTurn.subagents[0]?.status, 'running');
  assert.equal(afterTurn.subagents[0]?.childSessionId, 'bg-task-42');
  assert.equal(afterTurn.subagents[0]?.model, 'claude-sonnet-4-6');
  assert.equal(afterTurn.subagents[0]?.modelInherited, true);

  await waitFor(() => events.some((e) => e.type === 'subagent.completed'));
  const afterNotification = deriveNativeSessionAnalytics({
    session: { runner: 'claude', state: 'idle' },
    events: toSessionEvents(),
  });
  assert.equal(afterNotification.subagentCount, 1);
  assert.equal(afterNotification.activeSubagentCount, 0);
  assert.equal(afterNotification.subagents[0]?.status, 'completed');
  assert.equal(afterNotification.subagents[0]?.tokens, 18_000);
  assert.equal(afterNotification.subagents[0]?.usageIncludedInParent, true);
  assert.equal(afterNotification.totalTokens, 0);
});
