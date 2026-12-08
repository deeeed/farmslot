import assert from 'node:assert/strict';
import { mock, test } from 'node:test';

import { Methods, type NativeSessionInfo, type SlotStatus } from '@farmslot/protocol';

import { litText } from '../../../testing/lit-text.js';
import type { NativeSessionCommand } from '../native-workspace.js';

import type { ManualSlotCloseHost } from './native-session-manual-slot-close.js';

mock.module('../../../gateway-client.js', { namedExports: { gateway: {} } });
mock.module('../../../state.js', { namedExports: { getState: () => ({ fleet: { slots: [] } }) } });

const {
  cancelManualSlotClose,
  confirmCloseAndRelease,
  confirmCloseDelegateRelease,
  confirmCloseKeepHeld,
  findManualReservedSlotForSession,
  renderManualSlotCloseDialog,
  renderManualSlotHoldingPill,
  requestCloseNativeSession,
} = await import('./native-session-manual-slot-close.js');

function makeSession(overrides: Partial<NativeSessionInfo> = {}): NativeSessionInfo {
  return {
    id: 'sess-manual-1',
    executionNodeId: 'local',
    runner: 'claude',
    cwd: '/tmp/slot-1',
    state: 'idle',
    generation: 1,
    createdAt: '2026-12-07T09:00:00.000Z',
    updatedAt: '2026-12-07T09:00:00.000Z',
    capabilities: {
      modes: ['default', 'plan'],
      streaming: true,
      tools: true,
      approvals: true,
      questions: true,
      interrupt: true,
      resume: true,
    },
    ...overrides,
  } as NativeSessionInfo;
}

function makeReservedSlot(overrides: Partial<SlotStatus> = {}): SlotStatus {
  return {
    slot: 'local-demo-1',
    machine: 'local',
    platform: 'web',
    project: 'demo',
    branch: 'main',
    enabled: true,
    dispatchable: true,
    lifecycle: 'held',
    phase: null,
    warm: true,
    agent: 'idle',
    taskId: null,
    taskFile: null,
    currentRunId: null,
    dispatchedAt: null,
    completedAt: null,
    runner: 'claude',
    model: 'sonnet',
    deviceName: null,
    taskPhase: null,
    taskStepProgress: null,
    health: { ssh: 'LOCAL', device: '-', devserver: 'OK', cdp: '-', fixtures: 'OK' },
    manualReservation: {
      sessionId: 'sess-manual-1',
      executionNodeId: 'local',
      claimedAt: '2026-12-07T09:00:00.000Z',
    },
    ...overrides,
  };
}

function makeHost(options: {
  session?: NativeSessionInfo;
  slots?: SlotStatus[];
  request?: (method: NativeSessionCommand, params?: unknown) => Promise<unknown>;
}) {
  const calls: Array<{ method: NativeSessionCommand; params: unknown }> = [];
  const host: ManualSlotCloseHost = {
    session: options.session ?? makeSession(),
    fleetSlotsOverride: options.slots ?? [],
    connected: true,
    busy: false,
    inputAllowed: true,
    error: '',
    manualClosePrompt: undefined,
    schedule: () => {},
    api: {
      request: async <T = unknown>(method: NativeSessionCommand, params?: unknown): Promise<T> => {
        calls.push({ method, params });
        if (options.request) return (await options.request(method, params)) as T;
        return { ok: true } as T;
      },
    },
  };
  return { host, calls };
}

test('findManualReservedSlotForSession matches sessionId and executionNodeId', () => {
  const reserved = makeReservedSlot();
  assert.equal(findManualReservedSlotForSession([reserved], makeSession())?.slot, 'local-demo-1');
  assert.equal(
    findManualReservedSlotForSession([reserved], makeSession({ executionNodeId: 'remote-1' })),
    null,
  );
  assert.equal(findManualReservedSlotForSession([reserved], makeSession({ id: 'other' })), null);
});

test('requestCloseNativeSession closes immediately when session does not back a manual slot reservation', async () => {
  const { host, calls } = makeHost({ slots: [] });
  await requestCloseNativeSession(host);
  assert.equal(host.manualClosePrompt, undefined);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.method, Methods.NATIVE_SESSION_CLOSE);
});

