import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { setImmediate as yieldIO } from 'node:timers/promises';

import { NativeCommandReceipts } from './manager/types.js';
import { sessionRecordOf } from './durability.test-support.js';
import { NativeSessionManager } from './manager.js';

// Claude stream-json fixture that queues input the way Claude Code 2.1.341 does (probed live on
// 12 Dec 2026): a user message written during a turn is replayed and taken in at the next tool
// boundary; one written when no boundary is left runs as the next turn, shortly after the
// result. An interrupt keeps queued messages and runs them next (2.1.346); `drop-on-interrupt`
// loses them instead. `start-background` ends its turn, then wakes itself as a background task does.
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
let boundary;
let release;
function block(next) {
  release = () => {
    const path = 'release-' + turns;
    if (!fs.existsSync(path)) return;
    fs.unlinkSync(path);
    boundary.close();
    release = undefined;
    next();
  };
  boundary = fs.watch('.', release);
  release();
}
function runTool(next) {
  const id = 'tool-' + turns;
  send({ type: 'assistant', message: { content: [{ type: 'tool_use', id, name: 'Bash', input: { command: 'fixture tool' } }] } });
  block(() => {
    log('tool finished');
    send({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'slept' }] } });
    // The tool boundary: queued messages join this turn.
    const waiting = queue.splice(0);
    for (const m of waiting) log('joined: ' + m.message.content);
    if (waiting.length && fs.existsSync('merge-replays')) {
      send({ ...user(waiting.map(m => m.message.content).join('\\n\\n')), uuid: waiting[0].uuid, isReplay: true });
    } else for (const m of waiting) send({ ...m, isReplay: true });
    next();
  });
}
function end() {
  send({ type: 'result', subtype: 'success', is_error: false, result: 'done' });
  active = false;
  if (queue.length) return turn(queue.shift(), 'next-turn: ');
  if (background) { background = false; turn(null, ''); }
}
let background = false;
function turn(input, label) {
  active = true;
  turns += 1;
  const text = input?.message.content ?? null;
  if (text?.startsWith('/compact')) {
    log(label + text);
    send({ type: 'system', subtype: 'compact_boundary', uuid: 'boundary', compact_metadata: { trigger: 'manual', pre_tokens: 9000, post_tokens: 1800 } });
    return end();
  }
  if (input) { log(label + text); send({ ...input, isReplay: true }); }
  else log('self-started');
  send({ type: 'stream_event', event: { type: 'message_start', message: { id: 'turn-' + turns } } });
  if (text === 'start-background') { background = true; return end(); }
  if (text === 'slow-text') return block(end);
  if (text === 'late') fs.writeFileSync('late-edit.txt', 'late turn edit');
  if (text === null || text === 'run-tool') return runTool(end);
  end();
}
require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line);
  if (m.type === 'control_request') {
    const interrupt = m.request.subtype === 'interrupt';
    if (interrupt && fs.existsSync('drop-on-interrupt')) queue.length = 0;
    send({ type: 'control_response', response: { request_id: m.request_id, subtype: 'success', response: interrupt ? { still_queued: queue.map((q) => q.uuid) } : {} } });
    if (interrupt) {
      log('control: interrupt');
      boundary.close();
      release = undefined;
      end();
    }
    return;
  }
  if (m.type !== 'user') return;
  if (active) {
    queue.push(m);
    fs.writeFileSync('received', String(queue.length));
  } else turn(m, 'prompt: ');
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

async function claudeSession(t: TestContext, options: { git?: boolean; merge?: boolean } = {}) {
  const cwd = mkdtempSync(join(tmpdir(), 'native-claude-steer-'));
  if (options.git) execFileSync('git', ['init', '-q'], { cwd });
  if (options.merge) writeFileSync(join(cwd, 'merge-replays'), '');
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
    cwd,
    async receive(count: number) {
      const file = join(cwd, 'received');
      await until(() => existsSync(file) && Number(readFileSync(file, 'utf8')) === count);
    },
    release: (turn: number) => writeFileSync(join(cwd, `release-${turn}`), ''),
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
  await session.receive(1);
  session.release(1);
  await until(() => manager.inspect('owner', id).state === 'idle');
  // The tool call finished first, nothing interrupted it, and the message joined that turn.
  assert.deepEqual(session.fixtureLog(), ['prompt: run-tool', 'tool finished', 'joined: joining']);
  assert.deepEqual(session.completions(), [['c-first', 'completed']]);
  assert.equal(session.receipt('c-steer')?.state, 'completed');
  assert.equal(session.receipt('c-first')?.state, 'completed');
});

