import assert from 'node:assert/strict';
import { after, beforeEach, test } from 'node:test';

import { OPERATOR_PINS, parseOperatorListEntries } from '@farmslot/protocol';
import type { ResourceStoreMetadata } from '@farmslot/protocol/client-cache';

import { pinEntry, storedPin } from './operator-pin-entries.js';
import { bindPersonalOwner } from './personal-storage.js';
import {
  copilotSidebarPinIndex,
  defaultNativeSessionPinLabel,
  isCopilotNativePin,
  isSlotPinned,
  isWorkspacePinned,
  listPinnedNativeSessions,
  listPinnedSlots,
  listPinnedWorkspaces,
  pinnedWorkspaceKey,
  readPinsCopy,
} from './pinned-slots.js';
import {
  isCopilotSidebarPinned,
  pinSlot,
  reorderPinnedWorkspaces,
  setCopilotSidebarPinned,
  setPinnedSlotLabel,
  togglePinnedWorkspace,
  unpinSlot,
  unpinWorkspace,
  writeRaw,
} from './pinned-slots-edit.js';

const previousStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
const previousWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
const values = new Map<string, string>();
const events: Event[] = [];
Object.defineProperty(globalThis, 'localStorage', {
  configurable: true,
  value: {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
  },
});
Object.defineProperty(globalThis, 'window', {
  configurable: true,
  value: { dispatchEvent: (event: Event) => events.push(event) },
});
beforeEach(() => {
  values.clear();
  events.length = 0;
});
after(() => {
  if (previousStorage) Object.defineProperty(globalThis, 'localStorage', previousStorage);
  else Reflect.deleteProperty(globalThis, 'localStorage');
  if (previousWindow) Object.defineProperty(globalThis, 'window', previousWindow);
  else Reflect.deleteProperty(globalThis, 'window');
});

test('slot and run pins share storage without colliding or losing labels', () => {
  pinSlot('same-id');
  togglePinnedWorkspace({ runId: 'same-id' }, 'Review #42');
  setPinnedSlotLabel('same-id', 'My slot');
  assert.equal(listPinnedWorkspaces().length, 2);
  assert.equal(listPinnedSlots()[0].label, 'My slot');
  assert(isWorkspacePinned({ runId: 'same-id' }));
  unpinSlot('same-id');
  assert(!isSlotPinned('same-id'));
  assert.deepEqual(
    listPinnedWorkspaces().map((pin) => pin.label),
    ['Review #42'],
  );
  togglePinnedWorkspace({ runId: 'same-id' });
  assert.equal(listPinnedWorkspaces().length, 0);
  assert.equal(events.length, 5);
});

test('existing slot preferences load alongside run pins and reject ambiguous targets', () => {
  values.set(
    'farmslot:pinned-slots:v1',
    JSON.stringify([
      { slotId: 'legacy', label: 'Keep me' },
      { runId: 'review' },
      { slotId: 'ambiguous', runId: 'review' },
      { runId: '' },
      { runId: 42 },
    ]),
  );
  assert.deepEqual(listPinnedSlots(), [{ slotId: 'legacy', label: 'Keep me' }]);
  assert.equal(listPinnedWorkspaces().length, 2);
  pinSlot('new');
  assert(isWorkspacePinned({ runId: 'review' }));
});

test('native session pins toggle, persist per node, and never collide with slot/run pins', () => {
  pinSlot('shared-id');
  togglePinnedWorkspace({ runId: 'shared-id' }, 'Run #7');
  assert.equal(
    togglePinnedWorkspace({ nativeSessionId: 'shared-id', executionNodeId: 'local' }, 'Co-Pilot'),
    true,
  );
  assert.equal(
    togglePinnedWorkspace(
      { nativeSessionId: 'shared-id', executionNodeId: 'mini' },
      'codex · farmslot',
    ),
    true,
  );
  assert.equal(listPinnedWorkspaces().length, 4);
  assert.equal(listPinnedNativeSessions().length, 2);
  assert.equal(isWorkspacePinned({ nativeSessionId: 'shared-id', executionNodeId: 'local' }), true);
  assert.equal(isWorkspacePinned({ nativeSessionId: 'shared-id', executionNodeId: 'mini' }), true);
  assert.equal(
    isWorkspacePinned({ nativeSessionId: 'shared-id', executionNodeId: 'macpro' }),
    false,
  );

  // Unpinning one node leaves the other node and slot/run pins untouched.
  assert.equal(
    togglePinnedWorkspace({ nativeSessionId: 'shared-id', executionNodeId: 'local' }),
    false,
  );
  assert.equal(
    isWorkspacePinned({ nativeSessionId: 'shared-id', executionNodeId: 'local' }),
    false,
  );
  assert.equal(isWorkspacePinned({ nativeSessionId: 'shared-id', executionNodeId: 'mini' }), true);
  assert.equal(isSlotPinned('shared-id'), true);

  unpinWorkspace({ nativeSessionId: 'shared-id', executionNodeId: 'mini' });
  assert.equal(listPinnedNativeSessions().length, 0);

  // Rejects blank session or node ids.
  assert.equal(togglePinnedWorkspace({ nativeSessionId: '  ', executionNodeId: 'local' }), false);
  assert.equal(togglePinnedWorkspace({ nativeSessionId: 'sess-1', executionNodeId: ' ' }), false);
});

