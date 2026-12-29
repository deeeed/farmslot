import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { observePiAccount, piAccountState } from './account-pi.js';
import {
  buildPiNativeArgs,
  buildPiNativeEnv,
  piNativeAdapter,
  piToolTitle,
  resolveWorkspacePiExtensionPath,
} from './pi.js';
import { PiRpc } from './pi-rpc.js';
import type { NativeEventInput } from './types.js';

const bashTimeoutExtension = fileURLToPath(
  new URL('../../scripts/pi-bash-timeout.mjs', import.meta.url),
);

// Records shaped like Pi 1.4.0's `--mode rpc` output, as observed live.
const fixture = `#!/usr/bin/env node
if(process.argv.includes('--version')) { console.log('1.4.0'); process.exit(0); }
const fs=require('node:fs');
fs.writeFileSync('argv',JSON.stringify(process.argv.slice(2)));
const arg=name=>{const i=process.argv.indexOf(name);return i<0?undefined:process.argv[i+1]};
const [provider,id]=(arg('--model')||'fixture/default').split('/');
const session=arg('--session')||'pi-session';
let waiting;
const send=r=>process.stdout.write(JSON.stringify(r)+'\\n');
const reply=(m,data)=>send({id:m.id,type:'response',command:m.type,success:true,...(data?{data}:{})});
const settle=(aborted=false)=>send({type:'agent_settled',aborted});
require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
 if(!line.trim())return;
 const m=JSON.parse(line);fs.appendFileSync('wire',line+'\\n');
 if(m.type==='get_state')return reply(m,{sessionId:session,sessionFile:process.cwd()+'/session.jsonl',model:{provider,id},isStreaming:false});
 if(m.type==='get_commands'){if(process.env.PI_FIXTURE_COMMANDS_CRASH)process.exit(1);if(process.env.PI_FIXTURE_COMMANDS_FAIL)return send({id:m.id,type:'response',command:m.type,success:false,error:'unsupported'});return reply(m,{commands:process.env.PI_FIXTURE_COMMANDS?JSON.parse(process.env.PI_FIXTURE_COMMANDS):[]})}
 if(m.type==='get_available_models'){if(process.env.PI_FIXTURE_REFUSE)return send({id:m.id,type:'response',command:m.type,success:false,error:'no registry'});return reply(m,{models:process.env.PI_FIXTURE_NO_MODELS?[]:[{provider,id}]})}
 if(m.type==='clear_queue')return reply(m,{steering:[],followUp:[]});
 if(m.type==='abort'){settle(true);return reply(m)}
 if(m.type==='steer')return reply(m,{disposition:'queued'});
 if(m.type==='extension_ui_response'){fs.writeFileSync('dialog',line);return settle()}
 if(m.type!=='prompt')return;
 const text=m.message;
 if(text==='hold')return;
 if(text==='reject'){send({type:'queue_update',steering:[],followUp:[]});return send({id:m.id,type:'response',command:'prompt',success:false,error:'busy'})}
 if(text==='handled')return reply(m,{disposition:'handled'});
 if(text==='events-first'){send({type:'agent_start'});reply(m,{disposition:'started'});return settle()}
 reply(m,{disposition:'started'});
 send({type:'agent_start'});
 if(text==='wait')return;
 if(text==='dialog')return send({type:'extension_ui_request',id:'ui1',method:'confirm',title:'Allow?'});
 if(text==='error'){send({type:'message_end',message:{role:'assistant',content:[],stopReason:'error',errorMessage:'quota exceeded'}});return settle()}
 if(text==='retry'){
  send({type:'message_end',message:{role:'assistant',content:[],stopReason:'error',errorMessage:'529 overloaded'}});
  send({type:'agent_end',messages:[],willRetry:true});
  send({type:'auto_retry_start',attempt:1,maxAttempts:3,delayMs:10,errorMessage:'529 overloaded'});
  send({type:'agent_start'});
  send({type:'message_end',message:{role:'assistant',content:[{type:'text',text:'ok'}],stopReason:'stop'}});
  send({type:'auto_retry_end',success:true,attempt:1});
  return settle();
 }
 if(text==='streaming-rich'){
  send({type:'turn_start'});
  send({type:'message_update',assistantMessageEvent:{type:'thinking_delta',contentIndex:0,delta:'Inspecting '}});
  send({type:'message_update',assistantMessageEvent:{type:'thinking_delta',contentIndex:0,delta:'codebase'}});
  send({type:'message_update',assistantMessageEvent:{type:'text_delta',contentIndex:1,delta:'Running checks'}});
  send({type:'tool_execution_start',toolCallId:'b1',toolName:'bash',args:{command:'yarn test'}});
  send({type:'tool_execution_update',toolCallId:'b1',toolName:'bash',args:{command:'yarn test'},partialResult:{content:[{type:'text',text:'line 1\\n'}]}});
  send({type:'tool_execution_update',toolCallId:'b1',toolName:'bash',args:{command:'yarn test'},partialResult:{content:[{type:'text',text:'line 1\\nline 2\\n'}]}});
  send({type:'tool_execution_end',toolCallId:'b1',toolName:'bash',result:{content:[{type:'text',text:'line 1\\nline 2\\n'}]},isError:false});
  send({type:'tool_execution_start',toolCallId:'e1',toolName:'edit',args:{path:'src/app.ts',edits:[{oldText:'const a = 1;',newText:'const a = 2;'}]}});
  send({type:'tool_execution_end',toolCallId:'e1',toolName:'edit',result:{content:[{type:'text',text:'ok'}]},isError:false});
  send({type:'tool_execution_start',toolCallId:'e2',toolName:'edit',args:{path:'src/legacy.ts',oldText:'old',newText:'new'}});
  send({type:'tool_execution_end',toolCallId:'e2',toolName:'edit',result:{content:[{type:'text',text:'ok'}]},isError:false});
  send({type:'tool_execution_start',toolCallId:'w1',toolName:'write',args:{path:'src/new.ts',content:'export const x = 1;\\n'}});
  send({type:'tool_execution_end',toolCallId:'w1',toolName:'write',result:{content:[{type:'text',text:'ok'}]},isError:false});
  send({type:'tool_execution_start',toolCallId:'w2',toolName:'write',args:{path:'existing.ts',content:'after\\n'}});
  send({type:'tool_execution_end',toolCallId:'w2',toolName:'write',result:{content:[{type:'text',text:'ok'}]},isError:false});
  send({type:'tool_execution_start',toolCallId:'e-fail',toolName:'edit',args:{path:'src/app.ts',edits:[{oldText:'missing',newText:'nope'}]}});
  send({type:'tool_execution_end',toolCallId:'e-fail',toolName:'edit',result:{content:[{type:'text',text:'match failed'}]},isError:true});
  send({type:'tool_execution_start',toolCallId:'w-fail',toolName:'write',args:{path:'src/denied.ts',content:'nope'}});
  send({type:'tool_execution_end',toolCallId:'w-fail',toolName:'write',result:{content:[{type:'text',text:'EACCES'}]},isError:true});
  return setTimeout(()=>{
   send({type:'message_end',message:{role:'assistant',content:[{type:'text',text:'Done'}],stopReason:'stop',usage:{input:1200,output:240,cacheRead:300,cost:{total:0.005}}}});
   settle();
  },25);
 }
 if(text==='ambient-local-provider'){
  send({type:'turn_start'});
  return setTimeout(()=>{
   send({type:'message_end',message:{role:'assistant',provider:'localsparks',content:[{type:'text',text:'ok'}],stopReason:'stop',usage:{input:100,output:50}}});
   settle();
  },20);
 }
 send({type:'message_update',assistantMessageEvent:{type:'text_delta',contentIndex:0,delta:'ANSWER'}});
 send({type:'tool_execution_start',toolCallId:'t1',toolName:'bash',args:{command:'npm test'}});
 send({type:'tool_execution_end',toolCallId:'t1',toolName:'bash',result:{content:[{type:'text',text:'ok'}]},isError:false});
 send({type:'tool_execution_start',toolCallId:'t2',toolName:'read',args:{path:'src/a.ts'}});
 send({type:'tool_execution_end',toolCallId:'t2',toolName:'read',result:{content:[]},isError:true});
 settle();
});`;

