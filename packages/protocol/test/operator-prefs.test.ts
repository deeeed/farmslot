import assert from 'node:assert/strict';
import test from 'node:test';

import {
  DEFAULT_OPERATOR_UI_PREFERENCES,
  isOperatorPrefKey,
  isOperatorPrefs,
  OPERATOR_PREF_KEYS,
  OperatorPrefsClient,
  type OperatorPrefsConnection,
  type OperatorPrefsRecord,
  type OperatorUiPreferences,
  parseOperatorPrefsRecord,
  resolveOperatorPrefs,
  SETTING_KEYS,
  validateInteractiveCard,
} from '../src/index.js';

const PRIVILEGED = [
  'approvalMode',
  'safetyTier',
  'defaultTransport',
  'dispatch.sessionTransport',
  'ui.density',
  'notifications.enabled',
  '__proto__',
  'constructor',
];

test('only personal preferences validate', () => {
  assert.deepEqual(OPERATOR_PREF_KEYS, [
    'chat.composer.delivery',
    'chat.composer.shortcut',
    'ui.showAccountProfiles',
    'chat.chapters.enabled',
    'chat.chapters.model',
    'chat.quota.autoResume',
    'ui.keyboardShortcuts',
    'launch.memory',
    'lead.mode',
    'pr.mine.adopted',
  ]);
  // Shortcuts have their own Settings tab, launching updates the launch memory, the top bar sets
  // the Lead Mode, and the PRs page keeps the PRs taken over: no row to link.
  const rowless: string[] = [
    'ui.keyboardShortcuts',
    'launch.memory',
    'lead.mode',
    'pr.mine.adopted',
  ];
  assert.ok(OPERATOR_PREF_KEYS.every((key) => rowless.includes(key) || SETTING_KEYS.includes(key)));
  assert.ok(isOperatorPrefs({ 'chat.composer.delivery': 'steer', 'ui.showAccountProfiles': true }));
  for (const key of PRIVILEGED) {
    assert.equal(isOperatorPrefKey(key), false, key);
    assert.equal(isOperatorPrefs(JSON.parse(`{${JSON.stringify(key)}:"queue"}`)), false, key);
  }
  assert.equal(isOperatorPrefs({ 'chat.composer.delivery': 'now' }), false);
  assert.equal(isOperatorPrefs({ 'ui.showAccountProfiles': 'true' }), false);
  assert.equal(isOperatorPrefs(['queue']), false);
});

test('chapter titles are off by default, name a provider and model, and stay out of reach of cards', () => {
  assert.equal(DEFAULT_OPERATOR_UI_PREFERENCES['chat.chapters.enabled'], false);
  assert.equal(DEFAULT_OPERATOR_UI_PREFERENCES['chat.chapters.model'], '');
  for (const model of ['', 'local/small', 'proxy/team/small-v2'])
    assert.ok(isOperatorPrefs({ 'chat.chapters.model': model }), model);
  for (const model of ['small', '/small', 'local/', 'local/a b', 7])
    assert.equal(isOperatorPrefs({ 'chat.chapters.model': model }), false, String(model));
  assert.equal(isOperatorPrefs({ 'chat.chapters.enabled': 'true' }), false);
});

test('Lead Mode is the lazy Co-Pilot by default and names an exact session when pinned', () => {
  assert.deepEqual(DEFAULT_OPERATOR_UI_PREFERENCES['lead.mode'], { mode: 'copilot' });
  const pinned = { mode: 'pinned', executionNodeId: 'node-a', sessionId: 'chat-1' };
  for (const mode of [{ mode: 'copilot' }, { mode: 'off' }, pinned, { ...pinned, label: 'lead' }])
    assert.ok(isOperatorPrefs({ 'lead.mode': mode }), JSON.stringify(mode));
  for (const mode of [
    'off',
    { mode: 'auto' },
    { mode: 'off', sessionId: 'chat-1' },
    { mode: 'pinned', sessionId: 'chat-1' },
    { ...pinned, sessionId: '../chat' },
    { ...pinned, label: 'x'.repeat(121) },
    { ...pinned, token: 'x' },
  ]) {
    assert.equal(isOperatorPrefs({ 'lead.mode': mode }), false, JSON.stringify(mode));
    assert.deepEqual(resolveOperatorPrefs({ 'lead.mode': mode })['lead.mode'], { mode: 'copilot' });
  }
});

