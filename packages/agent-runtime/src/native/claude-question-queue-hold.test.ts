import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setImmediate as yieldIO } from 'node:timers/promises';

import { NativeSessionManager } from './manager.js';

// Claude stream-json fixture: `ask` ends its turn while a question it raised (as an async
// subagent does) still waits for an answer. Every prompt and answer it receives is logged.
const fixture = `#!${process.execPath}
if (process.argv.includes('--version')) { console.log('2.1.341'); process.exit(0); }
const fs = require('node:fs');
const flag = process.argv.includes('--resume') ? '--resume' : '--session-id';
const session_id = process.argv[process.argv.indexOf(flag) + 1];
const send = (m) => process.stdout.write(JSON.stringify({ ...m, session_id }) + '\\n');
const log = (line) => fs.appendFileSync('fixture.log', line + '\\n');
const question = { question: 'Ship it?', options: [{ label: 'Yes' }, { label: 'No' }] };
require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line);
  if (m.type === 'control_request') {
    send({ type: 'control_response', response: { request_id: m.request_id, subtype: 'success', response: {} } });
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
  if (text === 'ask')
    send({ type: 'control_request', request_id: 'ask-1', request: { subtype: 'can_use_tool', tool_name: 'AskUserQuestion', tool_use_id: 'tool-ask', input: { questions: [question] } } });
  send({ type: 'result', subtype: 'success', is_error: false, result: 'done' });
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

test('queued input waits while a question outlives its turn and drains once it is answered', async (t) => {
  const cwd = mkdtempSync(join(tmpdir(), 'native-claude-question-hold-'));
  const executable = join(cwd, 'claude');
  writeFileSync(executable, fixture, { mode: 0o700 });
  const manager = new NativeSessionManager(join(cwd, 'state'));
  const { id } = await manager.create(
    'owner',
    { runner: 'claude', cwd },
    undefined,
    undefined,
    executable,
  );
  t.after(async () => {
    await manager.close('owner', id);
    rmSync(cwd, { recursive: true, force: true });
  });
  const log = () => {
    const file = join(cwd, 'fixture.log');
    return existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n') : [];
  };
  const events = () => manager.read('owner', id, 0, 500).events;
  const receipt = (commandId: string) =>
    manager.read('owner', id).commands.find((command) => command.commandId === commandId);

  await manager.send('owner', id, 'c-ask', 'ask');
  await until(() => events().some((event) => event.type === 'turn.completed'));
  const view = manager.read('owner', id);
  assert.equal(view.pendingRequests.length, 1, 'the open question survives turn.completed');
  assert.equal(manager.inspect('owner', id).state, 'waiting');

  const queued = await manager.send('owner', id, 'c-callback', '[worker] review finished');
  assert.equal(queued.queued, true);
  // Let every scheduled drain run: the callback must stay queued behind the question.
  for (let i = 0; i < 50; i += 1) await yieldIO();
  assert.deepEqual(log(), ['prompt: ask']);
  assert.equal(receipt('c-callback')?.submitted, false);

  await manager.respond('owner', id, view.pendingRequests[0]!.request!.id, {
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