async function until(predicate: () => boolean) {
  const deadline = Date.now() + 8_000;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('Pi fixture condition timed out');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}
function setup() {
  const cwd = mkdtempSync(join(tmpdir(), 'farmslot-pi-'));
  const executable = join(cwd, 'pi');
  writeFileSync(executable, fixture);
  chmodSync(executable, 0o700);
  return { cwd, executable, cleanup: () => rmSync(cwd, { recursive: true, force: true }) };
}
const wire = (cwd: string) =>
  readFileSync(join(cwd, 'wire'), 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line) as Record<string, unknown>);

test('a Pi turn streams text and tools and completes when Pi settles', async () => {
  const f = setup();
  const events: NativeEventInput[] = [];
  const session = await piNativeAdapter.start(
    { ...f, model: 'litellm/flash', effort: 'high' },
    (event) => events.push(event),
  );
  try {
    assert.equal(session.nativeSessionId, 'pi-session');
    assert.equal(
      events.find((event) => event.type === 'session.started')?.data?.sessionPath,
      join(realpathSync(f.cwd), 'session.jsonl'),
    );
    assert.deepEqual(JSON.parse(readFileSync(join(f.cwd, 'argv'), 'utf8')), [
      '--extension',
      bashTimeoutExtension,
      '--mode',
      'rpc',
      '--model',
      'litellm/flash',
      '--thinking',
      'high',
    ]);
    await session.send('text', 'c1');
    await until(() => events.some((e) => e.type === 'turn.completed'));
    assert.deepEqual(
      events.filter((e) => e.commandId === 'c1').map((e) => e.type),
      [
        'command.accepted',
        'turn.started',
        'text.delta',
        'tool.started',
        'tool.completed',
        'tool.started',
        'tool.completed',
        'turn.completed',
      ],
    );
    assert.equal(events.find((e) => e.type === 'text.delta')?.text, 'ANSWER');
    const tools = events.filter((e) => e.type === 'tool.completed').map((e) => e.tool!);
    assert.deepEqual(
      tools.map(({ kind, title, command, paths, status }) => ({
        kind,
        title,
        command,
        paths,
        status,
      })),
      [
        {
          kind: 'command',
          title: '$ npm test',
          command: 'npm test',
          paths: undefined,
          status: 'completed',
        },
        {
          kind: 'file-read',
          title: 'read a.ts',
          command: undefined,
          paths: ['src/a.ts'],
          status: 'failed',
        },
      ],
    );
    const startedTitles = events.filter((e) => e.type === 'tool.started').map((e) => e.tool?.title);
    assert.deepEqual(startedTitles, ['$ npm test', 'read a.ts']);
    assert.equal(events.find((e) => e.type === 'turn.completed')?.status, 'completed');
  } finally {
    await session.close();
    f.cleanup();
  }
  assert.equal(events.at(-1)?.type, 'session.closed');
  assert.equal(events.at(-1)?.data?.processStopped, true);
});

