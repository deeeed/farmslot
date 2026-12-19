import assert from 'node:assert/strict';
import { beforeEach, mock, test } from 'node:test';

import {
  Events,
  type InteractiveClientSettingCard,
  isOperatorPrefs,
  Methods,
  OPERATOR_PREF_KEYS,
  type OperatorUiPreferences,
  resolveOperatorPrefs,
} from '@farmslot/protocol';

import { litText } from '../testing/lit-text.js';

/** The gateway record, and the connection this browser has to it. */
const remote = {
  saved: {} as Partial<OperatorUiPreferences>,
  principal: { id: 'ada', generation: 0 },
  supported: true,
  online: true,
  connectionId: 1,
  calls: [] as Array<{ method: string; params: unknown }>,
  failure: '',
};
let workspaceKey = 'ws-ada';
const storage = new Map<string, string>();
let storageFull = false;
const changed = new Set<() => void>();
const connectionListeners = new Set<() => void>();
const events = new Map<string, (payload: unknown) => void>();

function record() {
  return {
    principalId: remote.principal.id,
    principalGeneration: remote.principal.generation,
    preferences: resolveOperatorPrefs(remote.saved),
    configured: OPERATOR_PREF_KEYS.filter((key) => key in remote.saved),
  };
}

mock.module('../gateway-client.js', {
  namedExports: {
    gateway: {
      get authenticatedPrincipal() {
        return remote.online ? remote.principal : null;
      },
      get connectionState() {
        return remote.online ? 'connected' : 'disconnected';
      },
      get authenticatedConnection() {
        return { capabilities: remote.supported ? { operatorPrefs: 1 } : {} };
      },
      get resourceConnectionId() {
        return remote.connectionId;
      },
      onConnectionChange: (listener: () => void) => connectionListeners.add(listener),
      subscribe: (event: string, listener: (payload: unknown) => void) =>
        events.set(event, listener),
      request: async (method: string, params: { preferences: unknown; onlyIfUnset?: boolean }) => {
        remote.calls.push({ method, params });
        if (remote.failure) throw new Error(remote.failure);
        if (method === Methods.OPERATOR_PREFS_SET) {
          assert.ok(isOperatorPrefs(params.preferences));
          remote.saved = params.onlyIfUnset
            ? { ...params.preferences, ...remote.saved }
            : { ...remote.saved, ...params.preferences };
        }
        return record();
      },
    },
  },
});
mock.module('../resource-cache.js', {
  namedExports: {
    getResourceNativeOwnerId: () => remote.principal.id,
    getResourceWorkspaceKey: () => workspaceKey,
    subscribeResourceCache: () => () => undefined,
  },
});
Object.defineProperty(globalThis, 'localStorage', {
  configurable: true,
  value: {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => {
      if (storageFull) throw new Error('QuotaExceededError');
      storage.set(key, value);
    },
    removeItem: (key: string) => storage.delete(key),
  },
});
Object.defineProperty(globalThis, 'window', {
  configurable: true,
  value: {
    addEventListener: (type: string, listener: () => void) => {
      if (type !== 'storage') changed.add(listener);
    },
    removeEventListener: (_type: string, listener: () => void) => changed.delete(listener),
    dispatchEvent: () => {
      for (const listener of changed) listener();
      return true;
    },
  },
});

const { operatorPrefs, operatorPrefsSyncError, readOperatorPrefs, saveOperatorPrefs } =
  await import('./operator-prefs.js');
const { subscribeOperatorPrefs } = await import('./operator-prefs.js');
const { ClientSettingCardElement } = await import('../components/chat/client-setting-card.js');

beforeEach(() => {
  Object.assign(remote, {
    saved: {},
    principal: { id: 'ada', generation: 0 },
    supported: true,
    online: true,
    connectionId: remote.connectionId + 1,
    calls: [],
    failure: '',
  });
  workspaceKey = 'ws-ada';
  storage.clear();
  storageFull = false;
});

/** Mounting any consumer reads the gateway record for this connection. */
async function mount(): Promise<void> {
  subscribeOperatorPrefs(() => undefined)();
  await new Promise((resolve) => setImmediate(resolve));
}

