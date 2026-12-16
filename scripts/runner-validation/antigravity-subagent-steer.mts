// Live proof against the installed `agy acp`: while an Antigravity parent waits on an async
// subagent, a queued message and a steer join the running turn without `session/cancel`, the
// subagent keeps running and completes, and the turn ends once. Isolated state and repository.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  allEvents,
  testRepository,
} from '../../packages/agent-runtime/src/native/durability.test-support.js';
import { NativeSessionManager } from '../../packages/agent-runtime/src/native/manager.js';

const started = Date.now();
const elapsed = () => Date.now() - started;
const root = mkdtempSync(join(tmpdir(), 'agy-subagent-steer-'));
const { repo } = testRepository();

const manager = new NativeSessionManager(join(root, 'state'));
let id = '';
const events = (id: string) => allEvents(manager, id);
const until = async (what: string, check: () => boolean, timeoutMs = 150_000) => {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) {
      const trail = id ? events(id).map((e) => [e.type, e.commandId, e.text?.slice(0, 80)]) : [];
      throw new Error(`Timed out: ${what}\n${JSON.stringify(trail)}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return elapsed();
};
try {
  const session = await manager.create('owner', {
    runner: 'antigravity',
    cwd: repo,
    approvalMode: 'bypass',
  });
  id = session.id;
  assert.equal(session.capabilities.steer, true, 'Antigravity advertises native steer');
  const of = (type: string, commandId?: string) =>
    events(id).filter((e) => e.type === type && (!commandId || e.commandId === commandId));
  /** Tools the async child ran, scoped to it by agy's `<child>:call_` tool IDs. */
  const child = (type: string) =>
    of(type).filter((e) => typeof e.data?.subagentId === 'string' && e.data.name === 'run_command');
  const text = () =>
    events(id)
      .filter((e) => e.type === 'text.delta')
      .map((e) => e.text)
      .join('');

  await manager.send(
    'owner',
    id,
    'parent',
    'Start ONE async background subagent (invoke_subagent) whose only job is to run the shell ' +
      'command `sleep 45 && echo CHILD_DONE` and report its output. Do not run the sleep ' +
      'yourself. After launching it, wait for its result, then reply with PARENT_DONE plus the ' +
      'child output.',
  );
  const spawnedAt = await until('child command running', () => child('tool.started').length > 0);
  // Let the parent settle into waiting on its child, the state that used to park all input.
  await until('parent waiting', () => /wait/i.test(text()), 60_000);

  // An ordinary send while the turn runs is queued; the steer drains it into the same turn.
  const queued = await manager.send(
    'owner',
    id,
    'queued',
    'Queued note: include the word QUEUED_SEEN in your next reply.',
  );
  assert.equal(queued.queued, true);
  const steerAt = elapsed();
  const steer = await manager.steer(
    'owner',
    id,
    'steer',
    'Steer: reply with the word STEER_SEEN right now, keep waiting for the subagent, and do not cancel it.',
  );
  assert.equal(steer.steered, true, 'delivered as a native steer, not an interrupt');
  const merged = manager
    .read('owner', id)
    .commands.find((c) => c.commandId === 'queued')?.mergedIntoCommandId;
  assert.ok(merged, 'the queued message was drained into a steer');
  const acceptedAt = await until('steer taken', () => of('command.accepted', 'steer').length > 0);
  const seenAt = await until('steer answered', () => text().includes('STEER_SEEN'));
  assert.equal(of('turn.completed').length, 0, 'the steer joined the running turn');
  assert.equal(child('tool.completed').length, 0, 'the child command still runs');

  const endedAt = await until('turn completed', () => of('turn.completed').length > 0);
  const turns = of('turn.completed').map((e) => [e.commandId, e.status]);
  assert.deepEqual(turns, [['parent', 'completed']], 'one turn');
  const [childDone] = child('tool.completed');
  assert.equal(childDone?.tool?.status, 'completed', 'the child command ran to completion');
  // Both drained and steered messages were answered while the child still ran.
  const answeredBeforeChild = events(id)
    .filter((e) => e.type === 'text.delta' && e.sequence < childDone.sequence)
    .map((e) => e.text)
    .join('');
  assert.match(answeredBeforeChild, /STEER_SEEN/);
  assert.match(answeredBeforeChild, /QUEUED_SEEN/);
  assert.match(text(), /PARENT_DONE[\s\S]*CHILD_DONE/);
  const receipts = manager.read('owner', id).commands;
  for (const commandId of ['parent', 'steer', merged]) {
    const receipt = receipts.find((c) => c.commandId === commandId);
    assert.equal(receipt?.state, 'completed', `${commandId} settled with the turn`);
  }
  const ms = { spawnedAt, steerAt, acceptedAt, seenAt, endedAt };
  console.log(JSON.stringify({ pass: true, ...ms, steerTakenLatencyMs: acceptedAt - steerAt }));
} finally {
  if (id) await manager.close('owner', id);
  for (const path of [root, repo]) rmSync(path, { recursive: true, force: true });
}