// The fixture always reports `fixture/default`, whatever was requested.
const fixedModel = () =>
  fixture.replace("(arg('--model')||'fixture/default')", "'fixture/default'");

test('Pi refuses a model other than the one requested', async () => {
  const f = setup();
  try {
    writeFileSync(f.executable, fixedModel());
    await assert.rejects(
      piNativeAdapter.start({ ...f, model: 'litellm/flash' }, () => undefined),
      /Pi model is unavailable: litellm\/flash/,
    );
  } finally {
    f.cleanup();
  }
});

test('a bare Pi model ID matches the model Pi selected for it', async () => {
  const f = setup();
  try {
    writeFileSync(f.executable, fixedModel());
    await assert.rejects(
      piNativeAdapter.start({ ...f, model: 'flash' }, () => undefined),
      /Pi model is unavailable: flash/,
    );
    // A bare ID matches the model Pi selected for it; a `:<thinking>` suffix sets the level and
    // wins over the session's effort.
    const session = await piNativeAdapter.start(
      { ...f, model: 'default:high', effort: 'medium' },
      () => undefined,
    );
    await session.close();
    assert.deepEqual(JSON.parse(readFileSync(join(f.cwd, 'argv'), 'utf8')), [
      '--extension',
      bashTimeoutExtension,
      '--mode',
      'rpc',
      '--model',
      'default:high',
    ]);
  } finally {
    f.cleanup();
  }
});

