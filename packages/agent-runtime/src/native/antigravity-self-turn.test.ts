import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';

import { createAcpSelfTurn } from './acp-self-turn.js';
import { antigravityNativeAdapter } from './antigravity.js';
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
const usage = () => update('usage_update', { used: 100, size: 1000 });
const ask = (id, toolCall) =>
  send({ id, method: 'session/request_permission', params: { sessionId, toolCall, options } });
let prompt;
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
    if (text !== 'schedule' && text !== 'subagent' && text !== 'stray') {
      say('ANSWER:' + text);
      return send({ id: prompt, result: { stopReason: 'end_turn' } });
    }
    send({ id: prompt, result: { stopReason: 'end_turn' } });
    return setTimeout(work, 50, text);
  }
  if (m.method === 'session/cancel') return update('tool_call_update', { ...tool, status: 'failed' });
  if (m.method) return send({ id: m.id, result: {} });
  if (m.id === 'child' || m.id === 'parent')
    fs.writeFileSync(m.id + '.json', JSON.stringify(m.result ?? m.error));
  if (m.id === 'parent' && m.result?.outcome.optionId === 'allow') {
    update('tool_call_update', { ...tool, status: 'completed' });
    say('DONE');
    usage();
  }
});
`;

async function until(predicate: () => boolean) {
  const deadline = Date.now() + 8_000;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('Timed out waiting for the Antigravity peer');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

async function start(t: TestContext, approvalMode: 'ask' | 'bypass') {
  const cwd = mkdtempSync(join(tmpdir(), 'farmslot-agy-self-'));
  const executable = join(cwd, 'agy');
  writeFileSync(executable, peer);
  chmodSync(executable, 0o700);
  const events: NativeEventInput[] = [];
  const session = await antigravityNativeAdapter.start(
    { cwd, executable, mode: 'default', approvalMode },
    (event) => events.push(event),
  );
  t.after(async () => {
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
  return { session, events, answer, own, ended };
}

const ALLOWED = { outcome: { outcome: 'selected', optionId: 'allow' } };
const CANCELLED = { outcome: { outcome: 'cancelled' } };

test('turns Antigravity starts itself', { concurrency: true }, async (t) => {
  await Promise.all([
    t.test('bypass approves their tools, and the turn ends', async (t) => {
      const { session, answer, own, ended } = await start(t, 'bypass');
      await session.send('schedule', 'cmd');
      await until(() => !!ended());
      assert.deepEqual(answer('parent'), ALLOWED);
      assert.equal(new Set(own().map((event) => event.turnId)).size, 1);
      const types = own().map((event) => event.type);
      assert.equal(types[0], 'turn.started');
      assert.equal(types.at(-1), 'turn.completed');
      assert.equal(types.includes('approval.requested'), false);
      assert.equal(ended()!.status, 'completed');
      assert.ok(own().some((event) => event.type === 'text.delta' && event.text === 'DONE'));
      await session.send('after', 'cmd-2');
    }),
    t.test('ask mode asks, and waits for the answer', async (t) => {
      const { session, events, answer, ended } = await start(t, 'ask');
      await session.send('schedule', 'cmd');
      const asked = () => events.find((event) => event.type === 'approval.requested');
      await until(() => !!asked());
      assert.equal(asked()!.commandId, undefined);
      assert.equal(answer('parent'), undefined);
      await session.respond(asked()!.request!.id, { decision: 'approve' });
      await until(() => !!ended());
      assert.deepEqual(answer('parent'), ALLOWED);
    }),
    t.test('a message sent during one is delivered', async (t) => {
      const { session, events, answer, ended } = await start(t, 'ask');
      await session.send('schedule', 'cmd');
      await until(() => events.some((event) => event.type === 'approval.requested'));
      await session.send('hello', 'cmd-2');
      await until(() =>
        events.some((event) => event.type === 'turn.completed' && event.commandId === 'cmd-2'),
      );
      assert.ok(ended());
      assert.deepEqual(answer('parent'), CANCELLED);
      assert.ok(
        events.some((event) => event.commandId === 'cmd-2' && event.text === 'ANSWER:hello'),
      );
    }),
    t.test('an interrupt ends one, with its request cancelled', async (t) => {
      const { session, events, answer, ended } = await start(t, 'ask');
      await session.send('schedule', 'cmd');
      await until(() => events.some((event) => event.type === 'approval.requested'));
      await session.interrupt();
      await until(() => !!ended());
      assert.equal(ended()!.status, 'interrupted');
      assert.deepEqual(answer('parent'), CANCELLED);
    }),
    t.test('a subagent left running gets its tools approved', async (t) => {
      const { session, answer, ended } = await start(t, 'bypass');
      await session.send('subagent', 'cmd');
      await until(() => !!ended());
      assert.deepEqual(answer('child'), ALLOWED);
    }),
    t.test('late reports of the turn before start none', async (t) => {
      const { session, events, own } = await start(t, 'bypass');
      await session.send('stray', 'cmd');
      await until(() => events.some((event) => event.type === 'turn.completed'));
      await new Promise((resolve) => setTimeout(resolve, 150));
      await session.send('next', 'cmd-2');
      await until(() => events.some((event) => event.text === 'ANSWER:next'));
      assert.deepEqual(own(), []);
    }),
  ]);
});

test('a turn never ends while someone still has to answer, or a tool runs', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let waiting = true;
  const log: string[] = [];
  const turn = createAcpSelfTurn({
    free: () => true,
    waiting: () => waiting,
    begin: () => log.push('begin'),
    end: (status) => log.push(status),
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
  turn.update({ sessionUpdate: 'tool_call_update', toolCallId: 'long', status: 'completed' }, 's');
  // The model may think for a while about the result.
  t.mock.timers.tick(60_000);
  assert.deepEqual(log.slice(2), ['begin']);
  t.mock.timers.tick(60_000);
  assert.deepEqual(log.slice(2), ['begin', 'completed']);
});