test('keyboard shortcut overrides name actions and modifier chords, within a bound', () => {
  assert.deepEqual(DEFAULT_OPERATOR_UI_PREFERENCES['ui.keyboardShortcuts'], {});
  assert.ok(isOperatorPrefs({ 'ui.keyboardShortcuts': {} }));
  assert.ok(
    isOperatorPrefs({
      'ui.keyboardShortcuts': {
        'global.toggleSidebar': 'Mod+Shift+B',
        'nav.goto1': 'Alt+1',
        'nav.back': 'Mod+Alt+Left',
        'find.open': 'Ctrl+Shift+F12',
        'slot.save': 'Mod+[',
      },
    }),
  );
  for (const overrides of [
    { 'global.toggleSidebar': 'B' },
    { 'global.toggleSidebar': 'Mod+' },
    { 'global.toggleSidebar': 'Mod+B C' },
    { 'global.toggleSidebar': 'Shift+A' },
    { 'global.toggleSidebar': 'Mod+Bogus' },
    { 'global.toggleSidebar': 'Shift+Mod+B' },
    { 'global.toggleSidebar': 'Mod+Mod+B' },
    { 'global.toggleSidebar': 7 },
    { 'Global Sidebar': 'Mod+B' },
    ['Mod+B'],
    Object.fromEntries(Array.from({ length: 101 }, (_, index) => [`a${index}`, 'Mod+B'])),
  ])
    assert.equal(isOperatorPrefs({ 'ui.keyboardShortcuts': overrides }), false);
  assert.deepEqual(
    resolveOperatorPrefs({ 'ui.keyboardShortcuts': { x: 'B' } })['ui.keyboardShortcuts'],
    {},
  );
});

test('reading saved preferences falls back per value', () => {
  assert.deepEqual(resolveOperatorPrefs(null), DEFAULT_OPERATOR_UI_PREFERENCES);
  assert.deepEqual(
    resolveOperatorPrefs({ 'chat.composer.delivery': 'steer', 'chat.composer.shortcut': 'Tab' }),
    { ...DEFAULT_OPERATOR_UI_PREFERENCES, 'chat.composer.delivery': 'steer' },
  );
  assert.equal(
    parseOperatorPrefsRecord({ principalId: 'a', preferences: {}, configured: [] }),
    null,
  );
});

const card = {
  version: 1,
  kind: 'client-setting',
  title: 'Steer running turns',
  setting: 'chat.composer.delivery',
  value: 'steer',
  reason: 'You asked to interrupt.',
};

test('client-setting cards validate against the same closed list', () => {
  assert.deepEqual(validateInteractiveCard(card), {
    ...card,
    openTarget: { view: 'settings', setting: 'chat.composer.delivery' },
  });
  assert.ok(
    validateInteractiveCard({
      ...card,
      openTarget: { view: 'settings', setting: 'chat.composer.delivery' },
    }),
  );
  for (const setting of PRIVILEGED)
    assert.equal(validateInteractiveCard({ ...card, setting }), null, setting);
  for (const [setting, value] of [
    ['chat.chapters.enabled', true],
    ['chat.chapters.model', 'local/small'],
  ] as const)
    assert.equal(validateInteractiveCard({ ...card, setting, value }), null, setting);
  for (const override of [
    { value: 'now' },
    { value: true },
    { value: undefined },
    { reason: 4 },
    { reason: 'x'.repeat(401) },
    { submitLabel: 'Do it' },
    { approvalMode: 'bypass' },
    { openTarget: { view: 'settings', setting: 'ui.density' } },
    { openTarget: { view: 'run', runId: 'run-1' } },
  ])
    assert.equal(validateInteractiveCard({ ...card, ...override }), null, JSON.stringify(override));
});

/** An in-memory gateway record shared by the clients under test. */
function gateway(principalId = 'ada', principalGeneration = 0) {
  const saved: Partial<OperatorUiPreferences> = {};
  const calls: string[] = [];
  const record = (): OperatorPrefsRecord => ({
    principalId,
    principalGeneration,
    preferences: resolveOperatorPrefs(saved),
    configured: OPERATOR_PREF_KEYS.filter((key) => key in saved),
  });
  const connection: OperatorPrefsConnection = {
    key: `${principalId}:${principalGeneration}`,
    principal: { id: principalId, generation: principalGeneration },
    get: async () => {
      calls.push('get');
      return record();
    },
    set: async ({ preferences, onlyIfUnset }) => {
      calls.push('set');
      Object.assign(saved, preferences, onlyIfUnset ? { ...saved } : {});
      return record();
    },
  };
  return { saved, calls, record, connection };
}

function client(
  connection: () => OperatorPrefsConnection | undefined,
  unsynced: Partial<OperatorUiPreferences> = {},
) {
  let shown = resolveOperatorPrefs(unsynced);
  let pending = unsynced;
  return {
    shown: () => shown,
    prefs: new OperatorPrefsClient({
      connection,
      unsynced: () => pending,
      current: () => shown,
      changed: () => undefined,
      store: (preferences) => {
        shown = preferences;
        pending = {};
      },
    }),
  };
}