test('Pi resumes only the exact saved session', async () => {
  const f = setup();
  const session = await piNativeAdapter.start(
    { ...f, resumeSessionId: 'saved-1' },
    () => undefined,
  );
  try {
    assert.equal(session.nativeSessionId, 'saved-1');
    assert.deepEqual(JSON.parse(readFileSync(join(f.cwd, 'argv'), 'utf8')).slice(-2), [
      '--session',
      'saved-1',
    ]);
  } finally {
    await session.close();
  }
  try {
    writeFileSync(f.executable, fixture.replace("arg('--session')||", ''));
    await assert.rejects(
      piNativeAdapter.start({ ...f, resumeSessionId: 'saved-1' }, () => undefined),
      /Pi loaded a different native session/,
    );
  } finally {
    f.cleanup();
  }
});

test('Pi interrupts, steers and fails turns from its own records', async () => {
  const f = setup();
  const events: NativeEventInput[] = [];
  const session = await piNativeAdapter.start(f, (event) => events.push(event));
  const completed = () => events.filter((e) => e.type === 'turn.completed');
  try {
    await assert.rejects(session.steer!('later', 's0'), /no running turn/);
    await session.send('wait', 'c1');
    await assert.rejects(session.send('again', 'c2'), /still active/);
    await session.steer!('look here', 's1');
    assert.equal(
      events.find((e) => e.commandId === 's1' && e.type === 'command.accepted')?.turnId,
      events.find((e) => e.commandId === 'c1' && e.type === 'command.accepted')?.turnId,
    );
    await session.interrupt();
    await until(() => completed().length === 1);
    assert.equal(completed()[0].status, 'interrupted');

    // Stop clears the steer Pi still holds, so it cannot run in a later turn.
    assert.deepEqual(
      wire(f.cwd)
        .map(({ type }) => type)
        .filter((type) => type === 'steer' || type === 'clear_queue' || type === 'abort'),
      ['steer', 'clear_queue', 'abort'],
    );

    await session.send('error', 'c3');
    await until(() => completed().length === 2);
    assert.equal(completed()[1].status, 'failed');
    assert.deepEqual(
      events.filter((e) => e.type === 'error').map((e) => e.text),
      ['quota exceeded'],
    );

    // A failed attempt that Pi retried successfully completes the turn.
    await session.send('retry', 'c3b');
    await until(() => completed().length === 3);
    assert.equal(completed()[2].status, 'completed');
    assert.equal(events.filter((e) => e.type === 'error').length, 1);

    // An event before the prompt reply still accepts the command first.
    await session.send('events-first', 'c4');
    await until(() => completed().length === 4);
    assert.deepEqual(
      events.filter((e) => e.commandId === 'c4').map((e) => e.type),
      ['command.accepted', 'turn.started', 'turn.completed'],
    );

    await session.send('handled', 'c5');
    assert.equal(completed()[4].status, 'completed');
    // A queue notice before a refused prompt does not accept it.
    await assert.rejects(session.send('reject', 'c6'), /Pi prompt failed: busy/);
    assert.equal(events.filter((e) => e.commandId === 'c6').length, 0);
    await session.send('dialog', 'c7');
    await until(() => completed().length === 6);
    assert.deepEqual(JSON.parse(readFileSync(join(f.cwd, 'dialog'), 'utf8')), {
      type: 'extension_ui_response',
      id: 'ui1',
      cancelled: true,
    });
  } finally {
    await session.close();
    f.cleanup();
  }
});

