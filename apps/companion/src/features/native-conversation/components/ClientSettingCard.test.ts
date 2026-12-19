import assert from 'node:assert/strict';
import test, { mock } from 'node:test';

import React, { type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import {
  type InteractiveCardTarget,
  type InteractiveClientSettingCard,
  isOperatorPrefs,
  Methods,
  OPERATOR_PREF_KEYS,
  type OperatorUiPreferences,
  resolveOperatorPrefs,
} from '@farmslot/protocol';

const presses = new Map<string, () => void>();

function primitive(tag: string) {
  return (props: { children?: ReactNode; testID?: string; onPress?: () => void }) => {
    if (props.testID && props.onPress) presses.set(props.testID, props.onPress);
    return React.createElement(tag, { 'data-testid': props.testID }, props.children);
  };
}

mock.module('react-native', {
  namedExports: {
    Pressable: primitive('button'),
    StyleSheet: { create: (styles: unknown) => styles },
    Text: primitive('span'),
    View: primitive('div'),
  },
});

const offlineCopies = new Map<string, string>();
mock.module('@react-native-async-storage/async-storage', {
  defaultExport: {
    getItem: async (key: string) => offlineCopies.get(key) ?? null,
    setItem: async (key: string, value: string) => void offlineCopies.set(key, value),
  },
});

let saved: Partial<OperatorUiPreferences> = {};
const calls: string[] = [];
const record = () => ({
  principalId: 'ada',
  principalGeneration: 0,
  preferences: resolveOperatorPrefs(saved),
  configured: OPERATOR_PREF_KEYS.filter((key) => key in saved),
});
const client = {
  connectionState: 'connected',
  authenticatedPrincipal: { id: 'ada', generation: 0 },
  authenticatedConnection: { capabilities: { operatorPrefs: 1 } },
  connectionGeneration: 1,
  subscribe: () => () => undefined,
  request: async (method: string, params: { preferences?: unknown }) => {
    calls.push(method);
    if (method === Methods.OPERATOR_PREFS_SET) {
      assert.ok(isOperatorPrefs(params.preferences));
      saved = { ...saved, ...params.preferences };
    }
    return record();
  },
};
let online = true;
mock.module('../../../store/connection', {
  namedExports: {
    useConnectionStore: {
      getState: () => ({ client: online ? client : null }),
      subscribe: () => () => undefined,
    },
  },
});
mock.module('../../../lib/resource-cache', {
  namedExports: {
    getResourceNativeOwnerId: () => 'ada',
    getResourceWorkspaceKey: () => 'ws-ada',
    subscribeResourceCache: () => () => undefined,
  },
});

const CARD: InteractiveClientSettingCard = {
  kind: 'client-setting',
  title: 'Steer running turns',
  reason: 'You asked to interrupt.',
  setting: 'chat.composer.delivery',
  value: 'steer',
  openTarget: { view: 'settings', setting: 'chat.composer.delivery' },
};

const settled = () => new Promise((resolve) => setImmediate(resolve));

test('a setting card shows current and proposed values, then applies and undoes on press', async () => {
  const { ClientSettingCard } = await import('./ClientSettingCard');
  const opened: InteractiveCardTarget[] = [];
  let dismissed = 0;
  const render = (superseded = false) => {
    presses.clear();
    return renderToStaticMarkup(
      React.createElement(ClientSettingCard, {
        card: CARD,
        cardKey: 'k',
        superseded,
        onDismiss: () => void (dismissed += 1),
        onNavigate: (target) => opened.push(target),
      }),
    ).replace(/<[^>]+>/g, ' ');
  };

  const open = render();
  assert.match(open, /While a turn is running\s*: current\s+Queue\s+→ proposed\s+Steer/);
  assert.match(open, /You asked to interrupt/);
  assert.deepEqual(calls, [], 'rendering sends nothing');

  presses.get('companion-client-setting-open-k')?.();
  assert.deepEqual(opened, [CARD.openTarget]);
  presses.get('companion-client-setting-dismiss-k')?.();
  assert.equal(dismissed, 1);

  presses.get('companion-client-setting-apply-k')?.();
  await settled();
  assert.equal(saved['chat.composer.delivery'], 'steer');
  const applied = render(true);
  assert.match(applied, /APPLIED[\s\S]*current\s+Steer[\s\S]*Undo/);
  assert.equal(presses.has('companion-client-setting-apply-k'), false);

  presses.get('companion-client-setting-undo-k')?.();
  await settled();
  assert.equal(saved['chat.composer.delivery'], 'queue');
  assert.match(render(true), /REPLACED/);
  assert.deepEqual([...presses.keys()], ['companion-client-setting-open-k']);

  online = false;
  render();
  presses.get('companion-client-setting-apply-k')?.();
  await settled();
  assert.equal(saved['chat.composer.delivery'], 'queue');
  online = true;
});
