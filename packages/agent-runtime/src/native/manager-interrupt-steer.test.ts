import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import test from 'node:test';

import { sessionRecordOf, until } from './durability.test-support.js';
import { NativeSessionManager } from './manager.js';
import type { NativeAdapterSession } from './types.js';

const acpFixture = `#!/usr/bin/env node
if (process.argv.includes('--version')) { console.log('grok-fixture 1'); process.exit(0); }
const fs = require('node:fs');
const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\\n');
const update = (u) => send({ method: 'session/update', params: { sessionId: 'acp-sess', update: u } });
const result = (id, value) => send({ id, result: value });
let activePrompt = null;
require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line);
  if (m.method === 'initialize') {
    return result(m.id, {
      protocolVersion: 1,
      agentCapabilities: { loadSession: true, promptCapabilities: { image: true } },
      authMethods: [{ id: 'cached_token' }],
    });
  }
  if (m.method === 'authenticate') return result(m.id, {});
  if (m.method === 'session/new') {
    return result(m.id, {
      sessionId: 'acp-sess',
      modes: { availableModes: [{ id: 'default' }] },
      configOptions: [{ id: 'model', currentValue: 'fixture-model', options: [{ value: 'fixture-model' }] }],
    });
  }
  if (m.method === 'session/prompt') {
    const text = m.params.prompt[0].text;
    fs.appendFileSync('prompts.log', text + '\\n');
    update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Working on: ' + text } });
    if (text === 'slow-turn') {
      activePrompt = m.id;
      return;
    }
    return result(m.id, { stopReason: 'end_turn' });
  }
  if (m.method === 'session/cancel') {
    fs.appendFileSync('cancels.log', 'cancel\\n');
    if (activePrompt !== null) {
      const id = activePrompt;
      activePrompt = null;
      return result(id, { stopReason: 'cancelled' });
    }
  }
});
`;

function setupAcpFixture() {
  const cwd = mkdtempSync(join(tmpdir(), 'native-interrupt-steer-'));
  const bin = join(cwd, 'grok');
  writeFileSync(bin, acpFixture);
  chmodSync(bin, 0o700);
  const oldPath = process.env.PATH;
  process.env.PATH = `${cwd}${delimiter}${oldPath ?? ''}`;
  return {
    cwd,
    root: join(cwd, 'state'),
    restore() {
      if (oldPath === undefined) delete process.env.PATH;
      else process.env.PATH = oldPath;
      rmSync(cwd, { recursive: true, force: true });
    },
  };
}

test('interrupt-backed steer queues ahead of ordinary queued messages, interrupts active turn, and replays idempotently', async () => {
  const fixture = setupAcpFixture();
  const manager = new NativeSessionManager(fixture.root);
  try {
    const session = await manager.create('owner', { runner: 'grok', cwd: fixture.cwd });
    // Capabilities remain truthful: native mid-turn steer is NOT advertised on ACP runners.
    assert.equal(session.capabilities.interrupt, true);
    assert.equal(session.capabilities.steer, undefined);

    await manager.send('owner', session.id, 'c-first', 'slow-turn');
    await until(() => manager.inspect('owner', session.id).state === 'running');

    // Queue an ordinary follow-up first.
    const ordinary = await manager.send('owner', session.id, 'c-ordinary', 'ordinary-followup');
    assert.equal(ordinary.queued, true);
    assert.equal(ordinary.steered, undefined);

    // Invalid attachment must fail BEFORE interrupting the active turn.
    await assert.rejects(
      manager.steer('owner', session.id, 'c-bad-attach', 'bad', [{ attachmentId: 'missing-id' }]),
      /attachment/i,
    );
    assert.equal(manager.inspect('owner', session.id).state, 'running');

    // Interrupt-backed steer queues with steered: true and interrupts the running turn.
    const steered = await manager.steer('owner', session.id, 'c-steer', 'urgent-steer');
    assert.equal(steered.commandId, 'c-steer');
    assert.equal(steered.steered, true);
    assert.equal(steered.queued, true);
    assert.equal(steered.state, 'pending');
    assert.equal(steered.submitted, false);
    assert.equal(steered.accepted, false);

    // Idempotent replay of the same commandId must return cleanly without double-interrupting.
    const replayed = await manager.steer('owner', session.id, 'c-steer', 'urgent-steer');
    assert.equal(replayed.commandId, 'c-steer');
    assert.equal(replayed.steered, true);

    // Wait for both steered and ordinary follow-up to complete.
    await until(() => {
      const page = manager.read('owner', session.id);
      const steerReceipt = page.commands.find((c) => c.commandId === 'c-steer');
      const ordinaryReceipt = page.commands.find((c) => c.commandId === 'c-ordinary');
      return (
        page.session.state === 'idle' &&
        steerReceipt?.state === 'completed' &&
        ordinaryReceipt?.state === 'completed'
      );
    });

    // Steered message drained ahead of the older ordinary queued follow-up, with only one cancel.
    const prompts = readFileSync(join(fixture.cwd, 'prompts.log'), 'utf8').trim().split('\n');
    assert.deepEqual(prompts, ['slow-turn', 'urgent-steer', 'ordinary-followup']);
    const cancels = readFileSync(join(fixture.cwd, 'cancels.log'), 'utf8').trim().split('\n');
    assert.equal(cancels.length, 1);

    const firstReceipt = manager
      .read('owner', session.id)
      .commands.find((c) => c.commandId === 'c-first');
    assert.equal(firstReceipt?.outcome, 'interrupted');
  } finally {
    for (const item of manager.list('owner')) await manager.close('owner', item.id);
    fixture.restore();
  }
});

