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
