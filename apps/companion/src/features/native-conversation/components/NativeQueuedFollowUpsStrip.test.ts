import assert from 'node:assert/strict';
import test, { mock } from 'node:test';

import React, { type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import {
  NATIVE_QUEUED_LEGACY_HINT,
  type NativeQueuedFollowUp,
  resolveNativeQueuedFollowUps,
} from '@farmslot/protocol/native-session-models/queued-followups';

interface PrimitiveProps {
  children?: ReactNode;
  testID?: string;
  disabled?: boolean;
  onPress?: () => void;
}

function primitive(tag: string) {
  return ({ children, testID, disabled }: PrimitiveProps) =>
    React.createElement(tag, { 'data-testid': testID, disabled }, children);
}

mock.module('react-native', {
  namedExports: {
    Pressable: primitive('button'),
    StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 0.5 },
    Text: primitive('span'),
    View: primitive('div'),
  },
});

function makeItem(overrides: Partial<NativeQueuedFollowUp> = {}): NativeQueuedFollowUp {
  return {
    commandId: 'cmd-remote-1',
    text: 'Run mobile smoke tests\nCheck Android + iOS builds',
    textTruncated: false,
    attachmentCount: 0,
    deliveryLabel: 'Queued for the next turn',
    cancelable: true,
    editable: false,
    steerable: true,
    isLocal: false,
    ...overrides,
  };
}

test('NativeQueuedFollowUpsStrip renders remote queued preview, Other client chip, attachment pill, Steer/Cancel, and legacy fallback', async () => {
  const { NativeQueuedFollowUpsStrip } = await import('./NativeQueuedFollowUpsStrip');

  const items = resolveNativeQueuedFollowUps({
    session: {
      state: 'running',
      generation: 'gen-1',
      capabilities: {
        modes: ['default'],
        streaming: true,
        tools: true,
        approvals: true,
        questions: true,
        interrupt: true,
        resume: true,
        steer: true,
        cancelQueued: true,
      },
    },
    localCommand: {
      commandId: 'cmd-local',
      generation: 'gen-1',
      text: 'Local pending message',
    },
    receipts: [
      {
        generation: 'gen-1',
        commandId: 'cmd-remote',
        state: 'pending',
        submitted: false,
        accepted: false,
        queued: true,
        text: 'Inspect flaky checkout test\nSecond line details',
        textTruncated: true,
        attachmentCount: 2,
      },
      {
        generation: 'gen-1',
        commandId: 'cmd-local',
        state: 'pending',
        submitted: false,
        accepted: false,
        queued: true,
      },
      {
        generation: 'gen-1',
        commandId: 'cmd-legacy',
        state: 'pending',
        submitted: false,
        accepted: false,
        queued: true,
      },
    ],
    events: [],
  });

  const markup = renderToStaticMarkup(
    React.createElement(NativeQueuedFollowUpsStrip, {
      items,
      disabled: false,
      hideLocalPending: true,
      onSteer: () => {},
      onCancel: () => {},
    }),
  );

  assert.match(markup, /companion-native-queued-strip/);
  assert.match(markup, /companion-native-queued-toggle/);
  assert.match(markup, /companion-native-queued-origin/);
  assert.match(markup, /Other client/);
  assert.match(markup, /Inspect flaky checkout test/);
  assert.match(markup, /companion-native-queued-attachments/);
  assert.match(markup, /2 attachments/);
  assert.match(markup, /companion-native-queued-strip-steer/);
  assert.match(markup, /companion-native-queued-strip-cancel/);
  // Local pending item is hidden when already shown in NativePendingMessageCard.
  assert.doesNotMatch(markup, /Local pending message/);
  // Legacy remote receipt renders graceful fallback + hint without toggle.
  assert.match(markup, /Queued follow-up from another client/);
  assert.match(
    markup,
    new RegExp(NATIVE_QUEUED_LEGACY_HINT.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')),
  );
  // Collapsed by default: full second line is not rendered until expanded.
  assert.doesNotMatch(markup, /Second line details/);
});

test('NativeQueuedFollowUpsStrip expands full prompt text and truncation notice when toggled', async () => {
  const originalUseState = React.useState;
  // Stub useState to return expanded=true for cmd-remote-1 on initial render.
  let restored = false;
  const restore = () => {
    if (!restored) {
      React.useState = originalUseState;
      restored = true;
    }
  };
  try {
    let stateCalls = 0;
    React.useState = ((initial: unknown) => {
      stateCalls += 1;
      if (stateCalls === 1) {
        return [{ 'cmd-remote-1': true }, () => {}];
      }
      return originalUseState(initial);
    }) as typeof React.useState;

    const { NativeQueuedFollowUpsStrip } = await import('./NativeQueuedFollowUpsStrip');
    const expandedMarkup = renderToStaticMarkup(
      React.createElement(NativeQueuedFollowUpsStrip, {
        items: [makeItem({ textTruncated: true, attachmentCount: 1 })],
        disabled: true,
        onSteer: () => {},
        onCancel: () => {},
      }),
    );

    assert.match(expandedMarkup, /companion-native-queued-full-text/);
    assert.match(expandedMarkup, /Run mobile smoke tests\nCheck Android \+ iOS builds/);
    assert.match(expandedMarkup, /companion-native-queued-truncated/);
    assert.match(expandedMarkup, /Queued prompt preview truncated at 4 KiB\./);
    assert.match(expandedMarkup, /1 attachment/);
    assert.match(expandedMarkup, /data-testid="companion-native-queued-strip-steer"[^>]*disabled/);
    assert.match(expandedMarkup, /data-testid="companion-native-queued-strip-cancel"[^>]*disabled/);
  } finally {
    restore();
  }

  // Empty or local-only with hideLocalPending renders null cleanly.
  const { NativeQueuedFollowUpsStrip } = await import('./NativeQueuedFollowUpsStrip');
  const emptyMarkup = renderToStaticMarkup(
    React.createElement(NativeQueuedFollowUpsStrip, {
      items: [makeItem({ commandId: 'cmd-local', isLocal: true })],
      disabled: false,
      hideLocalPending: true,
      onCancel: () => {},
    }) as ReactElement,
  );
  assert.equal(emptyMarkup, '');
});