test('Pi account state reads its RPC model list', async (t) => {
  assert.equal(
    piAccountState({ models: [{ provider: 'litellm', id: 'flash' }] }).login,
    'authenticated',
  );
  assert.equal(piAccountState({ models: [] }).login, 'signed-out');
  assert.throws(() => piAccountState({}));
  const f = setup();
  t.after(f.cleanup);
  for (const [env, login, reason] of [
    [{}, 'authenticated', undefined],
    [{ PI_FIXTURE_NO_MODELS: '1' }, 'signed-out', undefined],
    // Pi refusing the model list leaves the login unknown, not signed out.
    [{ PI_FIXTURE_REFUSE: '1' }, 'unavailable', 'status-unavailable'],
  ] as const) {
    const observed = await observePiAccount({
      cwd: f.cwd,
      executable: f.executable,
      env: { ...process.env, ...env },
    });
    assert.deepEqual([observed.login, observed.reason], [login, reason]);
    assert.equal(observed.version, '1.4.0');
  }
});

test('a Pi prompt waits past 30 s for its reply while other requests stay bounded', async (t) => {
  const f = setup();
  let session: Awaited<ReturnType<typeof piNativeAdapter.start>> | undefined;
  let rpc: PiRpc | undefined;
  let rpcStopped = false;
  t.after(async () => {
    t.mock.timers.reset();
    await Promise.all([rpc?.close(), session?.close()]);
    if (rpc)
      assert.equal(
        rpcStopped,
        true,
        'the fixture writer must stop before its directory is removed',
      );
    f.cleanup();
  });
  session = await piNativeAdapter.start(f, () => undefined);
  rpc = new PiRpc(
    f,
    ['--mode', 'rpc'],
    () => undefined,
    (_error, stopped) => {
      rpcStopped = stopped;
    },
  );
  // Pi replies to a prompt only after its pre-run work, such as a compaction, which can run long.
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let settled = false;
  const sending = session.send('hold', 'c1').then(
    () => (settled = true),
    () => (settled = true),
  );
  const bounded = rpc.request({ type: 'never-answered' });
  t.mock.timers.tick(31_000);
  await assert.rejects(bounded, /never-answered timed out/);
  assert.equal(settled, false, 'the prompt is still waiting for its reply');
  t.mock.timers.reset();
  await session.close();
  await sending;
  assert.equal(rpcStopped, false, 'the separate fixture remains live until teardown closes it');
});

test('read-only Pi ignores project-local startup configuration', async () => {
  const f = setup();
  const session = await piNativeAdapter.start(
    {
      ...f,
      model: 'litellm/flash',
      filesystemPolicy: { readOnlyRoots: [f.cwd], writableRoots: [f.cwd + '-reports'] },
    },
    () => {},
  );
  try {
    assert(JSON.parse(readFileSync(join(f.cwd, 'argv'), 'utf8')).includes('--no-approve'));
  } finally {
    await session.close();
    f.cleanup();
  }
});

