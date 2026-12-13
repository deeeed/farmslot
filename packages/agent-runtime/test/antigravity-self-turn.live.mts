import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import { NativeSessionManager } from '../src/native/manager.js';

// Manual proof with the installed, signed-in `agy`: a daemon schedule fires every minute in a
// bypass session, whose tools must run without anyone there. Takes about three minutes.
//   node --import tsx packages/agent-runtime/test/antigravity-self-turn.live.mts [model]
const model = process.argv[2] ?? 'gemini-4-neon-low';
const root = mkdtempSync(join(tmpdir(), 'agy-self-turn-state-'));
const cwd = mkdtempSync(join(tmpdir(), 'agy-self-turn-'));
const manager = new NativeSessionManager(root);
const owner = 'live';
const sessionId = randomUUID();
const events = () => manager.read(owner, sessionId, 0, 200).events;
const own = (type: string) =>
  events().filter((event) => event.type === type && event.turnId && !event.commandId);
const state = () => manager.read(owner, sessionId).session.state;
const fired = () => {
  const path = join(cwd, 'fired.txt');
  return existsSync(path) ? readFileSync(path, 'utf8').trim().split('\n').length : 0;
};
const until = async (what: string, predicate: () => boolean, seconds = 150) => {
  const deadline = Date.now() + seconds * 1000;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`Timed out: ${what}`);
    await delay(100);
  }
  console.log(`${new Date().toISOString()} ${what}`);
};

try {
  await manager.ensure(owner, {
    sessionId,
    runner: 'antigravity',
    cwd,
    mode: 'default',
    approvalMode: 'bypass',
    model,
  });
  await manager.send(
    owner,
    sessionId,
    'schedule',
    `Use your schedule tool to create a recurring cron job with the cron expression "* * * * *" (every minute) and IsDaemon set to true. Its prompt must be: "Run the shell command: sleep 8; echo fired >> ${cwd}/fired.txt and then reply DONE." Then end your turn right away, without waiting and without running that command yourself.`,
  );
  await until('the prompt turn ended', () =>
    events().some((event) => event.type === 'turn.completed' && event.commandId === 'schedule'),
  );
  await until('the schedule started a turn', () => own('turn.started').length === 1);
  assert.equal(state(), 'running');
  await until('that turn ended', () => own('turn.completed').length === 1, 60);
  assert.equal(fired(), 1);
  assert.equal(state(), 'idle');
  assert.equal(own('approval.requested').length, 0);
  assert.ok(own('approval.resolved').length > 0);
  assert.ok(own('approval.resolved').every((event) => event.data?.automatic === true));

  await until('the next firing started a turn', () => own('turn.started').length === 2);
  const receipt = await manager.send(owner, sessionId, 'during', 'Reply with OK only.');
  assert.equal(receipt.queued, true);
  await until('a message sent during it was answered', () =>
    events().some((event) => event.type === 'turn.completed' && event.commandId === 'during'),
  );
  assert.equal(fired(), 2);
  const ended = events().filter((event) => event.type === 'turn.completed');
  assert.deepEqual(
    ended.map((event) => [event.commandId, event.status]),
    [
      ['schedule', 'completed'],
      [undefined, 'completed'],
      [undefined, 'completed'],
      ['during', 'completed'],
    ],
  );
  const reply = events()
    .filter((event) => event.type === 'text.delta' && event.commandId === 'during')
    .map((event) => event.text)
    .join('');
  assert.match(reply, /^\s*OK\b/);
  const order = events()
    .filter((event) => event.type === 'turn.started' || event.type === 'turn.completed')
    .map(
      (event) => `${event.at} ${event.type} ${event.commandId ?? '(own)'} ${event.status ?? ''}`,
    );
  console.log(order.join('\n'));
  console.log('PASS');
} finally {
  await manager.close(owner, sessionId);
  rmSync(root, { recursive: true, force: true });
  rmSync(cwd, { recursive: true, force: true });
}
