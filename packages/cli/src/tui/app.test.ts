import assert from 'node:assert/strict';
import test from 'node:test';

import { render } from 'ink-testing-library';
import { createElement } from 'react';

import {
  type CopilotRuntimeSession,
  type EventFrame,
  Methods,
  type NativeSessionInfo,
} from '@farmslot/protocol';

import { runTuiShell } from '../commands/tui.js';
import type { GatewayConnection } from '../gateway-client.js';

import { App, type ChatLaunchRequest, type Surface } from './app.js';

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

function makeNativeSession(overrides: Partial<NativeSessionInfo> = {}): NativeSessionInfo {
  return {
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
    ...overrides,
  };
}

function makeStoppedCopilot(): CopilotRuntimeSession {
  return {
    runtimeId: 'gateway-copilot',
    status: 'stopped',
    runner: 'claude',
    model: 'claude-sonnet-4-6',
    autostart: false,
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
        copilot: 0,
        total: 0,
      },
      hosts: [],
      policy: {
        singleton: true,
        automaticCancellation: false,
        automaticDispatch: false,
        automaticFanOut: false,
      },
    },
    lastDelivery: {
      id: 'del-1',
      state: 'idle',
      requestedAt: '2026-12-03T00:00:00Z',
    },
    updatedAt: '2026-12-03T00:00:00Z',
    dangerousLaunch: {
      fingerprint: 'fp-1',
      typedPhrase: 'RUN DANGEROUS COPILOT',
      warning: 'Dangerous mode grants unrestricted tool execution.',
      checkout: '/dev/farmslot',
      branch: 'main',
      head: 'abc1234',
      dirtyFileCount: 0,
      runner: 'claude',
      model: 'claude-sonnet-4-6',
      safetyTier: 'dangerous',
    },
  };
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

test('App 8:chat pins Co-Pilot at top and hands off selected session or "n" new session cleanly via onLaunchChat', async () => {
  const session = makeNativeSession({ name: 'release-validation-lead' });
  const copilot = makeStoppedCopilot();
  const connection = fakeConnection({
    [Methods.NATIVE_SESSION_LIST]: { sessions: [session] },
    [Methods.NATIVE_SESSION_CATALOG]: { runners: [], contexts: [] },
    [Methods.COPILOT_STATUS]: { session: copilot },
  });

  // 1. Selecting a session via Enter hands off to pi-tui with Co-Pilot pinned first.
  const launched: ChatLaunchRequest[] = [];
  const first = render(
    createElement(App, {
      connection,
      gatewayUrl: 'ws://test:1',
      onLaunchChat: (req) => launched.push(req),
    }),
  );
  await waitForFrame(first.lastFrame, /demo-ff-1/u);
  first.stdin.write('8');
  const chatFrame = await waitForFrame(first.lastFrame, /release-validation-lead/u);
  assert.match(chatFrame, /\[copilot\]/u);
  assert.match(chatFrame, /copilot · stopped/u);
  assert.match(chatFrame, /n:new session/u);

  // Move down from pinned Co-Pilot to `release-validation-lead` and press Enter.
  first.stdin.write('\x1b[B');
  await new Promise((resolve) => setTimeout(resolve, 25));
  first.stdin.write('\r');
  await new Promise((resolve) => setTimeout(resolve, 25));

  assert.equal(launched.length, 1);
  assert.equal(launched[0]!.returnSurface, 'chat');
  assert.equal(launched[0]!.initialSession?.id, session.id);
  assert.equal(launched[0]!.copilot?.runtimeId, copilot.runtimeId);
  assert.equal(connection.closed, false);
  first.unmount();

  // 2. Pressing 'n' on 8:chat requests a new-session handoff.
  const launchedNew: ChatLaunchRequest[] = [];
  const second = render(
    createElement(App, {
      connection,
      gatewayUrl: 'ws://test:1',
      initialSurface: 'chat',
      onLaunchChat: (req) => launchedNew.push(req),
    }),
  );
  await waitForFrame(second.lastFrame, /release-validation-lead/u);
  second.stdin.write('n');
  await new Promise((resolve) => setTimeout(resolve, 25));

  assert.equal(launchedNew.length, 1);
  assert.equal(launchedNew[0]!.returnSurface, 'chat');
  assert.equal(launchedNew[0]!.initialCreateNew, true);
  assert.equal(connection.closed, false);
  second.unmount();
});