test('Pi streams thinking.delta, incremental tool.output.delta, applied edit/write diffs, and turn.usage telemetry', async () => {
  for (const [model, expectedLocal] of [
    ['localsparks/deepseek-v4.1-flash-s1234', true],
    ['omlx/qwen3.6-35b-a3b', true],
    ['litellm/flash', false],
  ] as const) {
    const f = setup();
    writeFileSync(join(f.cwd, 'existing.ts'), 'before\n');
    const events: NativeEventInput[] = [];
    const session = await piNativeAdapter.start({ ...f, model }, (event) => events.push(event));
    try {
      await session.send('streaming-rich', 'c-rich');
      await until(() => events.some((e) => e.type === 'turn.completed'));
      const turnEvents = events.filter((e) => e.commandId === 'c-rich');

      assert.deepEqual(
        turnEvents.filter((e) => e.type === 'thinking.delta').map((e) => e.text),
        ['Inspecting ', 'codebase'],
      );
      assert.deepEqual(
        turnEvents
          .filter((e) => e.type === 'tool.output.delta')
          .map((e) => ({ nativeId: e.nativeId, chunk: e.chunk })),
        [
          { nativeId: 'b1', chunk: 'line 1\n' },
          { nativeId: 'b1', chunk: 'line 2\n' },
        ],
      );

      // Unconfirmed tool.started events never attach applied tool.diffs.
      for (const id of ['e1', 'e2', 'w1', 'w2', 'e-fail', 'w-fail']) {
        const started = turnEvents.find((e) => e.type === 'tool.started' && e.nativeId === id);
        assert.equal(started?.tool?.diffs, undefined, `unconfirmed ${id} must not emit diffs`);
      }

      // Applied non-error edit/write completions attach accurate diffs.
      const completedEdit = turnEvents.find(
        (e) => e.type === 'tool.completed' && e.nativeId === 'e1',
      );
      assert.deepEqual(completedEdit?.tool?.diffs, [
        { path: 'src/app.ts', oldText: 'const a = 1;', newText: 'const a = 2;' },
      ]);
      const completedLegacyEdit = turnEvents.find(
        (e) => e.type === 'tool.completed' && e.nativeId === 'e2',
      );
      assert.deepEqual(completedLegacyEdit?.tool?.diffs, [
        { path: 'src/legacy.ts', oldText: 'old', newText: 'new' },
      ]);
      const completedNewWrite = turnEvents.find(
        (e) => e.type === 'tool.completed' && e.nativeId === 'w1',
      );
      assert.deepEqual(completedNewWrite?.tool?.diffs, [
        { path: 'src/new.ts', oldText: null, newText: 'export const x = 1;\n' },
      ]);
      const completedOverwrite = turnEvents.find(
        (e) => e.type === 'tool.completed' && e.nativeId === 'w2',
      );
      assert.deepEqual(completedOverwrite?.tool?.diffs, [
        { path: 'existing.ts', oldText: 'before\n', newText: 'after\n' },
      ]);

      // Failed edit and write calls emit no applied diffs.
      for (const id of ['e-fail', 'w-fail']) {
        const failed = turnEvents.find((e) => e.type === 'tool.completed' && e.nativeId === id);
        assert.equal(failed?.tool?.status, 'failed');
        assert.equal(failed?.tool?.diffs, undefined, `failed ${id} must not emit diffs`);
      }

      const usageEvent = turnEvents.find((e) => e.type === 'turn.usage');
      assert.ok(usageEvent?.usage);
      assert.equal(usageEvent.usage.inputTokens, 1200);
      assert.equal(usageEvent.usage.outputTokens, 240);
      assert.equal(usageEvent.usage.cacheReadTokens, 300);
      assert.equal(usageEvent.usage.costUsd, 0.005);
      assert.equal(usageEvent.usage.local, expectedLocal);
      assert.ok(typeof usageEvent.usage.elapsedMs === 'number' && usageEvent.usage.elapsedMs > 0);
      assert.ok(
        typeof usageEvent.usage.tokensPerSecond === 'number' &&
          usageEvent.usage.tokensPerSecond > 0,
      );
    } finally {
      await session.close();
      f.cleanup();
    }
  }
});

