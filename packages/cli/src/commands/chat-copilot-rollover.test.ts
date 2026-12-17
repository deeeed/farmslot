import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setImmediate as yieldIO } from 'node:timers/promises';

import { NativeSessionManager } from '@farmslot/agent-runtime/native/manager';
import {
  type CopilotRuntimeSession,
  Methods,
  type NativeSessionSendParams,
} from '@farmslot/protocol';

import type { GatewayClient } from '../gateway-client.js';

import { sendChatMessage } from './chat.js';

// A runner stand-in whose first turn never ends; it records every prompt it receives.
const busyRunner = (promptLog: string) => `#!${process.execPath}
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
  require('node:fs').appendFileSync(${JSON.stringify(promptLog)}, session_id + ' ' + JSON.stringify(m.message) + '\\n');
  send({ ...m, isReplay: true });
  send({ type: 'stream_event', event: { type: 'message_start', message: { id: 'turn-1' } } });
});
`;

function copilotOn(sessionId: string, executionNodeId: string): CopilotRuntimeSession {
  return {
    runtimeId: 'gateway-copilot',
    status: 'running',
    nativeSession: { sessionId, executionNodeId },
    runner: 'pi',
    model: 'example/model',
    autostart: true,
    safetyTier: 'sandboxed',
    checkout: {
      path: '/dev/farmslot',
      branch: 'main',
      head: 'abc1234',
      dirtyFileCount: 0,
      dirtyPaths: [],
    },
    workload: {
      severity: 'normal',
      totals: {
        implementation: 0,
        review: 0,
        reviewRework: 0,
        ciFix: 0,
        fullQa: 0,
        recipe: 0,
        prepare: 0,
        devServer: 0,
        copilot: 1,
        total: 1,
      },
      hosts: [],
      policy: {
        singleton: true,
        automaticCancellation: false,
        automaticDispatch: false,
        automaticFanOut: false,
      },
    },
    lastDelivery: { id: 'del-1', state: 'idle', requestedAt: '2026-12-17T00:00:00Z' },
    updatedAt: '2026-12-17T00:00:00Z',
    dangerousLaunch: {
      fingerprint: 'fp-1',
      typedPhrase: 'RUN DANGEROUS COPILOT',
      warning: 'Dangerous mode grants unrestricted tool execution.',
      checkout: '/dev/farmslot',
      branch: 'main',
      head: 'abc1234',
      dirtyFileCount: 0,
      runner: 'pi',
      model: 'example/model',
      safetyTier: 'dangerous',
    },
  };
}

test('worker callback `chat send copilot --queue` reaches the live Co-Pilot across a session rollover', async (t) => {
  const cwd = mkdtempSync(join(tmpdir(), 'chat-copilot-rollover-'));
  const executable = join(cwd, 'claude');
  const promptLog = join(cwd, 'prompts.log');
  writeFileSync(executable, busyRunner(promptLog), { mode: 0o700 });
  const manager = new NativeSessionManager(join(cwd, 'state'));
  const create = () =>
    manager.create('owner', { runner: 'claude', cwd }, undefined, undefined, executable);
  const old = await create();
  t.after(async () => {
    for (const item of manager.list('owner')) await manager.close('owner', item.id);
    rmSync(cwd, { recursive: true, force: true });
  });
  // The predecessor is mid-turn, so a callback must queue instead of steering into it.
  await manager.send('owner', old.id, 'busy', 'Long running turn');
  const deadline = performance.now() + 30_000; // A hang guard, not a timing assertion.
  while (!manager.read('owner', old.id).events.some((event) => event.type === 'turn.started')) {
    assert.ok(performance.now() < deadline, 'Fixture never started its turn');
    await yieldIO();
  }

  let copilot = copilotOn(old.id, old.executionNodeId);
  const client: Pick<GatewayClient, 'call' | 'connect'> = {
    async call<T>(method: string, params?: unknown): Promise<T> {
      if (method === Methods.COPILOT_STATUS) return { session: copilot } as T;
      if (method === Methods.NATIVE_SESSION_LIST) return { sessions: manager.list('owner') } as T;
      if (method === Methods.NATIVE_SESSION_CATALOG) return { runners: [], contexts: [] } as T;
      if (method === Methods.NATIVE_SESSION_SEND) {
        const send = params as NativeSessionSendParams;
        assert.equal(send.delivery, undefined, '--queue never steers');
        return (await manager.send('owner', send.sessionId, send.commandId, send.text)) as T;
      }
      throw new Error(`Unexpected RPC: ${method}`);
    },
    connect: async () => {
      throw new Error('unused');
    },
  };

  const before = await sendChatMessage(client, 'copilot', 'worker A done', { queue: true });
  assert.equal(before.session.id, old.id);
  assert.deepEqual(
    [before.receipt.queued, before.receipt.state, before.receipt.submitted],
    [true, 'pending', false],
  );
  const queued = manager
    .read('owner', old.id)
    .commands.find((c) => c.commandId === before.commandId);
  assert.equal(queued?.text, 'worker A done');

  // Rollover: the predecessor closes and the gateway points Co-Pilot at a fresh session.
  await manager.close('owner', old.id);
  const successor = await create();
  copilot = copilotOn(successor.id, successor.executionNodeId);

  const after = await sendChatMessage(client, 'copilot', 'worker B done', { queue: true });
  assert.equal(after.session.id, successor.id);
  assert.equal(after.session.isCopilot, true);
  assert.equal(after.receipt.submitted, true);
  while (
    !manager
      .read('owner', successor.id)
      .events.some(
        (event) => event.type === 'command.submitted' && event.commandId === after.commandId,
      )
  ) {
    assert.ok(performance.now() < deadline, 'Successor never recorded the callback');
    await yieldIO();
  }
  // The predecessor's runner only ever saw its own turn; the successor's runner got the callback.
  const prompts = () => readFileSync(promptLog, 'utf8').trim().split('\n');
  while (prompts().length < 2) {
    assert.ok(performance.now() < deadline, 'Successor runner never received the callback');
    await yieldIO();
  }
  assert.equal(prompts().length, 2);
  assert.doesNotMatch(prompts()[0]!, /worker/);
  assert.match(prompts()[1]!, /worker B done/);
});
