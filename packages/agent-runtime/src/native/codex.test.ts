import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { codexNativeAdapter } from './codex.js';
import type { NativeAdapterSession, NativeEventInput } from './types.js';

const fixture = `#!${process.execPath}
const send = m => process.stdout.write(JSON.stringify(m) + '\\n');
require('node:readline').createInterface({input:process.stdin}).on('line', line => {
 const m = JSON.parse(line);
 if (m.method === 'initialize') return send({id:m.id,result:{serverInfo:{name:'codex',version:'0.166.0'}}});
 if (m.method === 'thread/start') return send({id:m.id,result:{thread:{id:'thread-1'},model:'gpt-5.4'}});
 if (m.method === 'turn/start') {
  send({id:m.id,result:{turn:{id:'turn-1'}}});
  send({method:'turn/started',params:{threadId:'thread-1',turn:{id:'turn-1'}}});
  send({method:'item/reasoning/summaryTextDelta',params:{threadId:'thread-1',turnId:'turn-1',itemId:'r1',delta:'Planning ',summaryIndex:0}});
  send({method:'item/reasoning/textDelta',params:{threadId:'thread-1',turnId:'turn-1',itemId:'r1',delta:'the patch',contentIndex:0}});
  send({method:'item/started',params:{threadId:'thread-1',turnId:'turn-1',item:{type:'commandExecution',id:'cmd-item-1',command:"/bin/zsh -lc 'yarn test'",status:'in_progress'}}});
  send({method:'item/commandExecution/outputDelta',params:{threadId:'thread-1',turnId:'turn-1',itemId:'cmd-item-1',delta:'PASS a.test.ts\\n'}});
  send({method:'item/commandExecution/outputDelta',params:{threadId:'thread-1',turnId:'turn-1',itemId:'cmd-item-1',delta:'PASS b.test.ts\\n'}});
  send({method:'item/completed',params:{threadId:'thread-1',turnId:'turn-1',item:{type:'commandExecution',id:'cmd-item-1',command:"/bin/zsh -lc 'yarn test'",aggregatedOutput:'PASS a.test.ts\\nPASS b.test.ts\\n',status:'completed'}}});
  send({method:'item/agentMessage/delta',params:{threadId:'thread-1',turnId:'turn-1',itemId:'m1',delta:'All tests pass.'}});
  send({method:'turn/completed',params:{threadId:'thread-1',turn:{id:'turn-1',status:'completed'}}});
 }
});
`;

test('Codex app-server maps reasoning deltas to thinking.delta and command outputDelta to tool.output.delta', async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), 'farmslot-codex-streaming-'));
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
  await session.send('Run the test suite', 'c1');
  const deadline = Date.now() + 5_000;
  while (!events.some((event) => event.type === 'turn.completed')) {
    assert(Date.now() < deadline, 'Codex turn timed out');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.deepEqual(
    events
      .filter((event) => event.commandId === 'c1' && event.type === 'thinking.delta')
      .map((event) => ({ nativeId: event.nativeId, text: event.text })),
    [
      { nativeId: 'r1', text: 'Planning ' },
      { nativeId: 'r1', text: 'the patch' },
    ],
  );
  assert.deepEqual(
    events
      .filter((event) => event.commandId === 'c1' && event.type === 'tool.output.delta')
      .map((event) => ({ nativeId: event.nativeId, chunk: event.chunk })),
    [
      { nativeId: 'cmd-item-1', chunk: 'PASS a.test.ts\n' },
      { nativeId: 'cmd-item-1', chunk: 'PASS b.test.ts\n' },
    ],
  );
  assert.deepEqual(
    events
      .filter((event) => event.commandId === 'c1' && event.type === 'text.delta')
      .map((event) => event.text),
    ['All tests pass.'],
  );
});
