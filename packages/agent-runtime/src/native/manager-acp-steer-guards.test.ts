// Scripted ACP peer driven through the real manager: each steer guard keeps messages and children.
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';

import { allEvents, until } from './durability.test-support.js';
import { NativeSessionManager } from './manager.js';

/**
 * Follows the probed `agy acp` order: a prompt sent while one is open takes over the turn and the
 * open one is answered `end_turn`. `REFUSE` prompts get an error, `SILENT` ones nothing, and `die`
 * exits the process.
 */
const peer = `#!/usr/bin/env node
if (process.argv.includes('--version')) { console.log('1.5.32'); process.exit(0); }
const fs = require('node:fs');
const sessionId = '33333333-3333-4333-8333-333333333333';
const send = (msg) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\\n');
const update = (u) => send({ method: 'session/update', params: { sessionId, update: u } });
const say = (text) => update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } });
const end = (id, stopReason = 'end_turn') => send({ id, result: { stopReason } });
let held;
require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line);
  fs.appendFileSync('wire', (m.method ?? 'reply') + '\\n');
  if (m.method === 'initialize')
    return send({ id: m.id, result: { protocolVersion: 1, agentCapabilities: {}, authMethods: [{ id: 'cursor_login' }] } });
  if (m.method === 'session/new')
    return send({ id: m.id, result: { sessionId, modes: { availableModes: [{ id: 'default' }, { id: 'agent' }] } } });
  if (m.method === 'session/cancel') return held !== undefined && end(held, 'cancelled');
  if (m.method !== 'session/prompt') return m.method && send({ id: m.id, result: {} });
  const text = m.params.prompt[0].text;
  if (text === 'die') process.exit(3);
  if (held !== undefined && text.startsWith('SILENT')) return;
  if (held !== undefined && text.startsWith('REFUSE'))
    return send({ id: m.id, error: { code: -32600, message: 'not now' } });
  if (held !== undefined) [held] = [undefined, end(held)];
  if (text === 'hold' || text === 'spawn') {
    held = m.id;
    say('HOLDING');
    const spawn = { toolCallId: 'call-spawn', title: 'invoke_subagent' };
    if (text === 'spawn') update({ sessionUpdate: 'tool_call', ...spawn, status: 'in_progress' });
    if (text === 'spawn') update({ sessionUpdate: 'tool_call_update', ...spawn, status: 'completed',
      rawOutput: JSON.stringify({ conversationId: '44444444-4444-4444-8444-444444444444' }) });
    return;
  }
  say('ANSWER:' + text);
  end(m.id);
  // A schedule fires once the prompt is answered: a turn the runner starts itself.
  if (text === 'schedule') {
    const fire = setInterval(() => fs.existsSync('fire') && clearInterval(fire) === undefined &&
      [say('SELF'), update({ sessionUpdate: 'usage_update', used: 1, size: 10, cost: { amount: 1, currency: 'USD' } })], 5);
  }
});
`;

type Session = Awaited<ReturnType<typeof open>>;
const realSetTimeout = globalThis.setTimeout;
const STEP_END_MS = 2_000; // acp-self-turn.ts: a quiet step this long ends a self-started turn

async function open(t: TestContext, runner: 'antigravity' | 'cursor') {
  const cwd = mkdtempSync(join(tmpdir(), 'acp-steer-guards-'));
  const executable = join(cwd, 'agent');
  writeFileSync(executable, peer);
  chmodSync(executable, 0o700);
  const manager = new NativeSessionManager(join(cwd, 'state'));
  const params = { runner, cwd, approvalMode: 'bypass' as const };
  const { id } = await manager.create('owner', params, undefined, undefined, executable);
  t.after(async () => {
    await manager.close('owner', id).catch(() => {
      // The peer may already have exited; its session then closed on its own.
    });
    rmSync(cwd, { recursive: true, force: true });
  });
  const events = () => allEvents(manager, id);
  return {
    manager,
    id,
    events,
    receipt: (commandId: string) =>
      manager.read('owner', id).commands.find((c) => c.commandId === commandId),
    cancels: () => readFileSync(join(cwd, 'wire'), 'utf8').split('\n').includes('session/cancel'),
    fire: () => writeFileSync(join(cwd, 'fire'), ''),
  };
}

const steered = async (s: Session, id: string, text: string) => {
  const { queued, steered } = await s.manager.steer('owner', s.id, id, text);
  return { queued, steered };
};

test('a steer during a turn the runner started itself waits in the queue', async (t) => {
  const s = await open(t, 'antigravity');
  await s.manager.send('owner', s.id, 'first', 'schedule');
  await until(() => s.receipt('first')?.state === 'completed');
  // The turn ends on the adapter's step timer, which the test moves on instead of waiting.
  t.mock.timers.enable({ apis: ['setTimeout'] });
  s.fire();
  for (let i = 0; !s.events().some((e) => e.type === 'turn.usage'); i++) {
    assert.ok(i < 800, 'the runner started its own turn and ended a step');
    await new Promise((resolve) => realSetTimeout(resolve, 10));
  }
  assert.deepEqual(await steered(s, 'late', 'after'), { queued: true, steered: undefined });
  t.mock.timers.tick(STEP_END_MS);
  t.mock.timers.reset();
  await until(() => s.receipt('late')?.state === 'completed');
  assert.equal(s.cancels(), false, 'the self-started turn was not cancelled');
});

test('an interrupt-only runner queues a steer while its async subagent runs', async (t) => {
  const s = await open(t, 'cursor');
  assert.equal(s.manager.read('owner', s.id).session.capabilities.steer, undefined);
  await s.manager.send('owner', s.id, 'parent', 'spawn');
  await until(() => s.events().some((e) => e.type === 'subagent.started'));
  assert.deepEqual(await steered(s, 'note', 'note'), { queued: true, steered: undefined });
  assert.equal(s.cancels(), false, 'no session/cancel reached the runner');
});

/** Holds a turn open, queues `queuedText`, and steers `steerText`, which drains the queue first. */
async function drain(s: Session, queuedText: string, steerText: string) {
  await s.manager.send('owner', s.id, 'parent', 'hold');
  await until(() => s.manager.read('owner', s.id).session.state === 'running');
  await s.manager.send('owner', s.id, 'queued', queuedText);
  await s.manager.steer('owner', s.id, 'steer', steerText);
  const merged = s.receipt('queued')?.mergedIntoCommandId;
  assert.ok(merged);
  return merged;
}

test('a refused steer returns the queued messages it carried', async (t) => {
  const s = await open(t, 'antigravity');
  const merged = await drain(s, 'REFUSE queued', 'go');
  await until(() => s.receipt(merged)?.state === 'failed');
  // Back in the queue, it runs once the turn ends and the peer answers it as a new prompt.
  await until(() => s.receipt('queued')?.state === 'completed');
  assert.equal(s.receipt('queued')?.mergedIntoCommandId, undefined);
  assert.equal(s.receipt('steer')?.state, 'completed');
});

test('a lost steer reply keeps the drained messages merged and the steer unknown', async (t) => {
  const s = await open(t, 'antigravity');
  const merged = await drain(s, 'SILENT queued', 'die');
  await until(() => s.events().some((e) => e.type === 'session.closed'));
  assert.equal(s.receipt(merged)?.state, 'unknown');
  const { queued, mergedIntoCommandId } = s.receipt('queued')!;
  assert.deepEqual({ queued, mergedIntoCommandId }, { queued: false, mergedIntoCommandId: merged });
});
