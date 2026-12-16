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
if (process.argv.includes('--version')) {
  console.log('1.5.32');
  process.exit(0);
}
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
  if (held !== undefined) {
    end(held);
    held = undefined;
  }
  if (text === 'hold' || text === 'spawn') {
    held = m.id;
    say('HOLDING');
    if (text === 'spawn') {
      const toolCallId = 'call-spawn';
      update({ sessionUpdate: 'tool_call', toolCallId, title: 'invoke_subagent', status: 'in_progress' });
      update({ sessionUpdate: 'tool_call_update', toolCallId, title: 'invoke_subagent', status: 'completed',
        rawOutput: JSON.stringify({ conversationId: '44444444-4444-4444-8444-444444444444' }) });
    }
    return;
  }
  say('ANSWER:' + text);
  end(m.id);
  // A schedule fires once the prompt is answered: a turn the runner starts itself.
  if (text === 'schedule') setTimeout(() => {
    say('SELF');
    update({ sessionUpdate: 'usage_update', used: 1, size: 10 });
  }, 50);
});
`;

async function open(t: TestContext, runner: 'antigravity' | 'cursor') {
  const cwd = mkdtempSync(join(tmpdir(), 'acp-steer-guards-'));
  const executable = join(cwd, 'agent');
  writeFileSync(executable, peer);
  chmodSync(executable, 0o700);
  const manager = new NativeSessionManager(join(cwd, 'state'));
  const { id } = await manager.create(
    'owner',
    { runner, cwd, approvalMode: 'bypass' },
    undefined,
    undefined,
    executable,
  );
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
    text: () =>
      events()
        .map((e) => e.text ?? '')
        .join('|'),
    cancels: () => readFileSync(join(cwd, 'wire'), 'utf8').split('\n').includes('session/cancel'),
  };
}

test('a steer during a turn the runner started itself waits in the queue', async (t) => {
  const s = await open(t, 'antigravity');
  await s.manager.send('owner', s.id, 'first', 'schedule');
  await until(() => s.text().includes('SELF'));
  const receipt = await s.manager.steer('owner', s.id, 'late', 'after');
  assert.equal(receipt.queued, true);
  assert.equal(receipt.steered, undefined);
  await until(() => s.receipt('late')?.state === 'completed');
  assert.match(s.text(), /ANSWER:after/);
  assert.equal(s.cancels(), false, 'the self-started turn was not cancelled');
});

test('an interrupt-only runner queues a steer while its async subagent runs', async (t) => {
  const s = await open(t, 'cursor');
  assert.equal(s.manager.read('owner', s.id).session.capabilities.steer, undefined);
  await s.manager.send('owner', s.id, 'parent', 'spawn');
  await until(() => s.events().some((e) => e.type === 'subagent.started'));
  const receipt = await s.manager.steer('owner', s.id, 'note', 'note');
  assert.equal(receipt.queued, true);
  assert.equal(receipt.steered, undefined);
  assert.equal(s.cancels(), false, 'no session/cancel reached the runner');
});

test('a refused steer returns the queued messages it carried', async (t) => {
  const s = await open(t, 'antigravity');
  await s.manager.send('owner', s.id, 'parent', 'hold');
  await until(() => s.manager.read('owner', s.id).session.state === 'running');
  assert.equal((await s.manager.send('owner', s.id, 'queued', 'REFUSE queued')).queued, true);
  await s.manager.steer('owner', s.id, 'steer', 'go');
  const merged = s.receipt('queued')?.mergedIntoCommandId;
  assert.ok(merged);
  await until(() => s.receipt(merged)?.state === 'failed');
  // Back in the queue, it runs once the turn ends and the peer answers it as a new prompt.
  await until(() => s.receipt('queued')?.state === 'completed');
  assert.equal(s.receipt('queued')?.mergedIntoCommandId, undefined);
  assert.equal(s.receipt('steer')?.state, 'completed');
});

test('a lost steer reply keeps the drained messages merged and the steer unknown', async (t) => {
  const s = await open(t, 'antigravity');
  await s.manager.send('owner', s.id, 'parent', 'hold');
  await until(() => s.manager.read('owner', s.id).session.state === 'running');
  await s.manager.send('owner', s.id, 'queued', 'SILENT queued');
  await s.manager.steer('owner', s.id, 'steer', 'die');
  const merged = s.receipt('queued')?.mergedIntoCommandId;
  assert.ok(merged);
  await until(() => s.events().some((e) => e.type === 'session.closed'));
  assert.equal(s.receipt(merged)?.state, 'unknown');
  assert.equal(s.receipt('queued')?.queued, false);
  assert.equal(s.receipt('queued')?.mergedIntoCommandId, merged);
});