test('runTuiShell unmounts Ink, launches pi-tui chat, and remounts Ink on return surface after detach without closing connection', async () => {
  const session = makeNativeSession();
  const connection = fakeConnection();
  const lifecycle: string[] = [];
  const surfacesMounted: Surface[] = [];
  let mountCount = 0;

  await runTuiShell(connection, 'ws://test:1', {
    async renderApp({ initialSurface, onLaunchChat }) {
      mountCount += 1;
      surfacesMounted.push(initialSurface);
      lifecycle.push(`ink:mount:${initialSurface}`);
      if (mountCount === 1) {
        onLaunchChat({
          returnSurface: 'chat',
          initialSession: session,
          sessions: [session],
          slotBySessionKey: new Map(),
        });
      }
      lifecycle.push(`ink:unmount:${initialSurface}`);
    },
    async launchChat(opts) {
      lifecycle.push(`pi-tui:start:${opts.initialSession?.id ?? 'picker'}`);
      assert.equal(opts.gatewayUrl, 'ws://test:1');
      assert.equal(opts.connection, connection);
      lifecycle.push('pi-tui:detach');
      return { reason: 'detach' };
    },
  });

  assert.deepEqual(surfacesMounted, ['fleet', 'chat']);
  assert.deepEqual(lifecycle, [
    'ink:mount:fleet',
    'ink:unmount:fleet',
    `pi-tui:start:${session.id}`,
    'pi-tui:detach',
    'ink:mount:chat',
    'ink:unmount:chat',
  ]);
  assert.equal(connection.closed, false);
});

test('runTuiShell exits without remounting Ink when pi-tui exits due to SIGTERM', async () => {
  const session = makeNativeSession();
  const connection = fakeConnection();
  let mountCount = 0;

  await runTuiShell(connection, 'ws://test:1', {
    async renderApp({ onLaunchChat }) {
      mountCount += 1;
      onLaunchChat({
        returnSurface: 'chat',
        initialSession: session,
        sessions: [session],
        slotBySessionKey: new Map(),
      });
    },
    async launchChat() {
      return { reason: 'signal', signal: 'SIGTERM' };
    },
  });

  assert.equal(mountCount, 1);
});

test('runTuiShell preserves in-flight slot.prepare progress and running guard across chat handoffs', async () => {
  const session = makeNativeSession();
  const listeners = new Set<(event: EventFrame) => void>();
  let resolvePrepare!: () => void;
  const prepareDone = new Promise<void>((resolve) => {
    resolvePrepare = resolve;
  });
  const base = fakeConnection();
  const connection: GatewayConnection = {
    ...base,
    call: async <T>(method: string): Promise<T> => {
      if (method === 'slot.prepare') {
        await prepareDone;
        return { ok: true } as T;
      }
      return base.call<T>(method);
    },
    onEvent(handler) {
      listeners.add(handler);
      return () => {
        listeners.delete(handler);
      };
    },
  };

  let mountCount = 0;
  let observedStepsAfterRemount: Array<{ name: string; detail: string }> = [];
  let observedRunningAfterRemount = false;

  await runTuiShell(connection, 'ws://test:1', {
    async renderApp({ prepareTracker, onLaunchChat }) {
      mountCount += 1;
      if (mountCount === 1) {
        prepareTracker.start('demo-ff-1');
        onLaunchChat({
          returnSurface: 'prepare',
          initialSession: session,
          sessions: [session],
          slotBySessionKey: new Map(),
        });
      } else {
        const state = prepareTracker.getState();
        observedRunningAfterRemount = Boolean(state?.running);
        observedStepsAfterRemount = state?.steps ?? [];
        resolvePrepare();
      }
    },
    async launchChat() {
      // Emit a prepare step while Ink is unmounted and pi-tui owns the terminal.
      for (const fn of listeners) {
        fn({
          type: 'event',
          event: 'slot.prepare.step',
          payload: { slotId: 'demo-ff-1', name: 'git-sync', detail: 'fetched origin/main' },
        });
      }
      return { reason: 'detach' };
    },
  });

  assert.equal(mountCount, 2);
  assert.equal(observedRunningAfterRemount, true);
  assert.deepEqual(observedStepsAfterRemount, [
    { name: 'git-sync', detail: 'fetched origin/main' },
  ]);
});
