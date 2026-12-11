import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import type { NativeApprovalMode } from '@farmslot/protocol';

import { claudeNativeAdapter } from './claude.js';
import { codexNativeAdapter } from './codex.js';
import type { NativeAdapter, NativeEventInput } from './types.js';

// Each fixture asks for one tool approval and one question, and logs every reply it receives.
const claudeFixture = (log: string) => `#!${process.execPath}
const fs = require('node:fs');
const flag = process.argv.includes('--resume') ? '--resume' : '--session-id';
const session_id = process.argv[process.argv.indexOf(flag) + 1];
const send = m => process.stdout.write(JSON.stringify(m) + '\\n');
require('node:readline').createInterface({input:process.stdin}).on('line', line => {
 const m = JSON.parse(line);
 if (m.type === 'control_response') return fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(m.response) + '\\n');
 if (m.type === 'control_request') return send({type:'control_response',response:{request_id:m.request_id,subtype:'success',response:{}}});
 if (m.type === 'user') {
  send({...m,session_id});
  send({type:'control_request',request_id:'tool-1',request:{subtype:'can_use_tool',tool_name:'Bash',tool_use_id:'tu-1',input:{command:'cd /tmp && ls'}}});
  send({type:'control_request',request_id:'q-1',request:{subtype:'can_use_tool',tool_name:'AskUserQuestion',tool_use_id:'tu-2',input:{questions:[{question:'Which?',options:[{label:'A'}]}]}}});
 }
});
`;

const codexFixture = (log: string) => `#!${process.execPath}
const fs = require('node:fs');
const send = m => process.stdout.write(JSON.stringify(m) + '\\n');
require('node:readline').createInterface({input:process.stdin}).on('line', line => {
 const m = JSON.parse(line);
 if (m.method === undefined && m.id !== undefined) return fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(m) + '\\n');
 if (m.method === 'initialize') return send({id:m.id,result:{serverInfo:{name:'codex',version:'0.166.0'}}});
 if (m.method === 'thread/start') return send({id:m.id,result:{thread:{id:'thread-1'},model:'gpt-5.4'}});
 if (m.method === 'turn/start') {
  send({id:m.id,result:{turn:{id:'turn-1'}}});
  send({method:'turn/started',params:{threadId:'thread-1',turn:{id:'turn-1'}}});
  send({id:'tool-1',method:'item/commandExecution/requestApproval',params:{threadId:'thread-1',command:'cd /tmp && ls'}});
  send({id:'q-1',method:'item/tool/requestUserInput',params:{threadId:'thread-1',questions:[{id:'q',question:'Which?'}]}});
 }
});
`;

const runners: Array<{
  name: string;
  adapter: NativeAdapter;
  fixture: (log: string) => string;
  // Reply the runner receives when its tool request is granted.
  granted: Record<string, unknown>;
}> = [
  {
    name: 'Claude',
    adapter: claudeNativeAdapter,
    fixture: claudeFixture,
    granted: {
      subtype: 'success',
      request_id: 'tool-1',
      response: { behavior: 'allow', updatedInput: { command: 'cd /tmp && ls' } },
    },
  },
  {
    name: 'Codex',
    adapter: codexNativeAdapter,
    fixture: codexFixture,
    granted: { id: 'tool-1', result: { decision: 'accept' } },
  },
];

async function run(
  runner: (typeof runners)[number],
  approvalMode: NativeApprovalMode,
  t: test.TestContext,
) {
  const cwd = await mkdtemp(join(tmpdir(), 'farmslot-bypass-approve-'));
  const executable = join(cwd, 'runner');
  const log = join(cwd, 'replies.jsonl');
  await writeFile(log, '');
  await writeFile(executable, runner.fixture(log), { mode: 0o700 });
  const events: NativeEventInput[] = [];
  const session = await runner.adapter.start({ cwd, executable, approvalMode }, (event) =>
    events.push(event),
  );
  t.after(async () => {
    await session.close();
    await rm(cwd, { recursive: true, force: true });
  });
  await session.send('Do the work', 'cmd-1');
  const deadline = Date.now() + 5_000;
  while (!events.some((event) => event.type === 'question.requested')) {
    assert(Date.now() < deadline, `${runner.name} question request timed out`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  const replies = async () =>
    (await readFile(log, 'utf8'))
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Record<string, unknown>);
  return { events, replies };
}

for (const runner of runners) {
  test(`${runner.name} bypass auto-approves runner tool requests and journals the grant`, async (t) => {
    const { events, replies } = await run(runner, 'bypass', t);
    const deadline = Date.now() + 5_000;
    while ((await replies()).length === 0) {
      assert(Date.now() < deadline, `${runner.name} grant was never written`);
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.deepEqual(await replies(), [runner.granted]);
    assert.equal(events.filter((event) => event.type === 'approval.requested').length, 0);
    const resolved = events.find((event) => event.type === 'approval.resolved');
    assert.equal(resolved?.nativeId, 'tool-1');
    assert.equal(resolved?.request?.detail, 'cd /tmp && ls');
    assert.equal(resolved?.data?.decision, 'approve');
    assert.equal(resolved?.data?.automatic, true);
    assert.equal(resolved?.data?.approvalMode, 'bypass');
    // Questions still wait for a human in bypass.
    assert.equal(events.find((event) => event.type === 'question.requested')?.nativeId, 'q-1');
  });

  test(`${runner.name} ask mode still publishes approval requests`, async (t) => {
    const { events, replies } = await run(runner, 'ask', t);
    const requested = events.find((event) => event.type === 'approval.requested');
    assert.equal(requested?.nativeId, 'tool-1');
    assert.equal(requested?.request?.detail, 'cd /tmp && ls');
    assert.equal(events.filter((event) => event.type === 'approval.resolved').length, 0);
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.deepEqual(
      (await replies()).filter((reply) => reply.request_id === 'tool-1' || reply.id === 'tool-1'),
      [],
    );
  });
}
