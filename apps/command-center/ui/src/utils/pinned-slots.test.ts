import assert from 'node:assert/strict';
import { after, beforeEach, test } from 'node:test';

import {
  defaultNativeSessionPinLabel,
  isCopilotNativePin,
  isSlotPinned,
  isWorkspacePinned,
  listPinnedNativeSessions,
  listPinnedSlots,
  listPinnedWorkspaces,
  pinSlot,
  setPinnedSlotLabel,
  togglePinnedWorkspace,
  unpinSlot,
  unpinWorkspace,
} from './pinned-slots.js';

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
