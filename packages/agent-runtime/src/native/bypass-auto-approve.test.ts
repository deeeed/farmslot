import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import type { NativeApprovalMode } from '@farmslot/protocol';

import { claudeNativeAdapter } from './claude.js';
import { codexNativeAdapter } from './codex.js';
import type { NativeAdapter, NativeEventInput } from './types.js';

// Each fixture asks for tool approvals and then one question, and logs every reply it receives.
// The question's answer is written last, so once it is logged every earlier reply is logged too.
const claudeFixture = (log: string) => `#!/usr/bin/env node
const fs = require('node:fs');
fs.writeFileSync(${JSON.stringify(`${log}.pid`)}, String(process.pid));
const flag = process.argv.includes('--resume') ? '--resume' : '--session-id';
const session_id = process.argv[process.argv.indexOf(flag) + 1];
const send = m => process.stdout.write(JSON.stringify(m) + '\\n');
require('node:readline').createInterface({input:process.stdin}).on('line', line => {
 const m = JSON.parse(line);
 if (m.type === 'control_response') return fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(m.response) + '\\n');
 if (m.type === 'control_request') return send({type:'control_response',response:{request_id:m.request_id,subtype:'success',response:{}}});
 if (m.type === 'user') {
  send({...m,session_id});
  send({type:'control_request',request_id:'tool-1',request:{subtype:'can_use_tool',tool_name:'Bash',tool_use_id:'tu-1',input:{command:'cd /tmp && ls'},decision_reason:'This shell -c script runs rm and could not be checked',decision_reason_type:'safetyCheck'}});
  send({type:'control_request',request_id:'q-1',request:{subtype:'can_use_tool',tool_name:'AskUserQuestion',tool_use_id:'tu-2',input:{questions:[{question:'Which?',options:[{label:'A'}]}]}}});
 }
});
`;

const codexFixture = (log: string) => `#!/usr/bin/env node
const fs = require('node:fs');
fs.writeFileSync(${JSON.stringify(`${log}.pid`)}, String(process.pid));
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
  send({id:'tool-2',method:'item/fileChange/requestApproval',params:{threadId:'thread-1',reason:'edit outside cwd'}});
  send({id:'tool-3',method:'item/permissions/requestApproval',params:{threadId:'thread-1',permissions:{network:true}}});
  send({id:'q-1',method:'item/tool/requestUserInput',params:{threadId:'thread-1',questions:[{id:'q',question:'Which?'}]}});
 }
});
`;

const runners: Array<{
  name: string;
  adapter: NativeAdapter;
  fixture: (log: string) => string;
  answers: Record<string, string[]>;
  // Replies the runner receives when its tool requests are granted, in request order.
  granted: Array<Record<string, unknown>>;
  // Why the runner asked, journaled on the first tool request's events.
  reason?: Record<string, string>;
}> = [
  {
    name: 'Claude',
    adapter: claudeNativeAdapter,
    fixture: claudeFixture,
    answers: { 'Which?': ['A'] },
    granted: [
      {
        subtype: 'success',
        request_id: 'tool-1',
        response: { behavior: 'allow', updatedInput: { command: 'cd /tmp && ls' } },
      },
    ],
    reason: {
      decisionReason: 'This shell -c script runs rm and could not be checked',
      decisionReasonType: 'safetyCheck',
    },
  },
  {
    name: 'Codex',
    adapter: codexNativeAdapter,
    fixture: codexFixture,
    answers: { q: ['A'] },
    granted: [
      { id: 'tool-1', result: { decision: 'accept' } },
      { id: 'tool-2', result: { decision: 'accept' } },
      { id: 'tool-3', result: { permissions: { network: true }, scope: 'turn' } },
    ],
  },
];

const replyId = (reply: Record<string, unknown>) => reply.request_id ?? reply.id;

/** Adapters wait 30 s for a mode-change acknowledgement; fail well before that. */
async function within<T>(promise: Promise<T>, what: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`${what} was not acknowledged within 3 s`)),
          3_000,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** Runs one turn, answers the question, and returns every event and the tool replies received. */