test('corrupt or ambiguous native session entries are filtered out cleanly', () => {
  values.set(
    'farmslot:pinned-slots:v1',
    JSON.stringify([
      { nativeSessionId: 'valid-1', executionNodeId: 'local', label: 'claude · repo' },
      { nativeSessionId: 'missing-node' },
      { nativeSessionId: '', executionNodeId: 'local' },
      { nativeSessionId: 'blank-node', executionNodeId: '   ' },
      { nativeSessionId: 'ambig-slot', executionNodeId: 'local', slotId: 's1' },
      { nativeSessionId: 'ambig-run', executionNodeId: 'local', runId: 'r1' },
      { nativeSessionId: 'bad-label', executionNodeId: 'local', label: 123 },
      { slotId: 'slot-ok' },
    ]),
  );
  assert.deepEqual(listPinnedNativeSessions(), [
    { nativeSessionId: 'valid-1', executionNodeId: 'local', label: 'claude · repo' },
  ]);
  assert.equal(listPinnedWorkspaces().length, 2);
});

test('defaultNativeSessionPinLabel formats Co-Pilot and standalone native sessions', () => {
  assert.equal(
    defaultNativeSessionPinLabel(
      { id: 'abcdef123456', runner: 'claude', cwd: '/dev/farmslot' },
      true,
    ),
    'Co-Pilot',
  );
  assert.equal(
    defaultNativeSessionPinLabel({
      id: 'abcdef123456',
      runner: 'codex',
      cwd: '/Users/me/farmslot/',
    }),
    'codex · farmslot',
  );
  assert.equal(
    defaultNativeSessionPinLabel({ id: 'abcdef123456', runner: 'claude', cwd: '' }),
    'claude · abcdef12',
  );
  assert.equal(
    defaultNativeSessionPinLabel({
      id: 'abcdef123456',
      name: 'lead',
      runner: 'claude',
      cwd: '/Users/me/farmslot',
    }),
    'lead',
  );
});

test('native session pins stay isolated per signed-in workspace scope', () => {
  pinSlot('slot-shared');
  togglePinnedWorkspace(
    { nativeSessionId: 'sess-1', executionNodeId: 'local', workspaceScope: 'gw-a|alice' },
    'Alice session',
  );
  togglePinnedWorkspace(
    { nativeSessionId: 'sess-1', executionNodeId: 'local', workspaceScope: 'gw-a|bob' },
    'Bob session',
  );

  assert.deepEqual(
    listPinnedNativeSessions('gw-a|alice').map((pin) => pin.label),
    ['Alice session'],
  );
  assert.deepEqual(
    listPinnedNativeSessions('gw-a|bob').map((pin) => pin.label),
    ['Bob session'],
  );
  assert.deepEqual(listPinnedNativeSessions('gw-b|carol'), []);
  // Scoped workspace listing keeps slot pins alongside the matching operator's native pins only.
  assert.equal(listPinnedWorkspaces('gw-a|alice').length, 2);
  assert.equal(listPinnedWorkspaces('gw-b|carol').length, 1);

  // Unpinning Alice's session does not affect Bob's pin for the same session ID.
  unpinWorkspace({
    nativeSessionId: 'sess-1',
    executionNodeId: 'local',
    workspaceScope: 'gw-a|alice',
  });
  assert.deepEqual(listPinnedNativeSessions('gw-a|alice'), []);
  assert.deepEqual(
    listPinnedNativeSessions('gw-a|bob').map((pin) => pin.label),
    ['Bob session'],
  );
});

