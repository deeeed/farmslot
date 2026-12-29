import assert from 'node:assert/strict';
import { mock, test } from 'node:test';

import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import { Methods } from '@farmslot/protocol';

const notices: string[] = [];
const confirms: (() => void)[] = [];
mock.module('expo-haptics', {
  namedExports: { notificationAsync: () => {}, NotificationFeedbackType: {} },
});
mock.module('../../lib/feedback', {
  namedExports: {
    showConfirm: (_title: string, _text: string, buttons: { onPress?: () => void }[]) =>
      confirms.push(() => buttons.at(-1)?.onPress?.()),
    toast: { info: (_title: string, text: string) => notices.push(text) },
  },
});
mock.module('../../lib/decision-resolve-freshness', {
  namedExports: {
    onCurrentGate: (_runId: unknown, submit: unknown) => submit,
    requireCurrentGate: async () => {},
  },
});
mock.module('../../lib/run-collections', {
  namedExports: { assertNativeDecisionReady: () => {}, assertNativeRunReady: () => {} },
});

test('a roadmap request opens the roadmap from its actions, and only Dismiss answers it', async () => {
  const { useDecisionActions } = await import('./use-decision-actions');
  const actions = ['review-promotion', 'open-roadmap', 'revise-runner', 'dismiss'];
  const opened: unknown[] = [];
  const sent: unknown[] = [];
  const input = {
    client: { request: async (...call: unknown[]) => sent.push(call.slice(0, 2)) },
    router: { push: (path: unknown) => opened.push(path), back: () => {} },
    decision: {
      id: 'idea',
      type: 'blocked_alert',
      title: 'Review roadmap promotion',
      context: { kind: 'roadmap-promotion', route: '#roadmap?item=ri_1' },
      payload: { kind: 'roadmap-promotion' },
      actions: actions.map((id) => ({ id, label: id })),
    },
    draftState: {
      attestationReason: '',
      model: { scopeVersion: 0 },
      submit: ({ fallback }: { fallback: () => Promise<unknown> }) => fallback(),
    },
    postureGate: {},
    postureAvailability: {},
    reviewPublication: {},
    captureCurrent: () => () => true,
  };
  let resolve: (actionId: string) => void = () => assert.fail('the hook did not render');
  function Probe() {
    resolve = Reflect.apply(useDecisionActions, undefined, [input]).resolveAction;
    return null;
  }
  renderToStaticMarkup(createElement(Probe));

  for (const id of actions) resolve(id);
  assert.deepEqual(opened, ['/roadmap/ri_1', '/roadmap/ri_1', '/roadmap/ri_1']);
  // That screen only reads, so the other two say where their step is done.
  assert.deepEqual(notices, [
    'Promote it from Ideas on Home, or in Command Center.',
    'Choose the runner in Command Center.',
  ]);
  assert.equal(confirms.length, 1, 'only Dismiss asks to confirm');
  confirms[0]();
  assert.deepEqual(sent, [[Methods.DECISION_RESOLVE, { decisionId: 'idea', actionId: 'dismiss' }]]);
});
