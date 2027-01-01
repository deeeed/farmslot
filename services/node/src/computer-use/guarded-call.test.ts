import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';

import type { ComputerUseStopReason, ComputerUseTool } from '@farmslot/protocol';

import { callDriver } from './driver.js';
import { type CallSteps, guardedCall, type GuardedLease } from './guarded-call.js';

const window = { pid: 42, window_id: 7 };
const target = { kind: 'window', ...window };
const CALLS: Array<[ComputerUseTool, Record<string, unknown>]> = [
  ['get_window_state', window],
  ['click', { element_token: 't', target }],
  ['press_key', { key: '7', target }],
  ['launch_app', { bundle_id: 'com.example.app' }],
  ['kill_app', { pid: 42 }],
];

/** A driver socket that accepts everything, like cua-driver's reads on a locked Mac. */
async function setup(t: TestContext) {
  const directory = await mkdtemp(path.join(tmpdir(), 'guard-'));
  const socketPath = path.join(directory, 'driver.sock');
  const reached: string[] = [];
  const server = net.createServer((socket) =>
    socket.once('data', (data) => {
      reached.push((JSON.parse(data.toString()) as { name: string }).name);
      socket.end(`${JSON.stringify({ ok: true, result: { structuredContent: {} } })}\n`);
    }),
  );
  server.listen(socketPath);
  await once(server, 'listening');
  t.after(async () => {
    server.close();
    await rm(directory, { recursive: true, force: true });
  });
  const ended: ComputerUseStopReason[] = [];
  const lease: GuardedLease = {
    profile: { allowedTools: CALLS.map(([tool]) => tool) },
    focusCount: '1',
    evidence: { focusViolations: 0, teardown: 'active' },
  };
  const steps: CallSteps = {
    end(reason) {
      ended.push(reason);
      lease.evidence.teardown = { reason, clean: true };
      return (lease.ending = Promise.resolve(true));
    },
    async quit() {
      reached.push('kill_app');
      return { ok: true, result: {} };
    },
    send: (tool, args) => callDriver(socketPath, tool, args),
  };
  return { lease, steps, ended, reached };
}

const screen = (...locked: boolean[]) => ({
  consoleLocked: async () => (locked.length > 1 ? locked.shift() === true : locked[0]),
  focusChanges: async () => '1',
});
const code = (reply: { ok: boolean; code?: string }) => (reply.ok ? 'ok' : reply.code);

for (const [tool, args] of CALLS)
  test(`a locked Mac refuses ${tool}, ends the lease and never asks the driver`, async (t) => {
    const { lease, steps, ended, reached } = await setup(t);
    assert.equal(code(await guardedCall(lease, { tool, args }, steps, screen(false))), 'ok');
    assert.deepEqual(reached.splice(0), [tool], 'the same call goes through unlocked');

    const locked = screen(true);
    assert.equal(code(await guardedCall(lease, { tool, args }, steps, locked)), 'SCREEN_LOCKED');
    assert.deepEqual(ended, ['screen-locked']);
    // Unlocking does not bring the lease back.
    const later = await guardedCall(lease, { tool, args }, steps, screen(false));
    assert.equal(code(later), 'COMPUTER_USE_ENDED');
    assert.deepEqual(reached, []);
  });

test('an answer read while the Mac was being locked is withheld', async (t) => {
  const { lease, steps, ended, reached } = await setup(t);
  const call = { tool: 'get_window_state', args: window } as const;
  const reply = await guardedCall(lease, call, steps, screen(false, true));
  assert.equal(code(reply), 'SCREEN_LOCKED');
  assert.deepEqual([reached, ended], [['get_window_state'], ['screen-locked']]);
});
