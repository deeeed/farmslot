import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';

import { until } from './durability.test-support.js';
import { NativeSessionManager } from './manager.js';

// Claude stream-json fixture that queues input the way Claude Code 2.1.341 does (probed live on
// 12 Dec 2026): a user message written during a turn is replayed and taken in at the next tool
// boundary; one written when no boundary is left runs as the next turn, shortly after the
// result. `start-background` ends its turn, then wakes itself as a background task does.
const claudeQueueFixture = `#!${process.execPath}
if (process.argv.includes('--version')) { console.log('2.1.341'); process.exit(0); }
const fs = require('node:fs');
const flag = process.argv.includes('--resume') ? '--resume' : '--session-id';
const session_id = process.argv[process.argv.indexOf(flag) + 1];
const send = (m) => process.stdout.write(JSON.stringify({ ...m, session_id }) + '\\n');
const log = (line) => fs.appendFileSync('fixture.log', line + '\\n');
const user = (content) => ({ type: 'user', message: { role: 'user', content } });
const queue = [];
let active = false;
let turns = 0;
function runTool(next) {
  const id = 'tool-' + turns;
  send({ type: 'assistant', message: { content: [{ type: 'tool_use', id, name: 'Bash', input: { command: 'sleep 1' } }] } });
  setTimeout(() => {
    log('tool finished');
    send({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'slept' }] } });
    // The tool boundary: queued messages join this turn.
    while (queue.length) { const text = queue.shift(); log('joined: ' + text); send(user(text)); }
    next();
  }, 600);
}
function end() {
  send({ type: 'result', subtype: 'success', is_error: false, result: 'done' });
  active = false;
  setTimeout(() => {
    if (queue.length) return turn(queue.shift(), 'next-turn: ');
    if (background) { background = false; turn(null, ''); }
  }, 30);
}
let background = false;
function turn(text, label) {
  active = true;
  turns += 1;
  if (text !== null) { log(label + text); send(user(text)); }
  else log('self-started');
  send({ type: 'stream_event', event: { type: 'message_start', message: { id: 'turn-' + turns } } });
  if (text === 'start-background') { background = true; return end(); }
  if (text === 'slow-text') return setTimeout(end, 600);
  if (text === null || text === 'run-tool') return runTool(end);
  end();
}
require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line);
  if (m.type === 'control_request') {
    if (m.request.subtype === 'interrupt') log('control: interrupt');
    send({ type: 'control_response', response: { request_id: m.request_id, subtype: 'success', response: {} } });
    return;
  }
  if (m.type !== 'user') return;
  if (active) queue.push(m.message.content);
  else turn(m.message.content, 'prompt: ');
});
`;

async function claudeSession(t: TestContext) {
  const cwd = mkdtempSync(join(tmpdir(), 'native-claude-steer-'));
  const executable = join(cwd, 'claude');
  writeFileSync(executable, claudeQueueFixture, { mode: 0o700 });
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
  const events = () => manager.read('owner', id, 0, 500).events;
  return {
    manager,
    id,
    events,
    fixtureLog: () => {
      const file = join(cwd, 'fixture.log');
      return existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n') : [];
    },
    receipt: (commandId: string) =>
      manager.read('owner', id).commands.find((c) => c.commandId === commandId),
    completions: () =>
      events()
        .filter((event) => event.type === 'turn.completed')
        .map((event) => [event.commandId, event.status]),
    toolRunning: () => events().some((event) => event.type === 'tool.started'),
  };
}

test('Claude advertises native steer', async (t) => {
  const { manager, id } = await claudeSession(t);
  assert.equal(manager.inspect('owner', id).capabilities.steer, true);
});

test('a message steered into a running Claude tool call joins the turn at its next tool boundary', async (t) => {
  const session = await claudeSession(t);
  const { manager, id } = session;
  await manager.send('owner', id, 'c-first', 'run-tool');
  await until(() => session.toolRunning());
  const steered = await manager.steer('owner', id, 'c-steer', 'joining');
  assert.equal(steered.steered, true);
  assert.equal(steered.queued, undefined);
  await until(() => manager.inspect('owner', id).state === 'idle');
  // The tool call finished first, nothing interrupted it, and the message joined that turn.
  assert.deepEqual(session.fixtureLog(), ['prompt: run-tool', 'tool finished', 'joined: joining']);
  assert.deepEqual(session.completions(), [['c-first', 'completed']]);
  assert.equal(session.receipt('c-steer')?.state, 'completed');
  assert.equal(session.receipt('c-first')?.state, 'completed');
});

test('a steered message that misses the turn runs as the next turn and holds queued input until then', async (t) => {
  const session = await claudeSession(t);
  const { manager, id } = session;
  await manager.send('owner', id, 'c-first', 'slow-text');
  await until(() => manager.inspect('owner', id).state === 'running');
  await manager.steer('owner', id, 'c-steer', 'late');
  const queued = await manager.send('owner', id, 'c-after', 'after');
  assert.equal(queued.queued, true);
  await until(() => session.receipt('c-after')?.state === 'completed');
  assert.deepEqual(session.fixtureLog(), ['prompt: slow-text', 'next-turn: late', 'prompt: after']);
  // Each turn is its own message's: the steered one is not settled by the turn it missed.
  assert.deepEqual(session.completions(), [
    ['c-first', 'completed'],
    ['c-steer', 'completed'],
    ['c-after', 'completed'],
  ]);
});

test('a message steered into a self-started Claude turn is delivered without an interrupt', async (t) => {
  const session = await claudeSession(t);
  const { manager, id, events } = session;
  await manager.send('owner', id, 'c-first', 'start-background');
  await until(() => session.fixtureLog().includes('self-started') && session.toolRunning());
  const selfStarted = events()
    .filter((event) => event.type === 'turn.started')
    .at(-1);
  assert.equal(selfStarted?.commandId, undefined);
  const steered = await manager.steer('owner', id, 'c-steer', 'steer-now');
  assert.equal(steered.steered, true);
  await until(
    () =>
      manager.inspect('owner', id).state === 'idle' &&
      session.receipt('c-steer')?.state === 'completed',
  );
  assert.deepEqual(session.fixtureLog(), [
    'prompt: start-background',
    'self-started',
    'tool finished',
    'joined: steer-now',
  ]);
  assert.deepEqual(session.completions(), [
    ['c-first', 'completed'],
    [undefined, 'completed'],
  ]);
});

test('the session list shows when the running turn started and when queued input was queued', async (t) => {
  const session = await claudeSession(t);
  const { manager, id, events } = session;
  await manager.send('owner', id, 'c-first', 'run-tool');
  await until(() => session.toolRunning());
  await manager.send('owner', id, 'c-after', 'after');
  const [busy] = manager.list('owner');
  assert.equal(busy.state, 'running');
  assert.equal(busy.turnStartedAt, events().find((event) => event.type === 'turn.started')?.at);
  assert.ok(busy.queuedInputSince && busy.queuedInputSince >= busy.turnStartedAt!);
  await until(() => session.receipt('c-after')?.state === 'completed');
  const [idle] = manager.list('owner');
  assert.equal(idle.turnStartedAt, undefined);
  assert.equal(idle.queuedInputSince, undefined);
});