test('choices saved by older versions move to the gateway once, only where nothing is saved', async () => {
  storage.set('farmslot:chat-composer:delivery:ada', 'steer');
  storage.set('farmslot:chat-composer:shortcut:ada', 'Enter');
  storage.set('farmslot:show-account-profiles', 'true');
  storage.set('farmslot:chat-composer:delivery', 'queue');
  storage.set('farmslot:chat-composer:delivery:bob', 'steer');
  remote.saved = { 'chat.composer.shortcut': 'Shift+Enter' };
  assert.equal(readOperatorPrefs()['chat.composer.delivery'], 'steer');

  await mount();
  assert.deepEqual(remote.saved, {
    'chat.composer.delivery': 'steer',
    'chat.composer.shortcut': 'Shift+Enter',
    'ui.showAccountProfiles': true,
  });
  assert.equal(readOperatorPrefs()['chat.composer.shortcut'], 'Shift+Enter');

  remote.saved = {};
  remote.connectionId += 1;
  for (const listener of connectionListeners) listener();
  await mount();
  assert.deepEqual(remote.saved, {}, 'an emptied gateway record is not refilled');
});

test('a reissued principal id never receives its predecessor choices', async () => {
  storage.set('farmslot:chat-composer:delivery:ada', 'steer');
  remote.principal = { id: 'ada', generation: 1 };
  workspaceKey = 'ws-ada-1';
  await mount();
  assert.deepEqual(
    remote.calls.map(({ method }) => method),
    [Methods.OPERATOR_PREFS_GET],
  );
  assert.equal(readOperatorPrefs()['chat.composer.delivery'], 'queue');
});

test('the last synced value stays readable offline, where saving fails visibly', async () => {
  await mount();
  await saveOperatorPrefs({ 'ui.showAccountProfiles': true });
  remote.online = false;
  assert.equal(readOperatorPrefs()['ui.showAccountProfiles'], true);
  await assert.rejects(saveOperatorPrefs({ 'ui.showAccountProfiles': false }), /Connect to the/);
  assert.equal(readOperatorPrefs()['ui.showAccountProfiles'], true);
  workspaceKey = 'ws-bob';
  assert.equal(readOperatorPrefs()['ui.showAccountProfiles'], false);
});

test('changes from other devices apply, and a full browser store still shows them', async () => {
  workspaceKey = 'ws-private-window';
  await mount();
  storageFull = true;
  const update = {
    ...record(),
    preferences: resolveOperatorPrefs({ 'chat.composer.delivery': 'steer' }),
  };
  events.get(Events.OPERATOR_PREFS_UPDATED)?.({ ...update, principalId: 'bob' });
  assert.equal(readOperatorPrefs()['chat.composer.delivery'], 'queue');
  events.get(Events.OPERATOR_PREFS_UPDATED)?.(update);
  assert.equal(readOperatorPrefs()['chat.composer.delivery'], 'steer');
});

test('a gateway without this feature keeps the choice here until one supports it', async () => {
  remote.supported = false;
  await mount();
  await saveOperatorPrefs({ 'chat.composer.delivery': 'steer' });
  assert.deepEqual(remote.calls, []);
  assert.equal(readOperatorPrefs()['chat.composer.delivery'], 'steer');
  remote.supported = true;
  remote.connectionId += 1;
  await mount();
  assert.deepEqual(remote.saved, { 'chat.composer.delivery': 'steer' });
});

test('a failed read is reported until a later connection succeeds', async () => {
  remote.failure = 'The saved preferences file is unreadable';
  await mount();
  assert.match(operatorPrefsSyncError(), /unreadable/);
  remote.failure = '';
  remote.connectionId += 1;
  await mount();
  assert.equal(operatorPrefsSyncError(), '');
});

test('a client-setting card shows live values and changes nothing until Apply', async () => {
  await mount();
  remote.calls = [];
  const card: InteractiveClientSettingCard = {
    kind: 'client-setting',
    title: 'Steer running turns',
    reason: 'You asked to interrupt.',
    setting: 'chat.composer.delivery',
    value: 'steer',
    openTarget: { view: 'settings', setting: 'chat.composer.delivery' },
  };
  const element = new ClientSettingCardElement();
  element.card = card;
  element.cardKey = 'local:s:1:0';
  const open = litText(element.render());
  assert.match(open, /While a turn is running/);
  assert.match(open, /Queue[\s\S]*Proposed[\s\S]*Steer/);
  assert.match(open, /client-setting-apply[\s\S]*Show in Settings/);
  assert.match(open, /setting=chat\.composer\.delivery/);
  assert.deepEqual(remote.calls, [], 'rendering sends nothing');

  await operatorPrefs.applyCard(element.cardKey, card);
  element.superseded = true;
  const applied = litText(element.render());
  assert.match(applied, /Applied[\s\S]*Steer[\s\S]*client-setting-undo/);
  assert.doesNotMatch(applied, /client-setting-apply/);

  await operatorPrefs.undoCard(element.cardKey);
  assert.equal(remote.saved['chat.composer.delivery'], 'queue');
  const replaced = litText(element.render());
  assert.match(replaced, /Replaced/);
  assert.doesNotMatch(replaced, /client-setting-(apply|undo|dismiss)/);
});
