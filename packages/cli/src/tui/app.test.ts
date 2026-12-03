import assert from 'node:assert/strict';
import test from 'node:test';

import { render } from 'ink-testing-library';
import { createElement } from 'react';

import { type EventFrame, Methods, type NativeSessionInfo } from '@farmslot/protocol';

import type { GatewayConnection } from '../gateway-client.js';

import { App } from './app.js';

function fakeConnection(
  extraResponses: Record<string, unknown> = {},
): GatewayConnection & { closed: boolean } {
  const responses: Record<string, unknown> = {
    ...extraResponses,
    'fleet.status': {
      fleet: {
        checkedAt: '2026-07-13T00:00:00Z',
        stale: false,
        summary: { total: 1, ready: 1, busy: 0, held: 0, manual: 0, disabled: 0, blocked: 0 },
        slots: [
          {
            slot: 'demo-ff-1',
            machine: 'demo',
            lifecycle: 'ready',
            agent: 'idle',
            branch: 'main',
            dispatchable: true,
            taskId: null,
          },
        ],
      },
    },
    'backlog.list': {
      items: [
        {
          id: 'item-1',
          sourceRef: 'MANUAL-000001',
          status: 'ready',
          priority: 1,
          project: 'demo',
          title: 'demo item',
        },
      ],
    },
    'run.list': { runs: [] },
    'roadmap.list': { items: [] },
    'decision.list': { decisions: [] },
  };
  const connection = {
    closed: false,
    call<T>(method: string): Promise<T> {
      const payload = responses[method];
      if (!payload) throw new Error(`Unexpected method in test: ${method}`);
      return Promise.resolve(payload as T);
    },
    onEvent(_handler: (event: EventFrame) => void): () => void {
      return () => {};
    },
    onClose(_handler: () => void): () => void {
      return () => {};
    },
    close(): void {
      connection.closed = true;
    },
  };
  return connection;
}

async function waitForFrame(
  lastFrame: () => string | undefined,
  pattern: RegExp,
  attempts = 40,
): Promise<string> {
  for (let i = 0; i < attempts; i++) {
    const frame = lastFrame() ?? '';
    if (pattern.test(frame)) return frame;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return lastFrame() ?? '';
}

test('App renders the fleet surface from gateway data', async () => {
  const connection = fakeConnection();
  const { lastFrame, unmount } = render(
    createElement(App, { connection, gatewayUrl: 'ws://test:1' }),
  );
  const frame = await waitForFrame(lastFrame, /demo-ff-1/u);
  // Ink wraps the dense header; brand + tabs may split across lines.
  assert.match(frame, /farmslot/u);
  assert.match(frame, /1:fleet/u);
  assert.match(frame, /4:map/u);
  assert.match(frame, /5:decide/u);
  assert.match(frame, /demo-ff-1/u);
  unmount();
});

test('App switches to the backlog surface on "2"', async () => {
  const connection = fakeConnection();
  const { lastFrame, stdin, unmount } = render(
    createElement(App, { connection, gatewayUrl: 'ws://test:1' }),
  );
  await waitForFrame(lastFrame, /demo-ff-1/u);
  stdin.write('2');
  const frame = await waitForFrame(lastFrame, /MANUAL-000001/u);
  assert.match(frame, /MANUAL-000001/u);
  unmount();
});

test('App attaches embedded ChatApp from 8:chat and returns to tui on Ctrl+C without closing connection', async () => {
  const session: NativeSessionInfo = {
    id: '11111111-1111-4111-8111-111111111111',
    name: 'lead',
    generation: 'g1',
    hostPid: 1,
    runner: 'claude',
    nativeSessionId: 'ns-1',
    ownerPrincipalId: 'arthur',
    executionNodeId: 'local',
    accountContextId: 'native-local:arthur',
    cwd: '/dev/farmslot',
    executable: 'claude',
    version: '1.0.0',
    mode: 'default',
    accountMode: 'native',
    state: 'idle',
    capabilities: {
      modes: ['default'],
      streaming: true,
      tools: true,
      approvals: true,
      questions: true,
      interrupt: true,
      resume: true,
    },
  };
  const connection = fakeConnection({
    [Methods.NATIVE_SESSION_LIST]: { sessions: [session] },
    [Methods.NATIVE_SESSION_CATALOG]: { runners: [], contexts: [] },
    [Methods.NATIVE_SESSION_SUBSCRIBE]: {
      subscriptionId: 'sub-1',
      kind: 'reset',
      cursor: {
        executionNodeId: 'local',
        hostGeneration: 'h1',
        sessionId: session.id,
        generation: session.generation,
        sequence: 0,
      },
      snapshot: {
        session,
        events: [],
        cursor: 0,
        hasMore: false,
        commands: [],
        pendingRequests: [],
        historyBefore: 0,
        truncated: false,
      },
    },
    [Methods.NATIVE_SESSION_UNSUBSCRIBE]: { ok: true },
  });
  const { lastFrame, stdin, unmount } = render(
    createElement(App, { connection, gatewayUrl: 'ws://test:1' }),
  );
  await waitForFrame(lastFrame, /demo-ff-1/u);
  stdin.write('8');
  await waitForFrame(lastFrame, /lead/u);
  stdin.write('\r');
  await waitForFrame(lastFrame, /Ctrl\+O:mode/u);
  // Ctrl+C detaches from embedded chat back to farmslot tui without closing connection.
  stdin.write('\x03');
  const backFrame = await waitForFrame(lastFrame, /8:chat/u);
  assert.match(backFrame, /8:chat/u);
  assert.equal(connection.closed, false);
  unmount();
});