test('Pi identifies local usage from assistant message provider even when options.model is unset', async () => {
  const f = setup();
  const events: NativeEventInput[] = [];
  const session = await piNativeAdapter.start(f, (event) => events.push(event));
  try {
    await session.send('ambient-local-provider', 'c-ambient');
    await until(() => events.some((e) => e.type === 'turn.completed'));
    const usageEvent = events.find((e) => e.commandId === 'c-ambient' && e.type === 'turn.usage');
    assert.ok(usageEvent?.usage);
    assert.equal(usageEvent.usage.local, true);
    assert.equal(usageEvent.usage.inputTokens, 100);
    assert.equal(usageEvent.usage.outputTokens, 50);
  } finally {
    await session.close();
    f.cleanup();
  }
});

test('piToolTitle formats concise titles for file, command, and search tools', () => {
  assert.equal(
    piToolTitle('read', { path: '/Users/dev/.farmslot/state/copilot-runtime/bootstrap.md' }),
    'read bootstrap.md',
  );
  assert.equal(
    piToolTitle('edit', { path: 'services/gateway/src/copilot-runtime/controller.ts' }),
    'edit controller.ts',
  );
  assert.equal(piToolTitle('write', { file_path: 'src/new.ts' }), 'write new.ts');
  assert.equal(piToolTitle('bash', { command: '  yarn test\necho done' }), '$ yarn test');
  const longCmd = `echo ${'x'.repeat(100)}`;
  const cmdTitle = piToolTitle('shell', { command: longCmd });
  assert.ok(cmdTitle?.startsWith('$ echo '));
  assert.equal(cmdTitle?.length, 2 + 72);
  assert.ok(cmdTitle?.endsWith('…'));
  assert.equal(piToolTitle('grep', { pattern: 'copilotStatus' }), 'grep copilotStatus');
  assert.equal(piToolTitle('find', { query: '*.test.ts' }), 'find *.test.ts');
  const longPattern = 'a'.repeat(80);
  const grepTitle = piToolTitle('search', { pattern: longPattern });
  assert.equal(grepTitle?.length, 'search '.length + 60);
  assert.ok(grepTitle?.endsWith('…'));
  assert.equal(piToolTitle('custom_tool', { foo: 'bar' }), undefined);
  assert.equal(piToolTitle('read', {}), undefined);
});