test('interrupt-backed steer handles race when active turn finishes right before adapter.interrupt()', async () => {
  const fixture = setupAcpFixture();
  const manager = new NativeSessionManager(fixture.root);
  try {
    const session = await manager.create('owner', { runner: 'grok', cwd: fixture.cwd });
    await manager.send('owner', session.id, 'c-first', 'slow-turn');
    await until(() => manager.inspect('owner', session.id).state === 'running');

    // Simulate the race where the active turn transitions to idle just as adapter.interrupt() runs
    // and rejects with "No active native turn to interrupt".
    const record = sessionRecordOf(manager, session.id) as {
      adapter: NativeAdapterSession;
      info: { state: string };
    };
    const originalInterrupt = record.adapter.interrupt.bind(record.adapter);
    let intercepted = false;
    record.adapter.interrupt = async () => {
      intercepted = true;
      // Trigger normal cancel so the fixture finishes the active turn and transitions record to idle,
      // then reject as if interrupt raced with turn completion.
      await originalInterrupt();
      await until(() => record.info.state === 'idle');
      throw new Error('No active native turn to interrupt');
    };

    const result = await manager.steer('owner', session.id, 'c-race', 'race-steer');
    assert.equal(intercepted, true);
    assert.equal(result.commandId, 'c-race');
    assert.equal(result.steered, true);

    await until(() => {
      const page = manager.read('owner', session.id);
      const raceReceipt = page.commands.find((c) => c.commandId === 'c-race');
      return page.session.state === 'idle' && raceReceipt?.state === 'completed';
    });

    const prompts = readFileSync(join(fixture.cwd, 'prompts.log'), 'utf8').trim().split('\n');
    assert.deepEqual(prompts, ['slow-turn', 'race-steer']);
  } finally {
    for (const item of manager.list('owner')) await manager.close('owner', item.id);
    fixture.restore();
  }
});

test('interrupt-backed steer rolls back persisted queued command on non-race interrupt failure', async () => {
  const fixture = setupAcpFixture();
  const manager = new NativeSessionManager(fixture.root);
  try {
    const session = await manager.create('owner', {
      runner: 'grok',
      cwd: fixture.cwd,
      approvalMode: 'bypass',
    });
    await manager.send('owner', session.id, 'c-run', 'slow-turn');
    await until(() => manager.read('owner', session.id).session.state === 'running');

    const record = sessionRecordOf(manager, session.id) as { adapter: NativeAdapterSession };
    const adapter = record.adapter;
    adapter.interrupt = async () => {
      throw new Error('simulated interrupt transport failure');
    };

    await assert.rejects(
      () => manager.steer('owner', session.id, 'c-fail-steer', 'redirect'),
      /simulated interrupt transport failure/,
    );
    const page = manager.read('owner', session.id);
    const failed = page.commands.find((c) => c.commandId === 'c-fail-steer');
    assert.equal(failed?.queued, false);
    assert.equal(failed?.state, 'failed');
    assert.equal(failed?.submitted, false);
  } finally {
    for (const item of manager.list('owner')) await manager.close('owner', item.id);
    fixture.restore();
  }
});

