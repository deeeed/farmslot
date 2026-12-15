import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import test from 'node:test';

import {
  NATIVE_ATTACHMENT_MAX_COUNT,
  NATIVE_QUEUED_EDIT_MAX_BYTES,
  type NativeConversationUpdate,
} from '@farmslot/protocol';
import { NATIVE_QUEUED_TEXT_MAX_BYTES } from '@farmslot/protocol/native-session-models/queued-followups';

import type { SessionRecord } from './manager/types.js';
import { NativeConversationSubscription } from './conversation.js';
import {
  allEvents,
  sessionRecordOf,
  setup,
  testRepository,
  until,
} from './durability.test-support.js';
import { NativeSessionManager } from './manager.js';
import { NativeRequestRefused } from './process.js';

function isSessionRecord(value: unknown): value is SessionRecord {
  return (
    typeof value === 'object' &&
    value !== null &&
    'commands' in value &&
    'pendingRequests' in value &&
    'info' in value
  );
}

function requireSessionRecord(manager: NativeSessionManager, id: string): SessionRecord {
  const record = sessionRecordOf(manager, id);
  assert.ok(isSessionRecord(record), `Expected SessionRecord for session ${id}`);
  return record;
}

const TINY_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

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
    const blocks = m.params.prompt || [];
    const texts = blocks.filter(b => b.type === 'text');
    const hint = texts.find(b => b.annotations?.audience?.includes('assistant'));
    const text = texts.filter(b => b !== hint).map(b => b.text).join('');
    const imageCount = blocks.filter((b) => b.type === 'image').length;
    fs.appendFileSync('prompts.jsonl', JSON.stringify({ text, imageCount, hint:hint?.text }) + '\\n');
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
  const cwd = mkdtempSync(join(tmpdir(), 'native-queued-controls-'));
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

function stageTinyPng(manager: NativeSessionManager, sessionId: string, attachmentId: string) {
  const byteLength = Buffer.from(TINY_PNG_BASE64, 'base64').byteLength;
  return manager.uploadAttachment('owner', sessionId, {
    attachmentId,
    filename: `${attachmentId}.png`,
    mimeType: 'image/png',
    byteLength,
    chunkIndex: 0,
    chunkCount: 1,
    contentBase64: TINY_PNG_BASE64,
  });
}

