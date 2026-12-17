import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { setImmediate as yieldIO } from 'node:timers/promises';

import { NativeSessionManager } from './manager.js';

// Claude stream-json fixture. `ask` ends its turn while a question it raised (as an async
// subagent does) still waits for an answer. `ask-stop` and `ask-cancel` block on a question
// the way the main agent does until Stop; `ask-cancel` also withdraws the question first, as
// the runner may. Every prompt and answer it receives is logged.
const fixture = `#!${process.execPath}
if (process.argv.includes('--version')) { console.log('2.1.341'); process.exit(0); }
const fs = require('node:fs');
const flag = process.argv.includes('--resume') ? '--resume' : '--session-id';
const session_id = process.argv[process.argv.indexOf(flag) + 1];
const send = (m) => process.stdout.write(JSON.stringify({ ...m, session_id }) + '\\n');
const log = (line) => fs.appendFileSync('fixture.log', line + '\\n');
const question = { question: 'Ship it?', options: [{ label: 'Yes' }, { label: 'No' }] };
const ask = () => send({ type: 'control_request', request_id: 'ask-1', request: { subtype: 'can_use_tool', tool_name: 'AskUserQuestion', tool_use_id: 'tool-ask', input: { questions: [question] } } });
const result = () => send({ type: 'result', subtype: 'success', is_error: false, result: 'done' });
let blocking;
require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line);
  if (m.type === 'control_request') {
    send({ type: 'control_response', response: { request_id: m.request_id, subtype: 'success', response: {} } });
    if (m.request.subtype === 'interrupt' && blocking) {
      if (blocking === 'ask-cancel') send({ type: 'control_cancel_request', request_id: 'ask-1' });
      blocking = undefined;
      result();
    }
    return;
  }
  if (m.type === 'control_response') {
    log('answered: ' + JSON.stringify(m.response.response.updatedInput.answers));
    return;
  }
  if (m.type !== 'user') return;
  const text = m.message.content;
  log('prompt: ' + text);
  send({ ...m, isReplay: true });
  if (text === 'ask-stop' || text === 'ask-cancel') {
    blocking = text;
    return ask();
  }
  if (text === 'ask') ask();
  result();
});
`;

async function until(predicate: () => boolean) {
  // A hang guard, not a timing assertion: a loaded host only makes the wait longer.
  const deadline = performance.now() + 30_000;
  while (!predicate()) {
    assert.ok(performance.now() < deadline, 'Fixture did not reach the expected state');
    await yieldIO();
  }
}

async function claudeSession(t: TestContext) {
  const cwd = mkdtempSync(join(tmpdir(), 'native-claude-question-hold-'));
  const executable = join(cwd, 'claude');
  writeFileSync(executable, fixture, { mode: 0o700 });
  const managers: NativeSessionManager[] = [];
  const open = (state: string) => {
    const manager = new NativeSessionManager(join(cwd, state));
    managers.push(manager);
    return manager;
  };
  const manager = open('state');
  const { id } = await manager.create(
    'owner',
    { runner: 'claude', cwd },
    undefined,
    undefined,
    executable,
  );
  t.after(async () => {
    for (const each of managers)
      if (!['closed', 'failed'].includes(each.inspect('owner', id).state))
        await each.close('owner', id);
    rmSync(cwd, { recursive: true, force: true });
  });
  const log = () => {
    const file = join(cwd, 'fixture.log');
    return existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n') : [];
  };
  const view = (each = manager) => ({
    events: () => each.read('owner', id, 0, 500).events,
    receipt: (commandId: string) =>
      each.read('owner', id).commands.find((command) => command.commandId === commandId),
  });
  return { cwd, id, manager, open, log, view };
}

test('queued input waits while a question outlives its turn and drains once it is answered', async (t) => {
  const { id, manager, log, view } = await claudeSession(t);
  const { events, receipt } = view();

  await manager.send('owner', id, 'c-ask', 'ask');
  await until(() => events().some((event) => event.type === 'turn.completed'));
  const read = manager.read('owner', id);
  assert.equal(read.pendingRequests.length, 1, 'the open question survives turn.completed');
  assert.equal(manager.inspect('owner', id).state, 'waiting');

  const queued = await manager.send('owner', id, 'c-callback', '[worker] review finished');
  assert.equal(queued.queued, true);
  // Let every scheduled drain run: the callback must stay queued behind the question.
  for (let i = 0; i < 50; i += 1) await yieldIO();
  assert.deepEqual(log(), ['prompt: ask']);
  assert.equal(receipt('c-callback')?.submitted, false);

  await manager.respond('owner', id, read.pendingRequests[0]!.request!.id, {
    answers: { 'Ship it?': ['Yes'] },
  });
  await until(() => receipt('c-callback')?.state === 'completed');
  assert.deepEqual(log(), [
    'prompt: ask',
    'answered: {"Ship it?":"Yes"}',
    'prompt: [worker] review finished',
  ]);
  assert.equal(manager.inspect('owner', id).state, 'idle');
});

for (const prompt of ['ask-stop', 'ask-cancel'])
  test(`Stop during an open question settles idle and drains queued input (${prompt})`, async (t) => {
    const { id, manager, log, view } = await claudeSession(t);
    const { events, receipt } = view();

    await manager.send('owner', id, 'c-ask', prompt);
    await until(() => manager.read('owner', id).pendingRequests.length === 1);
    const queued = await manager.send('owner', id, 'c-callback', '[worker] review finished');
    assert.equal(queued.queued, true);

    await manager.interrupt('owner', id);
    await until(() => events().some((event) => event.type === 'turn.completed'));
    assert.equal(manager.read('owner', id).pendingRequests.length, 0, 'Stop ends the question');
    // A question the runner withdraws resolves at once, before its turn ends.
    const cancelled = events().filter((event) => event.type === 'approval.resolved');
    assert.deepEqual(
      cancelled.map((event) => event.data?.cancelled),
      prompt === 'ask-cancel' ? [true] : [],
    );
    await until(() => receipt('c-callback')?.state === 'completed');
    assert.deepEqual(log(), [`prompt: ${prompt}`, 'prompt: [worker] review finished']);
    assert.equal(manager.inspect('owner', id).state, 'idle');
  });

test('a question held across a host restart does not keep the resumed session waiting', async (t) => {
  const { cwd, id, manager, open, log, view } = await claudeSession(t);

  await manager.send('owner', id, 'c-ask', 'ask');
  await until(() =>
    view()
      .events()
      .some((event) => event.type === 'turn.completed'),
  );
  await manager.send('owner', id, 'c-callback', '[worker] review finished');
  assert.equal(manager.inspect('owner', id).state, 'waiting');
  // The host stops with the question open; its runner ends with it.
  // `-p` keeps the 0700 modes the manager requires; cpSync would apply the umask.
  execFileSync('cp', ['-Rp', join(cwd, 'state'), join(cwd, 'restarted')]);
  await manager.close('owner', id);

  const restarted = open('restarted');
  assert.equal(restarted.read('owner', id).pendingRequests.length, 0);
  const { receipt } = view(restarted);
  await restarted.send('owner', id, 'c-next', 'hello');
  await until(() => receipt('c-next')?.state === 'completed');
  assert.deepEqual(log(), ['prompt: ask', 'prompt: [worker] review finished', 'prompt: hello']);
  assert.equal(restarted.inspect('owner', id).state, 'idle');
});