test('buildPiNativeArgs and buildPiNativeEnv load @farmslot/pi-extension only for pi-farmslot-v1 and fail closed on missing paths', () => {
  const resolvedExt = resolveWorkspacePiExtensionPath();
  assert.match(resolvedExt, /pi-extension\/(?:dist\/extension\.js|src\/extension\.ts)$/);
  assert.throws(
    () => resolveWorkspacePiExtensionPath('/nonexistent/path/to/pi-extension.js'),
    /pi-farmslot-v1 extension entry not found/,
  );

  const defaultArgs = buildPiNativeArgs({
    model: 'localsparks/DeepSeek-V4.1-Flash',
  });
  assert.deepEqual(defaultArgs, [
    '--extension',
    bashTimeoutExtension,
    '--mode',
    'rpc',
    '--model',
    'localsparks/DeepSeek-V4.1-Flash',
  ]);

  const stockArgs = buildPiNativeArgs({
    model: 'localsparks/DeepSeek-V4.1-Flash',
    harnessProfileId: 'pi-stock',
  });
  assert.deepEqual(stockArgs, [
    '--no-extensions',
    '--extension',
    bashTimeoutExtension,
    '--mode',
    'rpc',
    '--model',
    'localsparks/DeepSeek-V4.1-Flash',
  ]);
  const stockEnv = buildPiNativeEnv({
    env: { FOO: 'bar', FARMSLOT_PI_SUBAGENT: '1' },
    harnessProfileId: 'pi-stock',
  });
  assert.equal(stockEnv?.FARMSLOT_HARNESS_PROFILE, 'pi-stock');
  assert.equal(stockEnv?.FARMSLOT_PI_SUBAGENT, '0');

  // A blind trial's guard loads by path, since a profile turns discovery off.
  const guardedArgs = buildPiNativeArgs({
    harnessProfileId: 'pi-stock',
    env: { FARMSLOT_BLIND_PI_GUARD: resolvedExt },
  });
  assert.deepEqual(guardedArgs, [
    '--no-extensions',
    '--extension',
    bashTimeoutExtension,
    '--extension',
    resolvedExt,
    '--mode',
    'rpc',
  ]);

  for (const [value, skipped] of [
    ['1', true],
    ['0', false],
    [undefined, false],
  ] as const)
    assert.equal(
      buildPiNativeArgs({ env: { FARMSLOT_BLIND_NO_SKILLS: value } }).includes('--no-skills'),
      skipped,
    );

  const v1Args = buildPiNativeArgs({
    model: 'localsparks/DeepSeek-V4.1-Flash',
    harnessProfileId: 'pi-farmslot-v1',
  });
  assert.deepEqual(v1Args, [
    '--no-extensions',
    '--extension',
    bashTimeoutExtension,
    '--extension',
    resolvedExt,
    '--mode',
    'rpc',
    '--model',
    'localsparks/DeepSeek-V4.1-Flash',
  ]);
  const v1Env = buildPiNativeEnv({
    env: { FOO: 'bar', FARMSLOT_PI_SUBAGENT: '1' },
    harnessProfileId: 'pi-farmslot-v1',
  });
  assert.equal(v1Env?.FARMSLOT_HARNESS_PROFILE, 'pi-farmslot-v1');
  assert.equal(v1Env?.FARMSLOT_PI_SUBAGENT, '0');
});

test('Pi queries get_commands on startup and fails open when unsupported', async () => {
  const f = setup();
  const observed: Array<Array<{ name: string; source: string; description?: string }>> = [];
  const session = await piNativeAdapter.start(
    {
      ...f,
      env: {
        ...process.env,
        PI_FIXTURE_COMMANDS: JSON.stringify([
          { name: 'farmslot-status', description: 'Show status', source: 'extension' },
          { name: 'skill:brainstorm', description: 'Refine idea', source: 'skill' },
        ]),
      },
      onCommands: (commands) => observed.push(commands),
    },
    () => {},
  );
  try {
    await until(() => observed.length > 0);
    assert.deepEqual(session.availableCommands, [
      { name: 'farmslot-status', source: 'runner', description: 'Show status' },
      { name: 'skill:brainstorm', source: 'skill', description: 'Refine idea' },
    ]);
  } finally {
    await session.close();
  }

  // Older Pi versions that reject get_commands still start cleanly with no error.
  const fallback = await piNativeAdapter.start(
    {
      ...f,
      env: { ...process.env, PI_FIXTURE_COMMANDS_FAIL: '1' },
    },
    () => {},
  );
  try {
    assert.deepEqual(fallback.availableCommands, []);
  } finally {
    await fallback.close();
  }

  // A Pi crash while get_commands is in flight must close cleanly without an unhandled rejection.
  const crashEvents: NativeEventInput[] = [];
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => unhandled.push(reason);
  process.on('unhandledRejection', onUnhandled);
  const crashing = await piNativeAdapter.start(
    {
      ...f,
      env: { ...process.env, PI_FIXTURE_COMMANDS_CRASH: '1' },
    },
    (event) => crashEvents.push(event),
  );
  try {
    await until(() => crashEvents.some((event) => event.type === 'session.closed'));
    await new Promise((resolve) => setTimeout(resolve, 25));
    assert.deepEqual(unhandled, []);
    assert.equal(crashEvents.find((event) => event.type === 'session.closed')?.status, 'failed');
  } finally {
    process.off('unhandledRejection', onUnhandled);
    await crashing.close();
    f.cleanup();
  }
});
