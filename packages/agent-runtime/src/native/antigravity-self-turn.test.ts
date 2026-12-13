import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';

import { createAcpSelfTurn } from './acp-self-turn.js';
import { antigravityNativeAdapter } from './antigravity.js';
import { NativeCheckpoints } from './checkpoint.js';
import { allEvents, testRepository } from './durability.test-support.js';
import { NativeSessionManager } from './manager.js';
import type { NativeEventInput } from './types.js';

/** Replays the message order `agy` 1.5.30 sent when its daemon schedule fired. */
const peer = `#!/usr/bin/env node
if (process.argv.includes('--version')) {
  console.log('1.5.30');
  process.exit(0);
}
const fs = require('node:fs');
const sessionId = '11111111-1111-4111-8111-111111111111';
const tool = { toolCallId: 'call-1', title: 'sleep 8', kind: 'execute', rawInput: { CommandLine: 'sleep 8' } };
const child = { ...tool, toolCallId: '22222222-2222-4222-8222-222222222222:call-9' };
const options = [
  { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
  { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
];
const send = (msg) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\\n');
const update = (sessionUpdate, rest) =>
  send({ method: 'session/update', params: { sessionId, update: { sessionUpdate, ...rest } } });
const say = (text) => update('agent_message_chunk', { content: { type: 'text', text } });
const usage = () =>
  update('usage_update', { used: 100, size: 1000, cost: { amount: 1, currency: 'USD' } });
const ask = (id, toolCall) =>
  send({ id, method: 'session/request_permission', params: { sessionId, toolCall, options } });
let prompt;
let stalls = false;
const work = (text) => {
  usage();
  if (text === 'stray') return update('tool_call_update', { ...tool, status: 'completed' });
  if (text === 'subagent') return ask('child', child);
  update('tool_call', { ...tool, status: 'pending' });
  update('tool_call_update', { ...tool, status: 'pending' });
  ask('parent', tool);
};

require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line);
  if (m.method === 'initialize')
    return send({
      id: m.id,
      result: { protocolVersion: 1, agentCapabilities: {}, authMethods: [{ id: 'oauth-personal' }] },
    });
  if (m.method === 'session/new')
    return send({ id: m.id, result: { sessionId, modes: { currentModeId: 'default', availableModes: [{ id: 'default' }] } } });
  if (m.method === 'session/prompt') {
    prompt = m.id;
    const text = m.params.prompt[0].text;
    stalls = text === 'stall';
    if (text === 'wait for fire') {
      const fire = process.cwd() + '.fire';
      const poll = setInterval(() => {
        if (!fs.existsSync(fire)) return;
        clearInterval(poll);
        work(text);
      }, 5);
      return send({ id: prompt, result: { stopReason: 'end_turn' } });
    }
    if (text === 'edit') fs.writeFileSync('edited.txt', 'edited');
    if (!['schedule', 'stall', 'subagent', 'stray'].includes(text)) {
      say('ANSWER:' + text);
      return send({ id: prompt, result: { stopReason: 'end_turn' } });
    }
    send({ id: prompt, result: { stopReason: 'end_turn' } });
    // Its late update directly follows the answer, so it comes before the next prompt's.
    return text === 'stray' ? work(text) : setTimeout(work, 50, text);
  }
  if (m.method === 'session/cancel') return update('tool_call_update', { ...tool, status: 'failed' });
  if (m.method) return send({ id: m.id, result: {} });
  if (m.id === 'child' || m.id === 'parent')
    fs.writeFileSync(m.id + '.json', JSON.stringify(m.result ?? m.error));
  if (m.id === 'parent' && m.result?.outcome.optionId === 'allow') {
    update('tool_call_update', { ...tool, status: 'completed' });
    if (stalls) return;
    say('DONE');
    usage();
  }
});
`;

// The turn's end is a timer, which the tests move on; waiting for the peer takes real time.
const realSetTimeout = globalThis.setTimeout;
const STEP_END_MS = 2_000;
const SILENT_MS = 120_000;

async function until(predicate: () => boolean) {
  const deadline = Date.now() + 8_000;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('Timed out waiting for the Antigravity peer');
    await new Promise((resolve) => realSetTimeout(resolve, 10));
  }
}

function home() {
  const cwd = mkdtempSync(join(tmpdir(), 'farmslot-agy-self-'));
  const executable = join(cwd, 'agy');
  writeFileSync(executable, peer);
  chmodSync(executable, 0o700);
  return { cwd, executable, root: join(cwd, 'state') };
}