test('a steered message that misses the turn runs as the next turn and holds queued input until then', async (t) => {
  const session = await claudeSession(t, { git: true });
  const { manager, id } = session;
  await manager.send('owner', id, 'c-first', 'slow-text');
  await until(() => manager.inspect('owner', id).state === 'running');
  await manager.steer('owner', id, 'c-steer', 'late');
  const queued = await manager.send('owner', id, 'c-after', 'after');
  assert.equal(queued.queued, true);
  await session.receive(1);
  session.release(1);
  await until(() => session.receipt('c-after')?.state === 'completed');
  assert.deepEqual(session.fixtureLog(), ['prompt: slow-text', 'next-turn: late', 'prompt: after']);
  // Each turn is its own message's: the steered one is not settled by the turn it missed.
  assert.deepEqual(session.completions(), [
    ['c-first', 'completed'],
    ['c-steer', 'completed'],
    ['c-after', 'completed'],
  ]);
  assert.equal(readFileSync(join(session.cwd, 'late-edit.txt'), 'utf8'), 'late turn edit');
  const changes = session
    .events()
    .find((event) => event.type === 'turn.changes' && event.commandId === 'c-steer');
  assert.match(changes?.changes?.unavailable ?? '', /before a checkpoint could be taken/);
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
  await session.receive(1);
  session.release(2);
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

test('the oldest queued wait survives receipt eviction and clears after cancellation', async (t) => {
  const session = await claudeSession(t);
  const { manager, id, events } = session;
  await manager.send('owner', id, 'c-first', 'run-tool');
  await until(() => session.toolRunning());
  assert.equal((await manager.send('owner', id, 'oldest', 'oldest')).queued, true);
  const oldest = manager.listWaits('owner')[0]?.queuedInputSince;
  assert.ok(oldest);
  const record = sessionRecordOf(manager, id);
  assert.ok(record && typeof record === 'object');
  const receipts: unknown = Reflect.get(record, 'commands');
  assert.ok(receipts instanceof NativeCommandReceipts);
  // Populate the read window without adding an fsync per unrelated settled command.
  const generation = manager.inspect('owner', id).generation;
  for (let i = 0; i < 100; i++) {
    const key = `cancelled-${i}`;
    receipts.set(key, {
      text: key,
      generation,
      commandId: key,
      state: 'failed',
      outcome: 'cancelled',
      submitted: false,
      accepted: false,
    });
  }
  assert.equal(session.receipt('oldest'), undefined);
  const [busy] = manager.listWaits('owner');
  assert.equal(busy.turnStartedAt, events().find((event) => event.type === 'turn.started')?.at);
  assert.equal(busy.queuedInputSince, oldest);
  manager.cancelCommand('owner', id, 'oldest');
  assert.equal(manager.listWaits('owner')[0]?.queuedInputSince, undefined);
  session.release(1);
  await until(() =>
    session
      .completions()
      .some(([command, status]) => command === 'c-first' && status === 'completed'),
  );
  assert.deepEqual(manager.listWaits('owner'), []);
});

for (const merge of [false, true]) {
  test(`identical steers settle before the queue drains (merged replay: ${merge})`, async (t) => {
    const session = await claudeSession(t, { merge });
    const { manager, id } = session;
    await manager.send('owner', id, 'first', 'run-tool');
    await until(() => session.toolRunning());
    await manager.steer('owner', id, 'steer-1', 'same');
    await manager.steer('owner', id, 'steer-2', 'same');
    assert.equal((await manager.send('owner', id, 'after', 'after')).queued, true);
    await session.receive(2);
    session.release(1);
    await until(() => session.receipt('after')?.state === 'completed');
    assert.deepEqual(
      session
        .events()
        .filter((e) => e.type === 'command.accepted')
        .map((e) => e.commandId),
      ['first', 'steer-1', 'steer-2', 'after'],
    );
    assert.equal(session.receipt('steer-1')?.state, 'completed');
    assert.equal(session.receipt('steer-2')?.state, 'completed');
  });
}

test('busy interactive compaction queues and settles on its boundary without replay', async (t) => {
  const session = await claudeSession(t);
  const { manager, id } = session;
  await manager.send('owner', id, 'first', 'run-tool');
  await until(() => session.toolRunning());
  assert.equal((await manager.steer('owner', id, 'compact', '/compact focus')).queued, true);
  session.release(1);
  await until(() => session.receipt('compact')?.state === 'completed');
  assert.equal(session.receipt('compact')?.accepted, true);
  assert.ok(
    session.events().some((e) => e.type === 'context.compacted' && e.commandId === 'compact'),
  );
});

test('a steered message runs as the next turn after its turn is interrupted', async (t) => {
  const session = await claudeSession(t);
  const { manager, id } = session;
  await manager.send('owner', id, 'first', 'run-tool');
  await until(() => session.toolRunning());
  await manager.steer('owner', id, 'steered', 'steered');
  await manager.send('owner', id, 'after', 'after');
  await session.receive(1);
  await manager.interrupt('owner', id);
  await until(() => session.receipt('after')?.state === 'completed');
  assert.deepEqual(session.fixtureLog(), [
    'prompt: run-tool',
    'control: interrupt',
    'next-turn: steered',
    'prompt: after',
  ]);
  assert.deepEqual(session.completions(), [
    ['first', 'interrupted'],
    ['steered', 'completed'],
    ['after', 'completed'],
  ]);
});

test('an interrupted turn with a dropped replay releases ordinary queued input', async (t) => {
  const session = await claudeSession(t);
  const { manager, id } = session;
  await manager.send('owner', id, 'first', 'run-tool');
  await until(() => session.toolRunning());
  writeFileSync(join(session.cwd, 'drop-on-interrupt'), '');
  await manager.steer('owner', id, 'orphan', 'orphan');
  await manager.send('owner', id, 'after', 'after');
  await session.receive(1);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  try {
    await manager.interrupt('owner', id);
    await until(() => session.receipt('first')?.outcome === 'interrupted');
    assert.equal(session.receipt('orphan')?.state, 'unknown');
    t.mock.timers.tick(10_000);
  } finally {
    t.mock.timers.reset();
  }
  await until(() => session.receipt('after')?.state === 'completed');
  assert.equal(session.receipt('orphan')?.state, 'failed');
  assert.equal(session.receipt('orphan')?.accepted, false);
  assert.ok(
    session
      .events()
      .some((e) => e.commandId === 'orphan' && e.text?.includes('Delivery is unknown')),
  );
});
