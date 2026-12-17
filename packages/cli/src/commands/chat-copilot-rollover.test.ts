import assert from 'node:assert/strict';
import test from 'node:test';

import {
  type CopilotRuntimeSession,
  Methods,
  type NativeSessionInfo,
  type NativeSessionSendParams,
} from '@farmslot/protocol';

import type { GatewayClient } from '../gateway-client.js';

import { sendChatMessage } from './chat.js';

const OLD_ID = 'cccccccc-0000-4000-8000-00000000000a';
const NEW_ID = 'cccccccc-0000-4000-8000-00000000000b';

function nativeSession(id: string, state: NativeSessionInfo['state']): NativeSessionInfo {
  return {
    id,
    generation: `gen-${id.slice(-1)}`,
    hostPid: 100,
    runner: 'pi',
    nativeSessionId: `ns-${id}`,
    ownerPrincipalId: 'operator',
    executionNodeId: 'node-b',
    accountContextId: 'native-local:operator',
    cwd: '/dev/farmslot',
    executable: 'pi',
    version: '1.0.0',
    mode: 'default',
    accountMode: 'native',
    state,
    capabilities: {
      modes: ['default'],
      streaming: true,
      tools: true,
      approvals: true,
      questions: true,
      interrupt: true,
      resume: true,
      steer: true,
    },
  };
}

function copilotOn(sessionId: string): CopilotRuntimeSession {
  return {
    runtimeId: 'gateway-copilot',
    status: 'running',
    nativeSession: { sessionId, executionNodeId: 'node-b' },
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

test('worker callback `chat send copilot --queue` follows the live Co-Pilot across a session rollover', async () => {
  // Gateway state before and after a rollover: the old session is closed, a new one is live,
  // and a decoy standalone session is literally named `copilot`.
  let copilot = copilotOn(OLD_ID);
  let sessions = [nativeSession(OLD_ID, 'running')];
  const decoy = {
    ...nativeSession('dddddddd-0000-4000-8000-000000000001', 'idle'),
    name: 'copilot',
  };
  const sends: NativeSessionSendParams[] = [];
  const client: Pick<GatewayClient, 'call' | 'connect'> = {
    call: async <T>(method: string, params?: unknown): Promise<T> => {
      if (method === Methods.COPILOT_STATUS) return { session: copilot } as T;
      if (method === Methods.NATIVE_SESSION_LIST) return { sessions: [...sessions, decoy] } as T;
      if (method === Methods.NATIVE_SESSION_CATALOG) return { runners: [], contexts: [] } as T;
      if (method === Methods.NATIVE_SESSION_SEND) {
        const send = params as NativeSessionSendParams;
        sends.push(send);
        return { commandId: send.commandId, submitted: true, queued: true, state: 'queued' } as T;
      }
      throw new Error(`Unexpected RPC: ${method}`);
    },
    connect: async () => {
      throw new Error('unused');
    },
  };

  const before = await sendChatMessage(client, 'copilot', 'worker A done', { queue: true });
  assert.equal(before.session.id, OLD_ID);
  assert.equal(sends[0]?.sessionId, OLD_ID);
  assert.equal(sends[0]?.executionNodeId, 'node-b');
  // --queue never steers into a busy Co-Pilot turn.
  assert.equal(sends[0]?.delivery, undefined);

  copilot = copilotOn(NEW_ID);
  sessions = [nativeSession(OLD_ID, 'closed'), nativeSession(NEW_ID, 'idle')];

  const after = await sendChatMessage(client, 'copilot', 'worker B done', { queue: true });
  assert.equal(after.session.id, NEW_ID);
  assert.equal(after.session.isCopilot, true);
  assert.equal(sends[1]?.sessionId, NEW_ID);
  assert.equal(sends[1]?.delivery, undefined);
  assert.ok(!sends.some((send) => send.sessionId === decoy.id), 'never routes to the decoy');
});
