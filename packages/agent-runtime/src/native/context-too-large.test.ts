import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  CONTEXT_TOO_LARGE_ERROR_CODE,
  CONTEXT_TOO_LARGE_USER_ACTION,
  detectNativeSnapshotContextTooLarge,
  type NativeSessionInfo,
} from '@farmslot/protocol';

import { appendSessionEvent } from './manager/events.js';
import { type ManagerState, NativeCommandReceipts, type SessionRecord } from './manager/types.js';
import { NativeAttachmentStore } from './attachments.js';
import { claudeNativeAdapter } from './claude.js';
import { codexNativeAdapter } from './codex.js';
import { cursorNativeAdapter } from './cursor.js';
import { piNativeAdapter } from './pi.js';
import type { NativeAdapter, NativeAdapterSession } from './types.js';
import { NativeWorkerHistory } from './worker-history.js';

function makeManagerState(root: string): ManagerState {
  return {
    root,
    executionNodeId: 'local',
    sessions: new Map(),
    waitingSessions: new Set(),
    archived: new WeakSet(),
    dormant: new WeakMap(),
    hydrated: new Set(),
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

function makeRecord(sessionId: string, runner: string): SessionRecord {
  const info: NativeSessionInfo = {
    id: sessionId,
    generation: 'gen-1',
    executionNodeId: 'local',
    ownerPrincipalId: 'owner',
    runner,
    nativeSessionId: 'native-1',
    accountContextId: 'account-1',
    cwd: '/fixture',
    executable: runner,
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
      questions: false,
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

async function runAdapter413Case(
  t: test.TestContext,
  options: {
    runner: string;
    adapter: NativeAdapter;
    script: string;
    expectedSnippet: RegExp;
  },
): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), `farmslot-413-mgr-${options.runner}-`));
  const cwd = await mkdtemp(join(tmpdir(), `farmslot-413-cwd-${options.runner}-`));
  const executable = join(cwd, options.runner);
  await writeFile(executable, options.script, { mode: 0o700 });
  let session: NativeAdapterSession | undefined;
  t.after(async () => {
    await session?.close();
    rmSync(root, { recursive: true, force: true });
    await rm(cwd, { recursive: true, force: true });
  });

  const state = makeManagerState(root);
  const record = makeRecord(`session-${options.runner}`, options.runner);
  session = await options.adapter.start({ cwd, executable, approvalMode: 'bypass' }, (event) =>
    appendSessionEvent(state, record, event),
  );
  await session.send('Inspect artifact and continue', 'cmd-413');
  const deadline = Date.now() + 5_000;
  while (!record.events.some((event) => event.type === 'turn.completed')) {
    assert(Date.now() < deadline, `${options.runner} 413 turn timed out`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }

  assert.equal(record.info.state, 'idle');
  assert.equal(record.info.errorCode, CONTEXT_TOO_LARGE_ERROR_CODE);
  assert.equal(record.info.errorUserAction, CONTEXT_TOO_LARGE_USER_ACTION);
  assert.match(record.info.error ?? '', options.expectedSnippet);

  const errorEvent = record.events.find((event) => event.type === 'error');
  const completedEvent = record.events.find((event) => event.type === 'turn.completed');
  assert.equal(errorEvent?.errorCode, CONTEXT_TOO_LARGE_ERROR_CODE);
  assert.equal(completedEvent?.status, 'failed');
  assert.equal(completedEvent?.errorCode, CONTEXT_TOO_LARGE_ERROR_CODE);

  const detected = detectNativeSnapshotContextTooLarge({
    session: record.info,
    events: record.events,
  });
  assert.equal(detected?.code, CONTEXT_TOO_LARGE_ERROR_CODE);
  assert.match(detected?.detail ?? '', options.expectedSnippet);
}

test('Pi runner 413 ContentTooLarge surfaces standardized context-too-large state and event code', async (t) => {
  const script = `#!${process.execPath}
const send = m => process.stdout.write(JSON.stringify(m) + '\\n');
require('node:readline').createInterface({input:process.stdin}).on('line', line => {
 const m = JSON.parse(line);
 if (m.type === 'get_state') return send({type:'response',id:m.id,command:'get_state',success:true,data:{sessionId:'pi-413',model:{id:'test-model',provider:'test-provider',input:['text','image']}}});
 if (m.type === 'get_commands') return send({type:'response',id:m.id,command:'get_commands',success:true,data:{commands:[]}});
 if (m.type === 'prompt') {
  send({type:'response',id:m.id,command:'prompt',success:true,data:{disposition:'started'}});
  send({type:'agent_start'});
  send({type:'message_end',message:{role:'assistant',stopReason:'error',errorMessage:'413 ContentTooLarge: request payload exceeds limit'}});
  send({type:'agent_settled',aborted:false});
 }
});
`;
  await runAdapter413Case(t, {
    runner: 'pi',
    adapter: piNativeAdapter,
    script,
    expectedSnippet: /413 ContentTooLarge/i,
  });
});

test('Claude runner HTTP 413 request_too_large surfaces standardized context-too-large state and event code', async (t) => {
  const script = `#!${process.execPath}
const flag = process.argv.includes('--resume') ? '--resume' : '--session-id';
const session_id = process.argv[process.argv.indexOf(flag) + 1];
const send = m => process.stdout.write(JSON.stringify(m) + '\\n');
require('node:readline').createInterface({input:process.stdin}).on('line', line => {
 const m = JSON.parse(line);
 if (m.type === 'control_request') return send({type:'control_response',response:{request_id:m.request_id,subtype:'success',response:{}}});
 if (m.type === 'user') {
  send({...m,session_id});
  send({type:'result',session_id,subtype:'error_during_execution',is_error:true,status_code:413,error:{type:'request_too_large',message:'Request exceeds the maximum size'},result:'API Error: 413 request_too_large'});
 }
});
`;
  await runAdapter413Case(t, {
    runner: 'claude',
    adapter: claudeNativeAdapter,
    script,
    expectedSnippet: /413|request_too_large/i,
  });
});

test('Codex runner HTTP 413 surfaces standardized context-too-large state and event code', async (t) => {
  const script = `#!${process.execPath}
const send = m => process.stdout.write(JSON.stringify(m) + '\\n');
require('node:readline').createInterface({input:process.stdin}).on('line', line => {
 const m = JSON.parse(line);
 if (m.method === 'initialize') return send({id:m.id,result:{serverInfo:{name:'codex',version:'0.166.0'}}});
 if (m.method === 'thread/start') return send({id:m.id,result:{thread:{id:'thread-413'},model:'gpt-5.4'}});
 if (m.method === 'turn/start') {
  send({id:m.id,result:{turn:{id:'turn-413'}}});
  send({method:'turn/started',params:{threadId:'thread-413',turn:{id:'turn-413'}}});
  send({method:'error',params:{threadId:'thread-413',error:{message:'413 Payload Too Large',codexErrorInfo:{httpStatusCode:413}}}});
  send({method:'turn/completed',params:{threadId:'thread-413',turn:{id:'turn-413',status:'failed',error:{message:'413 Payload Too Large',codexErrorInfo:{httpStatusCode:413}}}}});
 }
});
`;
  await runAdapter413Case(t, {
    runner: 'codex',
    adapter: codexNativeAdapter,
    script,
    expectedSnippet: /413 Payload Too Large/i,
  });
});

test('ACP/Cursor runner HTTP 413 surfaces standardized context-too-large state and event code', async (t) => {
  const script = `#!${process.execPath}
const send = m => process.stdout.write(JSON.stringify({jsonrpc:'2.0',...m}) + '\\n');
require('node:readline').createInterface({input:process.stdin}).on('line', line => {
 const m = JSON.parse(line);
 if (m.method === 'initialize') return send({id:m.id,result:{protocolVersion:1,authMethods:[{id:'cursor_login'}],agentCapabilities:{loadSession:true}}});
 if (m.method === 'authenticate') return send({id:m.id,result:{}});
 if (m.method === 'session/new') return send({id:m.id,result:{sessionId:'acp-413',modes:{availableModes:[{id:'agent'}]}}});
 if (m.method === 'session/set_mode') return send({id:m.id,result:{}});
 if (m.method === 'session/prompt') return send({id:m.id,error:{code:-32603,message:'Request entity too large',data:{httpStatusCode:413}}});
});
`;
  await runAdapter413Case(t, {
    runner: 'cursor',
    adapter: cursorNativeAdapter,
    script,
    expectedSnippet: /Request entity too large/i,
  });
});

test('appendSessionEvent handles willRetry 413 recovery vs failed settlement and ignores non-413 errors', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'farmslot-413-events-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const state = makeManagerState(root);
  const record = makeRecord('session-events', 'codex');

  // Non-413 error (e.g. 429) must not set context-too-large.
  appendSessionEvent(state, record, { type: 'turn.started', commandId: 'cmd-1' });
  appendSessionEvent(state, record, {
    type: 'error',
    commandId: 'cmd-1',
    text: '429 Too Many Requests',
    data: { httpStatusCode: 429 },
  });
  appendSessionEvent(state, record, {
    type: 'turn.completed',
    commandId: 'cmd-1',
    status: 'failed',
    data: { httpStatusCode: 429 },
  });
  assert.equal(record.info.errorCode, undefined);

  // Retryable 413 that later succeeds clears context-too-large on completion.
  appendSessionEvent(state, record, { type: 'turn.started', commandId: 'cmd-2' });
  appendSessionEvent(state, record, {
    type: 'error',
    commandId: 'cmd-2',
    text: '413 ContentTooLarge',
    data: { willRetry: true },
  });
  assert.equal(record.info.errorCode, undefined);
  appendSessionEvent(state, record, {
    type: 'turn.completed',
    commandId: 'cmd-2',
    status: 'completed',
  });
  assert.equal(record.info.errorCode, undefined);

  // Retryable 413 followed by failed turn.completed (even without repeating 413 text) sets context-too-large.
  appendSessionEvent(state, record, { type: 'turn.started', commandId: 'cmd-3' });
  appendSessionEvent(state, record, {
    type: 'error',
    commandId: 'cmd-3',
    text: '413 ContentTooLarge: oversized payload',
    data: { willRetry: true },
  });
  appendSessionEvent(state, record, {
    type: 'turn.completed',
    commandId: 'cmd-3',
    status: 'failed',
  });
  assert.equal(record.info.errorCode, CONTEXT_TOO_LARGE_ERROR_CODE);
  assert.match(record.info.error ?? '', /413 ContentTooLarge/);
  assert.equal(record.events.at(-1)?.errorCode, CONTEXT_TOO_LARGE_ERROR_CODE);
});