async function start(t: TestContext, approvalMode: 'ask' | 'bypass') {
  const { cwd, executable } = home();
  const events: NativeEventInput[] = [];
  const session = await antigravityNativeAdapter.start(
    { cwd, executable, mode: 'default', approvalMode },
    (event) => events.push(event),
  );
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.after(async () => {
    t.mock.timers.reset();
    await session.close();
    rmSync(cwd, { recursive: true, force: true });
  });
  const answer = (name: string): unknown => {
    const path = join(cwd, `${name}.json`);
    return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : undefined;
  };
  /** Events of turns the runner started itself. */
  const own = () => events.filter((event) => event.turnId && !event.commandId);
  const ended = () => own().find((event) => event.type === 'turn.completed');
  const seen = (type: NativeEventInput['type']) => until(() => own().some((e) => e.type === type));
  return { session, events, answer, own, ended, seen };
}

const ALLOWED = { outcome: { outcome: 'selected', optionId: 'allow' } };
const CANCELLED = { outcome: { outcome: 'cancelled' } };

test('turns Antigravity starts itself', async (t) => {
  await t.test('bypass approves their tools, and the turn ends', async (t) => {
    const { session, answer, own, ended, seen } = await start(t, 'bypass');
    await session.send('schedule', 'cmd');
    await seen('turn.usage');
    t.mock.timers.tick(STEP_END_MS - 1);
    assert.equal(ended(), undefined);
    t.mock.timers.tick(1);
    assert.equal(ended()?.status, 'completed');
    assert.deepEqual(answer('parent'), ALLOWED);
    assert.equal(new Set(own().map((event) => event.turnId)).size, 1);
    const types = own().map((event) => event.type);
    assert.equal(types[0], 'turn.started');
    assert.equal(types.at(-1), 'turn.completed');
    assert.equal(types.includes('approval.requested'), false);
    assert.ok(own().some((event) => event.type === 'text.delta' && event.text === 'DONE'));
    await session.send('after', 'cmd-2');
  });
  await t.test('a message sent during one follows it, and its request stays open', async (t) => {
    const { session, events, answer, ended, seen } = await start(t, 'ask');
    await session.send('schedule', 'cmd');
    await seen('approval.requested');
    const asked = events.find((event) => event.type === 'approval.requested')!;
    assert.equal(asked.commandId, undefined);
    await session.send('hello', 'cmd-2');
    t.mock.timers.tick(SILENT_MS);
    assert.equal(ended(), undefined, 'it waits for the answer');
    assert.equal(answer('parent'), undefined);
    await session.respond(asked.request!.id, { decision: 'approve' });
    await seen('turn.usage');
    assert.deepEqual(answer('parent'), ALLOWED);
    assert.equal(
      events.some((event) => event.commandId === 'cmd-2'),
      false,
    );
    t.mock.timers.tick(STEP_END_MS);
    assert.equal(ended()?.status, 'completed');
    await until(() =>
      events.some((event) => event.type === 'turn.completed' && event.commandId === 'cmd-2'),
    );
    assert.ok(events.some((event) => event.commandId === 'cmd-2' && event.text === 'ANSWER:hello'));
  });
  await t.test('an interrupt ends one, with its request cancelled', async (t) => {
    const { session, answer, ended, seen } = await start(t, 'ask');
    await session.send('schedule', 'cmd');
    await seen('approval.requested');
    await session.interrupt();
    t.mock.timers.tick(STEP_END_MS);
    assert.equal(ended()?.status, 'interrupted');
    await until(() => !!answer('parent'));
    assert.deepEqual(answer('parent'), CANCELLED);
  });
  await t.test('one that goes silent after a tool ends as failed', async (t) => {
    const { session, events, ended, seen } = await start(t, 'bypass');
    await session.send('stall', 'cmd');
    await seen('tool.completed');
    t.mock.timers.tick(SILENT_MS - 1);
    assert.equal(ended(), undefined);
    t.mock.timers.tick(1);
    assert.equal(ended()?.status, 'failed');
    assert.match(ended()?.text ?? '', /outcome is unknown/);
    await session.send('after', 'cmd-2');
    await until(() => events.some((event) => event.text === 'ANSWER:after'));
  });
  await t.test('a subagent left running gets its tools approved', async (t) => {
    const { session, answer, ended } = await start(t, 'bypass');
    await session.send('subagent', 'cmd');
    await until(() => !!answer('child'));
    assert.deepEqual(answer('child'), ALLOWED);
    t.mock.timers.tick(STEP_END_MS);
    assert.equal(ended()?.status, 'completed');
  });
  await t.test('late updates from the previous prompt start none', async (t) => {
    const { session, events, own } = await start(t, 'bypass');
    await session.send('stray', 'cmd');
    await until(() => events.some((event) => event.type === 'turn.completed'));
    await session.send('next', 'cmd-2');
    await until(() => events.some((event) => event.text === 'ANSWER:next'));
    assert.deepEqual(own(), []);
  });
});

