/** What the eval identity says and opens, over DOM stand-ins; it does not prove native layout. */
import assert from 'node:assert/strict';
import test, { mock } from 'node:test';

import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import type { EvalRunIdentityView } from '@farmslot/protocol';

const presses = new Map<string, () => void>();
function primitive(tag: string) {
  return function Primitive(props: {
    children?: React.ReactNode;
    testID?: string;
    onPress?: () => void;
  }) {
    if (props.testID && props.onPress) presses.set(props.testID, props.onPress);
    return React.createElement(tag, { 'data-testid': props.testID }, props.children);
  };
}
const opened: string[] = [];
mock.module('react-native', {
  namedExports: {
    View: primitive('div'),
    Text: primitive('span'),
    StyleSheet: { create: (sheet: unknown) => sheet },
    Linking: { openURL: async (url: string) => void opened.push(url) },
  },
});
mock.module('../lib/feedback', { namedExports: { toast: { error: () => undefined } } });

const view: EvalRunIdentityView = {
  title: 'feat: add Tron to the carousel',
  taskSummary: 'Show Tron under Explore.',
  caseLabel: 'acme/app#40348',
  sourceUrl: 'https://github.com/acme/app/pull/40348',
  jiraKey: 'ASSETS-4452',
  reviewRange: null,
  trialLabel: null,
  blind: true,
  arm: 'core + social-ai',
  opaqueId: 'EVAL-0123456789AB',
};

async function markup(props: { view: EvalRunIdentityView; detail?: boolean; showId?: boolean }) {
  presses.clear();
  const { EvalRunIdentity } = await import('./EvalRunIdentity');
  return renderToStaticMarkup(React.createElement(EvalRunIdentity, props));
}

test('a card shows the arm, source, ticket and task without a link of its own', async () => {
  const html = await markup({ view });
  for (const text of ['BLIND', 'core + social-ai', 'acme/app#40348', 'ASSETS-4452', 'Show Tron'])
    assert.ok(html.includes(text), text);
  assert.ok(!html.includes('EVAL-'), 'the card lists its ticket itself');
  assert.equal(presses.size, 0);
});

test('detail opens the source and shows the opaque id', async () => {
  const html = await markup({ view, detail: true, showId: true });
  assert.ok(html.includes('EVAL-0123456789AB'));
  presses.get('companion-eval-source')?.();
  assert.deepEqual(opened, ['https://github.com/acme/app/pull/40348']);
});

test('an exposed trial without an arm shows neither pill', async () => {
  const html = await markup({ view: { ...view, blind: false, arm: null } });
  assert.doesNotMatch(html, /companion-eval-(?:blind|arm)/);
});