test('editQueuedCommand updates text in place, preserves FIFO order and attachments, broadcasts delta, and rejects consumed/invalid edits', async () => {
  const fixture = setup();
  const { repo } = testRepository();
  const manager = new NativeSessionManager(fixture.root);
  let sessionId: string | undefined;
  let sub: NativeConversationSubscription | undefined;

  try {
    const session = await manager.create('owner', { runner: 'codex', cwd: repo });
    sessionId = session.id;
    const events = () => allEvents(manager, session.id);
    assert.equal(session.capabilities.editQueued, true);
    assert.equal(session.capabilities.steerAllQueued, true);

    const updates: NativeConversationUpdate[] = [];
    sub = new NativeConversationSubscription(
      manager.conversation('owner', session.id),
      undefined,
      (update) => updates.push(update),
    );
    sub.start();
    await manager.send('owner', session.id, 'first', 'first');
    await until(() => events().some((event) => event.type === 'turn.started'));

    stageTinyPng(manager, session.id, 'att-1');
    const q1 = await manager.send('owner', session.id, 'q-1', 'Original first queued', [
      { attachmentId: 'att-1' },
    ]);
    const q2 = await manager.send('owner', session.id, 'q-2', 'Second queued');
    assert.equal(q1.queued, true);
    assert.equal(q2.queued, true);

    // Reject blank and oversized text.
    assert.throws(
      () => manager.editQueuedCommand('owner', session.id, 'q-1', '   \n  '),
      (error: unknown) => (error as { code?: string }).code === 'INVALID_PARAMS',
    );
    assert.throws(
      () =>
        manager.editQueuedCommand(
          'owner',
          session.id,
          'q-1',
          'x'.repeat(NATIVE_QUEUED_EDIT_MAX_BYTES + 1),
        ),
      (error: unknown) => (error as { code?: string }).code === 'INVALID_PARAMS',
    );

    // Reject unknown and already-started commands.
    assert.throws(
      () => manager.editQueuedCommand('owner', session.id, 'unknown-cmd', 'Updated'),
      (error: unknown) =>
        (error as { code?: string }).code === 'NOT_FOUND' &&
        /already started or was removed/i.test((error as Error).message),
    );
    assert.throws(
      () => manager.editQueuedCommand('owner', session.id, 'first', 'Updated'),
      (error: unknown) =>
        (error as { code?: string }).code === 'ALREADY_CONSUMED' &&
        /already started or was removed/i.test((error as Error).message),
    );

    // Edit q-1 in place; verify bounded preview, attachment preservation, and FIFO order.
    const edited = manager.editQueuedCommand(
      'owner',
      session.id,
      'q-1',
      'Edited first queued message',
    );
    assert.equal(edited.commandId, 'q-1');
    assert.equal(edited.queued, true);
    assert.equal(edited.text, 'Edited first queued message');
    assert.equal(edited.attachmentCount, 1);

    // Live subscription broadcasts the edited receipt text.
    await until(() =>
      updates.some(
        (update) =>
          update.kind === 'delta' &&
          update.page.commands?.some(
            (receipt) =>
              receipt.commandId === 'q-1' && receipt.text === 'Edited first queued message',
          ),
      ),
    );

    // FIFO order preserved: q-1 remains ahead of q-2.
    const queuedOrder = manager
      .read('owner', session.id)
      .commands.filter((receipt) => receipt.queued)
      .map((receipt) => receipt.commandId);
    assert.deepEqual(queuedOrder, ['q-1', 'q-2']);

    // Editing to > 4 KiB still bounds the receipt preview at 4 KiB while storing full text.
    const largeUpdated = `${'Long line\n'.repeat(500)}END`;
    const editedLarge = manager.editQueuedCommand('owner', session.id, 'q-2', largeUpdated);
    assert.equal(editedLarge.textTruncated, true);
    assert.ok(Buffer.byteLength(editedLarge.text ?? '', 'utf8') <= NATIVE_QUEUED_TEXT_MAX_BYTES);

    // Cancelled command rejects subsequent edits.
    manager.cancelCommand('owner', session.id, 'q-2');
    assert.throws(
      () => manager.editQueuedCommand('owner', session.id, 'q-2', 'Too late'),
      (error: unknown) => (error as { code?: string }).code === 'ALREADY_CONSUMED',
    );
  } finally {
    sub?.stop();
    if (sessionId) await manager.close('owner', sessionId).catch(() => {});
    rmSync(repo, { recursive: true, force: true });
    fixture.restore();
  }
});

