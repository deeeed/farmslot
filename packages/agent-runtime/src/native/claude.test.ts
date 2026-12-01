import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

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