test('a message keeps its checkpoint when a turn started while it was prepared', async (t) => {
  const fixture = home();
  const { repo } = testRepository();
  const manager = new NativeSessionManager(fixture.root);
  let release = () => {};
  t.after(async () => {
    t.mock.timers.reset();
    release();
    for (const { id } of manager.list('owner')) await manager.close('owner', id);
    for (const path of [fixture.cwd, repo, `${repo}.fire`])
      rmSync(path, { recursive: true, force: true });
  });
  const { id } = await manager.create(
    'owner',
    { runner: 'antigravity', cwd: repo, approvalMode: 'bypass' },
    undefined,
    undefined,
    fixture.executable,
  );
  const events = () => allEvents(manager, id);
  const has = (type: string, commandId?: string) =>
    until(() => events().some((event) => event.type === type && event.commandId === commandId));
  await manager.send('owner', id, 'arm', 'wait for fire');
  await has('turn.changes', 'arm');
  // The message's checkpoint takes as long as it needs for a firing to start.
  const take = NativeCheckpoints.prototype.take;
  const held = new Promise<void>((resolve) => (release = resolve));
  /** For each checkpoint, whether the message's turn had ended when it was taken. */
  const taken: boolean[] = [];
  t.mock.method(NativeCheckpoints.prototype, 'take', async function (this: NativeCheckpoints) {
    taken.push(
      events().some((event) => event.type === 'turn.completed' && event.commandId === 'edit'),
    );
    if (taken.length === 1) await held;
    return take.call(this);
  });
  const sent = manager.send('owner', id, 'edit', 'edit');
  await until(() => taken.length === 1);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  writeFileSync(`${repo}.fire`, '');
  await has('turn.usage');
  release();
  await sent;
  assert.equal(existsSync(join(repo, 'edited.txt')), false, 'the firing goes first');
  t.mock.timers.tick(STEP_END_MS);
  t.mock.timers.reset();
  await has('turn.changes', 'edit');
  assert.deepEqual(taken, [false, true], 'one before the message, one after its turn');
  const changes = events().filter((event) => event.type === 'turn.changes');
  assert.deepEqual(
    changes.map(({ commandId, changes }) => [commandId, changes!.files.map(({ path }) => path)]),
    [
      ['arm', []],
      ['edit', ['edited.txt']],
    ],
  );
  const order = events().filter((event) => event.type === 'turn.completed');
  assert.deepEqual(
    order.map((event) => event.commandId),
    ['arm', undefined, 'edit'],
  );
});

test('a turn never ends while someone still has to answer, or a tool runs', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let waiting = true;
  const log: string[] = [];
  const turn = createAcpSelfTurn({
    free: () => true,
    waiting: () => waiting,
    begin: () => log.push('begin'),
    end: (outcome) => log.push(outcome),
  });
  turn.asked(true);
  t.mock.timers.tick(600_000);
  assert.deepEqual(log, ['begin']);
  waiting = false;
  t.mock.timers.tick(2_000);
  assert.deepEqual(log, ['begin', 'completed']);

  turn.update({ sessionUpdate: 'tool_call', toolCallId: 'long' }, 'session');
  t.mock.timers.tick(600_000);
  assert.deepEqual(log.slice(2), ['begin']);
  turn.update(
    { sessionUpdate: 'tool_call_update', toolCallId: 'long', status: 'completed' },
    'session',
  );
  // The model may think for a while about the result.
  t.mock.timers.tick(60_000);
  assert.deepEqual(log.slice(2), ['begin']);
  t.mock.timers.tick(60_000);
  assert.deepEqual(log.slice(2), ['begin', 'unconfirmed']);
});