test('steerAllQueued coalesces queued prompts and attachments in FIFO order, honors commandIds snapshot, and handles empty queue', async () => {
  const fixture = setupAcpFixture();
  const manager = new NativeSessionManager(fixture.root);
  try {
    const session = await manager.create('owner', { runner: 'grok', cwd: fixture.cwd });

    // Empty queue is a clean no-op without interrupting.
    const empty = await manager.steerAllQueued('owner', session.id);
    assert.deepEqual(empty, { steered: false, count: 0, mergedCommandIds: [] });

    await manager.send('owner', session.id, 'c-slow', 'slow-turn');
    await until(() => manager.inspect('owner', session.id).state === 'running');

    stageTinyPng(manager, session.id, 'att-a');
    stageTinyPng(manager, session.id, 'att-b');

    await manager.send('owner', session.id, 'q-1', 'First follow-up', [{ attachmentId: 'att-a' }]);
    await manager.send('owner', session.id, 'q-2', 'Second follow-up', [{ attachmentId: 'att-b' }]);
    await manager.send('owner', session.id, 'q-3', 'Arrived concurrently');

    // Coalesce only the snapshot ['q-1', 'q-2'] — q-3 must stay queued behind the combined turn.
    const steered = await manager.steerAllQueued('owner', session.id, ['q-1', 'q-2']);
    assert.equal(steered.steered, true);
    assert.equal(steered.count, 2);
    assert.deepEqual(steered.mergedCommandIds, ['q-1', 'q-2']);
    assert.ok(steered.commandId);

    const readAfter = manager.read('owner', session.id);
    const r1 = readAfter.commands.find((c) => c.commandId === 'q-1');
    const r2 = readAfter.commands.find((c) => c.commandId === 'q-2');
    const r3 = readAfter.commands.find((c) => c.commandId === 'q-3');
    assert.equal(r1?.outcome, 'cancelled');
    assert.equal(r1?.mergedIntoCommandId, steered.commandId);
    assert.equal(r2?.outcome, 'cancelled');
    assert.equal(r2?.mergedIntoCommandId, steered.commandId);
    assert.equal(r3?.queued, true);

    await until(() => manager.inspect('owner', session.id).state === 'idle');
    const prompts = readFileSync(join(fixture.cwd, 'prompts.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { text: string; imageCount: number; hint?: string });

    assert.equal(prompts[0]?.text, 'slow-turn');
    assert.match(prompts[0]?.hint ?? '', /farmslot-session/);
    assert.equal(prompts[1]?.hint, undefined);
    assert.equal(prompts[1]?.text, 'First follow-up\n\n---\n\nSecond follow-up');
    assert.equal(prompts[1]?.imageCount, 2);
    assert.equal(prompts[2]?.text, 'Arrived concurrently');
  } finally {
    await manager.close('owner', (manager.list('owner')[0] ?? { id: '' }).id).catch(() => {});
    fixture.restore();
  }
});

test('steerAllQueued rejects attachment cap overflow and rolls back if interrupt fails', async () => {
  const fixture = setupAcpFixture();
  const manager = new NativeSessionManager(fixture.root);
  try {
    const session = await manager.create('owner', { runner: 'grok', cwd: fixture.cwd });
    await manager.send('owner', session.id, 'c-slow', 'slow-turn');
    await until(() => manager.inspect('owner', session.id).state === 'running');

    // Stage more than NATIVE_ATTACHMENT_MAX_COUNT attachments split across two queued messages.
    const half = Math.ceil((NATIVE_ATTACHMENT_MAX_COUNT + 1) / 2);
    const batch1 = Array.from({ length: half }, (_, i) => {
      const id = `cap-a-${i}`;
      stageTinyPng(manager, session.id, id);
      return { attachmentId: id };
    });
    const batch2 = Array.from({ length: NATIVE_ATTACHMENT_MAX_COUNT + 1 - half }, (_, i) => {
      const id = `cap-b-${i}`;
      stageTinyPng(manager, session.id, id);
      return { attachmentId: id };
    });

    await manager.send('owner', session.id, 'q-cap-1', 'Batch 1', batch1);
    await manager.send('owner', session.id, 'q-cap-2', 'Batch 2', batch2);

    await assert.rejects(
      manager.steerAllQueued('owner', session.id),
      (error: unknown) =>
        (error as { code?: string }).code === 'INVALID_PARAMS' &&
        /exceed the limit/i.test((error as Error).message),
    );
    // Both queued messages must remain intact after cap rejection.
    const stillQueued = manager
      .read('owner', session.id)
      .commands.filter((c) => c.queued)
      .map((c) => c.commandId);
    assert.deepEqual(stillQueued, ['q-cap-1', 'q-cap-2']);

    // Cancel batch 2 so count is valid, then inject an interrupt failure to verify rollback.
    manager.cancelCommand('owner', session.id, 'q-cap-2');
    const record = requireSessionRecord(manager, session.id);
    const originalInterrupt = record.adapter!.interrupt.bind(record.adapter);
    record.adapter!.interrupt = async () => {
      throw new Error('simulated interrupt refusal');
    };
    await assert.rejects(
      manager.steerAllQueued('owner', session.id),
      /simulated interrupt refusal/,
    );
    const restored = manager
      .read('owner', session.id)
      .commands.find((c) => c.commandId === 'q-cap-1');
    assert.equal(restored?.queued, true);
    assert.equal(restored?.outcome, undefined);
    assert.equal(restored?.mergedIntoCommandId, undefined);
    record.adapter!.interrupt = originalInterrupt;
  } finally {
    await manager.close('owner', (manager.list('owner')[0] ?? { id: '' }).id).catch(() => {});
    fixture.restore();
  }
});

test('steerAllQueued restores queued messages on native-steer refusal, enforces busy preconditions, and editQueued rejects steered entries', async () => {
  const fixture = setupAcpFixture();
  const manager = new NativeSessionManager(fixture.root);
  try {
    const session = await manager.create('owner', { runner: 'grok', cwd: fixture.cwd });
    await manager.send('owner', session.id, 'c-slow', 'slow-turn');
    await until(() => manager.inspect('owner', session.id).state === 'running');

    await manager.send('owner', session.id, 'q-1', 'First prompt');
    await manager.send('owner', session.id, 'q-2', 'Second prompt');

    const record = requireSessionRecord(manager, session.id);

    // Precondition M1: pending runner request rejects with NATIVE_SESSION_BUSY before mutating queue.
    record.pendingRequests.set('req-1', {
      sessionId: session.id,
      sequence: 99,
      generation: session.generation,
      at: new Date().toISOString(),
      type: 'approval.requested',
      request: { id: 'req-1', title: 'Approve tool' },
    });
    await assert.rejects(
      manager.steerAllQueued('owner', session.id),
      (error: unknown) => (error as { code?: string }).code === 'NATIVE_SESSION_BUSY',
    );
    assert.deepEqual(
      manager
        .read('owner', session.id)
        .commands.filter((c) => c.queued)
        .map((c) => c.commandId),
      ['q-1', 'q-2'],
    );
    record.pendingRequests.delete('req-1');

    // H1: Native mid-turn steer refusal (`NativeRequestRefused`) restores all original queued messages.
    record.info.capabilities.steer = true;
    record.adapter!.steer = async () => {
      throw new NativeRequestRefused('turn already ended');
    };
    await assert.rejects(
      manager.steerAllQueued('owner', session.id),
      /refused the steered message; queued messages were preserved/i,
    );
    const restoredAfterRefusal = manager.read('owner', session.id).commands.filter((c) => c.queued);
    assert.deepEqual(
      restoredAfterRefusal.map((c) => ({ id: c.commandId, text: c.text })),
      [
        { id: 'q-1', text: 'First prompt' },
        { id: 'q-2', text: 'Second prompt' },
      ],
    );

    // L3: Editing or steering-all while a `steered: true` queued command is already interrupting is rejected.
    const q1 = record.commands.get('q-1')!;
    q1.steered = true;
    assert.throws(
      () => manager.editQueuedCommand('owner', session.id, 'q-1', 'Cannot edit steered'),
      (error: unknown) => (error as { code?: string }).code === 'ALREADY_CONSUMED',
    );
    await assert.rejects(
      manager.steerAllQueued('owner', session.id),
      (error: unknown) => (error as { code?: string }).code === 'NATIVE_SESSION_BUSY',
    );
    delete q1.steered;

    // Refusal race when the active turn ends right before adapter.steer() refuses:
    // restored messages must automatically drain once idle rather than sitting stranded.
    const originalInterrupt = record.adapter!.interrupt.bind(record.adapter);
    record.adapter!.steer = async () => {
      await originalInterrupt();
      await until(() => manager.inspect('owner', session.id).state === 'idle');
      throw new NativeRequestRefused('turn already ended');
    };
    await assert.rejects(
      manager.steerAllQueued('owner', session.id),
      /refused the steered message; queued messages were preserved/i,
    );
    await until(() => {
      const lines = readFileSync(join(fixture.cwd, 'prompts.jsonl'), 'utf8').trim().split('\n');
      return lines.length >= 3 && manager.inspect('owner', session.id).state === 'idle';
    });
    const drainedPrompts = readFileSync(join(fixture.cwd, 'prompts.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((line) => (JSON.parse(line) as { text: string }).text);
    assert.deepEqual(drainedPrompts, ['slow-turn', 'First prompt', 'Second prompt']);
  } finally {
    await manager.close('owner', (manager.list('owner')[0] ?? { id: '' }).id).catch(() => {});
    fixture.restore();
  }
});
