import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setImmediate as yieldIO } from 'node:timers/promises';

import { NativeSessionManager } from '@farmslot/agent-runtime/native/manager';
import { Methods } from '@farmslot/protocol';

import { readChatSession } from './chat.js';
import { renderReadTranscript } from './chat-format.js';

// A Claude stand-in whose first turn never ends and which never replays a later message.
const busyClaude = `#!${process.execPath}
if (process.argv.includes('--version')) { console.log('2.1.341'); process.exit(0); }
const session_id = process.argv[process.argv.indexOf('--session-id') + 1];
const send = (m) => process.stdout.write(JSON.stringify({ ...m, session_id }) + '\\n');
let started = false;
require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line);
  if (m.type === 'control_request')
    send({ type: 'control_response', response: { request_id: m.request_id, subtype: 'success', response: {} } });
  if (m.type !== 'user' || started) return;
  started = true;
  send({ ...m, isReplay: true });
  send({ type: 'stream_event', event: { type: 'message_start', message: { id: 'turn-1' } } });
});
`;

test('a steer the runner never replayed is still in chat read after its host crashes', async (t) => {
  const cwd = mkdtempSync(join(tmpdir(), 'chat-unconfirmed-'));
  const executable = join(cwd, 'claude');
  writeFileSync(executable, busyClaude, { mode: 0o700 });
  const live = new NativeSessionManager(join(cwd, 'state'));
  const { id } = await live.create(
    'owner',
    { runner: 'claude', cwd },
    undefined,
    undefined,
    executable,
  );
  t.after(async () => {
    await live.close('owner', id);
    rmSync(cwd, { recursive: true, force: true });
  });
  await live.send('owner', id, 'first', 'Run the suite');
  // A hang guard, not a timing assertion.
  const deadline = performance.now() + 30_000;
  for (;;) {
    const { events, session } = live.read('owner', id);
    if (events.some((event) => event.type === 'turn.started')) break;
    assert.ok(!['failed', 'closed'].includes(session.state), `Fixture ${session.state}`);
    assert.ok(performance.now() < deadline, 'Fixture never started its turn');
    await yieldIO();
  }
  await live.steer('owner', id, 'lane', 'Stop before the push');

  // What a crashed host leaves behind: the journals as they were, with no shutdown written.
  const crashed = join(cwd, 'crashed');
  cpSync(join(cwd, 'state'), crashed, {
    recursive: true,
    filter: (source) => source === join(cwd, 'state') || source.endsWith('.journal'),
  });
  assert.equal(readdirSync(crashed).length, 1);

  const read = (manager: NativeSessionManager) =>
    readChatSession(
      {
        async call<T>(method: string): Promise<T> {
          if (method === Methods.NATIVE_SESSION_LIST)
            return { sessions: manager.list('owner') } as T;
          if (method === Methods.NATIVE_SESSION_READ) return manager.read('owner', id, 0, 500) as T;
          throw new Error(`Unexpected RPC: ${method}`);
        },
      },
      id,
    );
  const waiting = await read(live);
  assert.deepEqual(
    waiting.unconfirmedMessages.map(({ commandId, text }) => [commandId, text]),
    [['lane', 'Stop before the push']],
  );
  const recovered = await read(new NativeSessionManager(crashed));
  assert.equal(recovered.session.status, 'failed');
  assert.deepEqual(recovered.unconfirmedMessages, waiting.unconfirmedMessages);
  assert.equal(recovered.turns.at(-1)?.userText, 'Run the suite');
  assert.match(
    renderReadTranscript(recovered),
    /You \(delivery unconfirmed, sent [^)]+\):.* Stop before the push/,
  );
});