test('requestCloseNativeSession opens Keep-held default prompt for manual slot sessions with explicit dispatch warning', async () => {
  const { host, calls } = makeHost({ slots: [makeReservedSlot()] });

  // Holding pill is visible
  const pill = litText(renderManualSlotHoldingPill(host)).replace(/\s+/g, ' ');
  assert.match(pill, /native-manual-slot-pill/);
  assert.match(pill, /Manual hold · local-demo-1/);

  // Clicking Close session opens the confirmation prompt instead of closing immediately
  await requestCloseNativeSession(host);
  assert.equal(calls.length, 0);
  assert.equal(host.manualClosePrompt?.slotId, 'local-demo-1');

  const dialog = litText(renderManualSlotCloseDialog(host)).replace(/\s+/g, ' ');
  const dialogPlain = dialog.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
  assert.match(dialog, /native-manual-close-dialog/);
  assert.match(
    dialogPlain,
    /Keeping local-demo-1 held preserves your workspace changes, but blocks automated dispatch and queues from using this slot until you release it\./,
  );
  assert.match(dialog, /native-close-keep-held/);
  assert.match(dialog, /Close & keep held \(default\)/);
  assert.match(dialog, /native-close-and-release/);
  assert.match(dialog, /Close &(?:amp;)? release slot/);

  // Cancel dismisses without closing
  cancelManualSlotClose(host);
  assert.equal(host.manualClosePrompt, undefined);
  assert.equal(calls.length, 0);
});

test('confirmCloseKeepHeld closes session and preserves manual reservation (default action)', async () => {
  const { host, calls } = makeHost({ slots: [makeReservedSlot()] });
  await requestCloseNativeSession(host);
  await confirmCloseKeepHeld(host);

  assert.equal(host.manualClosePrompt, undefined);
  assert.deepEqual(
    calls.map((c) => c.method),
    [Methods.NATIVE_SESSION_CLOSE],
  );
});

test('confirmCloseAndRelease closes session and releases clean slot; surfaces Park/Reset choices when dirty', async () => {
  // 1. Clean release path
  const clean = makeHost({
    slots: [makeReservedSlot()],
    request: async (method) =>
      method === Methods.SLOT_RELEASE_MANUAL ? { released: true, slotId: 'local-demo-1' } : {},
  });
  await requestCloseNativeSession(clean.host);
  await confirmCloseAndRelease(clean.host);
  assert.equal(clean.host.manualClosePrompt, undefined);
  assert.deepEqual(
    clean.calls.map((c) => c.method),
    [Methods.NATIVE_SESSION_CLOSE, Methods.SLOT_RELEASE_MANUAL],
  );
  assert.deepEqual(clean.calls[1]?.params, {
    slotId: 'local-demo-1',
    expectedSessionId: 'sess-manual-1',
  });

  // 2. Dirty workspace path: never silently discards changes, offers Keep held / Park & release / Reset & release
  const dirty = makeHost({
    slots: [makeReservedSlot()],
    request: async (method, params) => {
      if (method === Methods.SLOT_RELEASE_MANUAL) {
        const p = params as Record<string, unknown>;
        if (!p.delegateRelease) {
          return {
            released: false,
            slotId: 'local-demo-1',
            dirty: true,
            dirtyDetail: '2 uncommitted files: M app.ts, ?? tmp.txt',
          };
        }
        return { released: true, slotId: 'local-demo-1' };
      }
      return {};
    },
  });
  await requestCloseNativeSession(dirty.host);
  await confirmCloseAndRelease(dirty.host);

  assert.ok(dirty.host.manualClosePrompt?.dirtyDetail);
  const dirtyDialog = litText(renderManualSlotCloseDialog(dirty.host)).replace(/\s+/g, ' ');
  assert.match(dirtyDialog, /native-close-dirty-detail/);
  assert.match(dirtyDialog, /Keep held \(default\)/);
  assert.match(dirtyDialog, /native-close-park-release/);
  assert.match(dirtyDialog, /native-close-reset-release/);

  // Clicking Park & release delegates cleanly with keepWork: true
  await confirmCloseDelegateRelease(dirty.host, 'park');
  assert.equal(dirty.host.manualClosePrompt, undefined);
  const lastCall = dirty.calls[dirty.calls.length - 1];
  assert.equal(lastCall?.method, Methods.SLOT_RELEASE_MANUAL);
  assert.deepEqual(lastCall?.params, {
    slotId: 'local-demo-1',
    expectedSessionId: 'sess-manual-1',
    delegateRelease: true,
    keepWork: true,
  });
});

test('failed native.session.close keeps prompt open with error and never releases the slot', async () => {
  const { host, calls } = makeHost({
    slots: [makeReservedSlot()],
    request: async (method) => {
      if (method === Methods.NATIVE_SESSION_CLOSE) {
        throw new Error('node connection lost');
      }
      return { released: true };
    },
  });

  await requestCloseNativeSession(host);
  await confirmCloseAndRelease(host);

  assert.deepEqual(
    calls.map((c) => c.method),
    [Methods.NATIVE_SESSION_CLOSE],
    'SLOT_RELEASE_MANUAL must never be called when NATIVE_SESSION_CLOSE fails',
  );
  assert.equal(host.manualClosePrompt?.sessionClosed, false);
  assert.match(host.manualClosePrompt?.error ?? '', /node connection lost/);

  // Same guarantee for Keep held: failed close keeps prompt open with error
  await confirmCloseKeepHeld(host);
  assert.equal(host.manualClosePrompt?.sessionClosed, false);
  assert.match(host.manualClosePrompt?.error ?? '', /node connection lost/);
});