test('isCopilotNativePin matches Co-Pilot session identity, never a chat merely named Co-Pilot', () => {
  const base = { createdAt: 'now', updatedAt: 'now' };
  const copilot = {
    nativeSession: { sessionId: 'sess-new', executionNodeId: 'node-a' },
    previousSessionId: 'sess-old',
  };
  const native = (nativeSessionId: string, executionNodeId = 'node-a', label?: string) => ({
    ...base,
    nativeSessionId,
    executionNodeId,
    ...(label ? { label } : {}),
  });
  assert.equal(isCopilotNativePin(native('sess-new'), copilot), true);
  // The session the latest rollover replaced is still Co-Pilot's.
  assert.equal(isCopilotNativePin(native('sess-old'), copilot), true);
  assert.equal(isCopilotNativePin(native('sess-new', 'node-b'), copilot), false);
  // A standalone chat whose saved label is Co-Pilot stays a normal pin.
  assert.equal(isCopilotNativePin(native('sess-chat', 'node-a', 'Co-Pilot'), copilot), false);
  assert.equal(isCopilotNativePin(native('sess-new'), null), false);
  assert.equal(isCopilotNativePin(native('sess-new'), { previousSessionId: 'sess-new' }), false);
  assert.equal(
    isCopilotNativePin({ ...base, slotId: 'slot-1', label: 'Co-Pilot' }, copilot),
    false,
  );
});

const stored = () => JSON.parse(values.get('farmslot:pinned-slots:v1') ?? '[]') as object[];
const storedKeys = () => stored().map((pin) => pinnedWorkspaceKey(pin as never));

test('Co-Pilot defaults to pinned first, unpins and re-pins to the top with persistence', () => {
  pinSlot('slot-a');
  assert.equal(isCopilotSidebarPinned(), true);
  assert.equal(copilotSidebarPinIndex(), 0);
  events.length = 0;

  setCopilotSidebarPinned(false);
  assert.equal(isCopilotSidebarPinned(), false);
  assert.equal(copilotSidebarPinIndex(), null);
  assert.equal(events.length, 1);
  // The Co-Pilot entry is placement state, never a workspace pin for other callers.
  assert.deepEqual(
    listPinnedWorkspaces().map((pin) => pinnedWorkspaceKey(pin)),
    ['slot:slot-a'],
  );
  setCopilotSidebarPinned(false);
  assert.equal(events.length, 1, 'no-op writes nothing');

  // Unpinned state survives other pin edits.
  togglePinnedWorkspace({ runId: 'run-b' });
  unpinSlot('slot-a');
  assert.equal(isCopilotSidebarPinned(), false);

  setCopilotSidebarPinned(true);
  assert.equal(copilotSidebarPinIndex(), 0);
  assert.deepEqual(storedKeys(), ['copilot', 'run:run-b']);
});

test('reorder moves a visible subset of mixed pins and keeps other scopes in their slots', () => {
  const alice = 'gw-a|alice';
  pinSlot('slot-a');
  togglePinnedWorkspace({ nativeSessionId: 's-bob', executionNodeId: 'n', workspaceScope: 'b' });
  togglePinnedWorkspace({ runId: 'run-b' });
  togglePinnedWorkspace({ nativeSessionId: 's-al', executionNodeId: 'n', workspaceScope: alice });
  const native = `native:n:s-al:${alice}`;
  const bob = 'native:n:s-bob:b';
  assert.deepEqual(
    listPinnedWorkspaces(alice).map((pin) => pinnedWorkspaceKey(pin)),
    ['slot:slot-a', 'run:run-b', native],
  );
  events.length = 0;

  const aliceKeys = ['copilot', 'slot:slot-a', 'run:run-b', native];
  // Alice moves Co-Pilot to the bottom, then drags her session to the top.
  reorderPinnedWorkspaces(aliceKeys, () => ['slot:slot-a', 'run:run-b', native, 'copilot']);
  reorderPinnedWorkspaces(aliceKeys, (current) => {
    assert.deepEqual(current, ['slot:slot-a', 'run:run-b', native, 'copilot']);
    return [native, ...current.filter((key) => key !== native)];
  });
  assert.equal(events.length, 2);
  assert.deepEqual(storedKeys(), [native, 'slot:slot-a', bob, 'run:run-b', 'copilot']);
  assert.equal(copilotSidebarPinIndex(alice), 3);
  // Bob's view is unchanged apart from Alice's pins swapping around his.
  assert.deepEqual(
    listPinnedWorkspaces('b').map((pin) => pinnedWorkspaceKey(pin)),
    ['slot:slot-a', bob, 'run:run-b'],
  );
  assert.equal(copilotSidebarPinIndex('b'), 3);

  // Another tab's saved order is the base: a stale render moving one pin keeps that order.
  reorderPinnedWorkspaces(['slot:slot-a', 'run:run-b'], (current) => {
    assert.deepEqual(current, ['slot:slot-a', 'run:run-b']);
    return ['run:run-b', 'slot:slot-a'];
  });
  assert.deepEqual(storedKeys(), [native, 'run:run-b', bob, 'slot:slot-a', 'copilot']);

  // Orders naming unknown or duplicate pins, or no change, write nothing.
  events.length = 0;
  reorderPinnedWorkspaces(['slot:gone', native], () => ['slot:gone', native]);
  reorderPinnedWorkspaces(aliceKeys, () => [native, native, 'slot:slot-a', 'run:run-b']);
  reorderPinnedWorkspaces(aliceKeys, () => null);
  assert.equal(events.length, 0);
  assert.equal(stored().length, 5);
});