test('hydrating hands over device choices once and never replaces a saved one', async () => {
  const remote = gateway();
  remote.saved['chat.composer.shortcut'] = 'Enter';
  const device = client(() => remote.connection, {
    'chat.composer.delivery': 'steer',
    'chat.composer.shortcut': 'Shift+Enter',
  });
  await device.prefs.hydrate();
  assert.deepEqual(remote.saved, {
    'chat.composer.delivery': 'steer',
    'chat.composer.shortcut': 'Enter',
  });
  assert.equal(device.shown()['chat.composer.shortcut'], 'Enter');
  await device.prefs.hydrate();
  assert.deepEqual(remote.calls, ['get', 'set', 'get']);
});

test('a failed sync is reported until the gateway answers again', async () => {
  const remote = gateway();
  let offline = true;
  const device = client(() => ({
    ...remote.connection,
    get: async () => {
      if (offline) throw new Error('gateway restarting');
      return remote.connection.get();
    },
  }));
  await device.prefs.sync();
  assert.equal(device.prefs.syncError, 'gateway restarting');
  offline = false;
  await device.prefs.save({ 'chat.composer.delivery': 'steer' });
  assert.equal(device.prefs.syncError, '');
});

test('every caller of sync waits for the one read in flight', async () => {
  const remote = gateway();
  remote.saved['chat.composer.delivery'] = 'steer';
  let answer!: () => void;
  const held = new Promise<void>((resolve) => (answer = resolve));
  const device = client(() => ({
    ...remote.connection,
    get: () => held.then(() => remote.connection.get()),
  }));
  void device.prefs.sync();
  const second = device.prefs.sync().then(() => device.shown()['chat.composer.delivery']);
  answer();
  assert.equal(await second, 'steer');
  assert.deepEqual(remote.calls, ['get']);
});

test('records of another identity or generation are ignored', async () => {
  const remote = gateway('ada', 1);
  const device = client(() => remote.connection);
  const steer = { ...DEFAULT_OPERATOR_UI_PREFERENCES, 'chat.composer.delivery': 'steer' };
  device.prefs.receive({ ...remote.record(), principalId: 'bob', preferences: steer });
  device.prefs.receive({ ...remote.record(), principalGeneration: 0, preferences: steer });
  assert.equal(device.shown()['chat.composer.delivery'], 'queue');
  device.prefs.receive({ ...remote.record(), preferences: steer });
  assert.equal(device.shown()['chat.composer.delivery'], 'steer');
});

test('a card changes nothing until Apply, and Undo restores the earlier value', async () => {
  const remote = gateway();
  let online = true;
  const device = client(() => (online ? remote.connection : undefined));
  const change = { setting: 'chat.composer.delivery', value: 'steer' } as const;
  assert.equal(device.prefs.cardState('1:0', change), 'proposed');
  assert.deepEqual(remote.calls, []);

  // Another device saved a value this one has not seen yet: Undo restores that one.
  remote.saved['chat.composer.delivery'] = 'steer';
  await device.prefs.applyCard('0:0', change);
  await device.prefs.undoCard('0:0');
  assert.equal(remote.saved['chat.composer.delivery'], 'steer');
  remote.saved['chat.composer.delivery'] = 'queue';
  await device.prefs.hydrate();

  await device.prefs.applyCard('1:0', change);
  assert.equal(remote.saved['chat.composer.delivery'], 'steer');
  assert.equal(device.prefs.cardState('1:0', change), 'applied');
  assert.equal(device.prefs.cardState('2:0', change), 'already-set');

  await device.prefs.undoCard('1:0');
  assert.equal(remote.saved['chat.composer.delivery'], 'queue');
  assert.equal(device.prefs.cardState('1:0', change), 'proposed');

  online = false;
  await assert.rejects(device.prefs.applyCard('1:0', change), /Connect to the gateway/);
  assert.equal(device.shown()['chat.composer.delivery'], 'queue');
});

test('Undo belongs to the identity that applied the card', async () => {
  let remote = gateway('ada');
  const device = client(() => remote.connection);
  const change = { setting: 'ui.showAccountProfiles', value: true } as const;
  await device.prefs.applyCard('1:0', change);
  remote = gateway('ada', 1);
  assert.equal(device.prefs.cardState('1:0', change), 'already-set');
  await assert.rejects(device.prefs.undoCard('1:0'), /no longer be undone/);
  assert.deepEqual(remote.calls, []);
});