async function run(
  runner: (typeof runners)[number],
  approvalMode: NativeApprovalMode,
  t: test.TestContext,
  liveMode?: NativeApprovalMode,
) {
  const deadline = Date.now() + 5_000;
  const waitFor = async (ready: () => boolean | Promise<boolean>, what: string) => {
    while (!(await ready())) {
      assert(Date.now() < deadline, `${runner.name} ${what} timed out`);
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  };
  const cwd = await mkdtemp(join(tmpdir(), 'farmslot-bypass-approve-'));
  const executable = join(cwd, 'runner');
  const log = join(cwd, 'replies.jsonl');
  await writeFile(log, '');
  await writeFile(executable, runner.fixture(log), { mode: 0o700 });
  const events: NativeEventInput[] = [];
  // Starting in ask also waits for the runner to acknowledge the mode change.
  const starting = runner.adapter.start({ cwd, executable, approvalMode }, (event) =>
    events.push(event),
  );
  const session = await within(starting, 'start').catch(async (error: unknown) => {
    // Stop the runner so the pending start settles now instead of outliving the test.
    const pid = Number(await readFile(`${log}.pid`, 'utf8').catch(() => ''));
    if (pid) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // Already exited.
      }
    }
    await within(starting, 'stopped start').then(
      (late) => late.close(),
      () => {},
    );
    await rm(cwd, { recursive: true, force: true });
    throw error;
  });
  t.after(async () => {
    await session.close();
    await rm(cwd, { recursive: true, force: true });
  });
  if (liveMode) await within(session.setApprovalMode!(liveMode), `live switch to ${liveMode}`);
  await session.send('Do the work', 'cmd-1');
  await waitFor(() => events.some((event) => event.type === 'question.requested'), 'question');
  await session.respond('q-1', { answers: runner.answers });
  const replies = async () =>
    (await readFile(log, 'utf8'))
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Record<string, unknown>);
  await waitFor(async () => (await replies()).some((reply) => replyId(reply) === 'q-1'), 'answer');
  const toolReplies = (await replies()).filter((reply) => replyId(reply) !== 'q-1');
  const toolEvents = (type: NativeEventInput['type']) =>
    events.filter((event) => event.type === type && event.nativeId !== 'q-1');
  return { events, toolReplies, toolEvents };
}

const grantCases: Array<[string, NativeApprovalMode, NativeApprovalMode?]> = [
  ['bypass', 'bypass'],
  ['a live switch to bypass', 'ask', 'bypass'],
];
const askCases: Array<[string, NativeApprovalMode, NativeApprovalMode?]> = [
  ['ask mode', 'ask'],
  ['a live switch to ask', 'bypass', 'ask'],
];

for (const runner of runners) {
  for (const [label, startMode, liveMode] of grantCases) {
    test(`${runner.name} ${label} auto-approves runner tool requests and emits an approval.resolved event per grant`, async (t) => {
      const { events, toolReplies, toolEvents } = await run(runner, startMode, t, liveMode);
      assert.deepEqual(toolReplies, runner.granted);
      assert.deepEqual(toolEvents('approval.requested'), []);
      const resolved = toolEvents('approval.resolved');
      assert.deepEqual(
        resolved.map((event) => event.nativeId),
        runner.granted.map(replyId),
      );
      assert.equal(resolved[0]?.request?.detail, 'cd /tmp && ls');
      for (const [key, value] of Object.entries(runner.reason ?? {}))
        assert.equal(resolved[0]?.data?.[key], value);
      for (const event of resolved) {
        assert.equal(event.data?.decision, 'approve');
        assert.equal(event.data?.automatic, true);
        assert.equal(event.data?.approvalMode, 'bypass');
      }
      // Questions still wait for a human in bypass.
      assert.equal(events.find((event) => event.type === 'question.requested')?.nativeId, 'q-1');
    });
  }

  for (const [label, startMode, liveMode] of askCases) {
    test(`${runner.name} ${label} still publishes approval requests`, async (t) => {
      const { toolReplies, toolEvents } = await run(runner, startMode, t, liveMode);
      assert.deepEqual(toolReplies, []);
      assert.deepEqual(toolEvents('approval.resolved'), []);
      const requested = toolEvents('approval.requested');
      assert.deepEqual(
        requested.map((event) => event.nativeId),
        runner.granted.map(replyId),
      );
      assert.equal(requested[0]?.request?.detail, 'cd /tmp && ls');
      for (const [key, value] of Object.entries(runner.reason ?? {}))
        assert.equal(requested[0]?.data?.[key], value);
    });
  }
}