test('corrupt or invalid pin storage falls back to defaults, and duplicate Co-Pilot entries collapse', () => {
  values.set('farmslot:pinned-slots:v1', '{not json');
  assert.equal(isCopilotSidebarPinned(), true);
  assert.deepEqual(listPinnedWorkspaces(), []);
  assert.equal(values.get('farmslot:pinned-slots:v1'), '[]');

  const base = { createdAt: 'x', updatedAt: 'x' };
  values.set(
    'farmslot:pinned-slots:v1',
    JSON.stringify([
      { ...base, slotId: 'slot-a' },
      { ...base, copilot: true, pinned: false },
      { ...base, copilot: true, pinned: true },
      { ...base, copilot: 'yes', pinned: true },
      { ...base, copilot: true, pinned: true, slotId: 'mixed' },
    ]),
  );
  assert.equal(isCopilotSidebarPinned(), false);
  assert.deepEqual(
    listPinnedWorkspaces().map((pin) => pinnedWorkspaceKey(pin)),
    ['slot:slot-a'],
  );
  reorderPinnedWorkspaces(['slot:slot-a'], (current) => current);
  assert.deepEqual(storedKeys(), ['slot:slot-a', 'copilot']);
});

const identity = (
  principalId: string,
  principalGeneration = 0,
  renderKey = `key-${principalId}`,
  gatewayUrl = 'ws://farm/',
) => {
  const metadata: ResourceStoreMetadata = {
    scope: { gatewayUrl, principalId, principalGeneration },
    authority: { roles: [], workspaceAccess: 'farm' },
  };
  return { renderKey, renderMetadata: metadata };
};
const shownKeys = () => readPinsCopy().pins.map((pin) => pinnedWorkspaceKey(pin));

test('each identity starts from the browser-wide pins and then keeps its own copy', () => {
  const at = { createdAt: 'x', updatedAt: 'x' };
  const chat = (id: string, workspaceScope: string) => ({
    ...at,
    nativeSessionId: id,
    executionNodeId: 'n',
    workspaceScope,
  });
  const shared = [{ ...at, slotId: 'slot-a' }, chat('s-ada', 'key-ada'), chat('s-bob', 'key-bob')];
  values.set('farmslot:pinned-slots:v1', JSON.stringify(shared));
  try {
    bindPersonalOwner(identity('ada'));
    assert.deepEqual(shownKeys(), ['slot:slot-a', 'native:n:s-ada:key-ada'], "no one else's chats");
    unpinSlot('slot-a');
    assert.deepEqual(shownKeys(), ['native:n:s-ada:key-ada']);

    bindPersonalOwner(identity('bob'));
    assert.deepEqual(shownKeys(), ['native:n:s-bob:key-bob'], 'the unowned pins went to ada');
    bindPersonalOwner(identity('bob', 0, 'key-bob', 'ws://other-farm/'));
    assert.deepEqual(shownKeys(), ['slot:slot-a', 'native:n:s-bob:key-bob'], 'first one there');
    bindPersonalOwner(identity('ada', 1));
    assert.deepEqual(shownKeys(), [], 'a reissued id inherits nothing');

    // A role change renames the workspace scope; the pins stay and follow it.
    bindPersonalOwner(identity('ada', 0, 'key-ada-admin'));
    assert.deepEqual(shownKeys(), ['native:n:s-ada:key-ada-admin']);
    assert.deepEqual(JSON.parse(values.get('farmslot:pinned-slots:v1') ?? ''), shared);
  } finally {
    bindPersonalOwner({});
  }
});

test('synced pins survive the round trip and edits keep the list they started from', () => {
  bindPersonalOwner(identity('ada'));
  try {
    const createdAt = '2026-12-19T08:00:00.000Z';
    const entries = parseOperatorListEntries(OPERATOR_PINS, [
      { kind: 'copilot', pinned: true, createdAt },
      { kind: 'slot', slotId: 'slot-a', label: 'Mine', createdAt },
      { kind: 'run', runId: 'run-b', createdAt },
      { kind: 'native', nativeSessionId: 's', executionNodeId: 'n', createdAt },
    ]);
    assert.equal(entries.length, 4);
    assert.equal(writeRaw(entries.map(storedPin), entries), true);
    assert.deepEqual(readPinsCopy().pins.map(pinEntry), entries);
    togglePinnedWorkspace({ runId: 'run-b' });
    assert.deepEqual(readPinsCopy().base, entries);
    assert.deepEqual(shownKeys(), ['copilot', 'slot:slot-a', 'native:n:s:key-ada']);
  } finally {
    bindPersonalOwner({});
  }
});