// Claude stream-json fixture: after the first turn it wakes itself (as a background task
// notification or teammate message does) and runs a turn no host command started.
const claudeSelfStartFixture = `#!${process.execPath}
if (process.argv.includes('--version')) { console.log('2.1.322'); process.exit(0); }
const fs = require('node:fs');
const flag = process.argv.includes('--resume') ? '--resume' : '--session-id';
const session_id = process.argv[process.argv.indexOf(flag) + 1];
const send = (m) => process.stdout.write(JSON.stringify({ ...m, session_id }) + '\\n');
let selfTurnActive = false;
require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line);
  if (m.type === 'control_request') {
    send({ type: 'control_response', response: { request_id: m.request_id, subtype: 'success', response: {} } });
    // Claude reports an interrupted turn's result as success.
    if (m.request.subtype === 'interrupt' && selfTurnActive) {
      selfTurnActive = false;
      send({ type: 'result', subtype: 'success', is_error: false });
    }
    return;
  }
  if (m.type !== 'user') return;
  fs.appendFileSync('prompts.log', m.message.content + '\\n');
  send(m);
  send({ type: 'stream_event', event: { type: 'message_start', message: { id: 'host-' + Date.now() } } });
  send({ type: 'result', subtype: 'success', is_error: false });
  if (m.message.content !== 'start-background') return;
  setTimeout(() => {
    selfTurnActive = true;
    send({ type: 'stream_event', event: { type: 'message_start', message: { id: 'self-turn' } } });
    send({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Background task finished' } } });
  }, 20);
});
`;

test('interrupt-backed steer interrupts a self-started Claude turn and runs the steered message next', async (t) => {
  const cwd = mkdtempSync(join(tmpdir(), 'native-claude-self-steer-'));
  const executable = join(cwd, 'claude');
  writeFileSync(executable, claudeSelfStartFixture, { mode: 0o700 });
  const manager = new NativeSessionManager(join(cwd, 'state'));
  let sessionId = '';
  t.after(async () => {
    if (sessionId) await manager.close('owner', sessionId);
    rmSync(cwd, { recursive: true, force: true });
  });
  sessionId = (
    await manager.create('owner', { runner: 'claude', cwd }, undefined, undefined, executable)
  ).id;
  const events = () => manager.read('owner', sessionId, 0, 500).events;

  await manager.send('owner', sessionId, 'c-first', 'start-background');
  await until(
    () =>
      manager.inspect('owner', sessionId).state === 'running' &&
      events().some((event) => event.type === 'turn.started' && event.nativeId === 'self-turn'),
  );
  const selfStarted = events().find((event) => event.nativeId === 'self-turn');
  assert.equal(selfStarted?.commandId, undefined);

  const steered = await manager.steer('owner', sessionId, 'c-steer', 'steer-now');
  assert.equal(steered.steered, true);
  assert.equal(steered.queued, true);

  await until(
    () =>
      manager.inspect('owner', sessionId).state === 'idle' &&
      manager.read('owner', sessionId).commands.find((c) => c.commandId === 'c-steer')?.state ===
        'completed',
  );
  const completions = events().filter((event) => event.type === 'turn.completed');
  assert.deepEqual(
    completions.map((event) => [event.commandId, event.status]),
    [
      ['c-first', 'completed'],
      [undefined, 'interrupted'],
      ['c-steer', 'completed'],
    ],
  );
  assert.deepEqual(readFileSync(join(cwd, 'prompts.log'), 'utf8').trim().split('\n'), [
    'start-background',
    'steer-now',
  ]);
});
