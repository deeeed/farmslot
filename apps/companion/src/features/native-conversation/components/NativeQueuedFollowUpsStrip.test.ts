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

const pressHandlers = new Map<string, () => void>();

function primitive(tag: string) {
  return ({ children, testID, disabled, onPress }: PrimitiveProps) => {
    if (testID && onPress) pressHandlers.set(testID, onPress);
    return React.createElement(tag, { 'data-testid': testID, disabled }, children);
  };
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
  pressHandlers.clear();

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

  const steered: string[] = [];
  const cancelled: string[] = [];
  const markup = renderToStaticMarkup(
    React.createElement(NativeQueuedFollowUpsStrip, {
      items,
      disabled: false,
      hideLocalPending: true,
      onSteer: (item) => steered.push(item.commandId),
      onCancel: (item) => cancelled.push(item.commandId),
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

  // Steer button targets the first queued remote command cleanly.
  pressHandlers.get('companion-native-queued-strip-steer')?.();
  assert.deepEqual(steered, ['cmd-remote']);
  // Empty or local-only with hideLocalPending renders null cleanly.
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

test('pressing companion-native-queued-toggle expands full prompt text and truncation notice', async () => {
  const { QueuedFollowUpRow, toggleQueuedFollowUpExpanded } =
    await import('./NativeQueuedFollowUpsStrip');
  pressHandlers.clear();

  let expandedById: Readonly<Record<string, boolean>> = {};
  const item = makeItem({ textTruncated: true, attachmentCount: 1 });
  const steered: string[] = [];
  const cancelled: string[] = [];

  const collapsedMarkup = renderToStaticMarkup(
    React.createElement(QueuedFollowUpRow, {
      item,
      expanded: Boolean(expandedById[item.commandId]),
      disabled: false,
      onToggle: (id) => {
        expandedById = toggleQueuedFollowUpExpanded(expandedById, id);
      },
      onSteer: (entry) => steered.push(entry.commandId),
      onCancel: (entry) => cancelled.push(entry.commandId),
    }),
  );
  assert.doesNotMatch(collapsedMarkup, /companion-native-queued-full-text/);
  assert.doesNotMatch(collapsedMarkup, /Check Android \+ iOS builds/);

  // Press the rendered toggle button and re-render with updated expanded state.
  const togglePress = pressHandlers.get('companion-native-queued-toggle');
  assert.ok(togglePress);
  togglePress();
  assert.equal(expandedById[item.commandId], true);

  const expandedMarkup = renderToStaticMarkup(
    React.createElement(QueuedFollowUpRow, {
      item,
      expanded: Boolean(expandedById[item.commandId]),
      disabled: true,
      onToggle: (id) => {
        expandedById = toggleQueuedFollowUpExpanded(expandedById, id);
      },
      onSteer: (entry) => steered.push(entry.commandId),
      onCancel: (entry) => cancelled.push(entry.commandId),
    }),
  );
  assert.match(expandedMarkup, /companion-native-queued-full-text/);
  assert.match(expandedMarkup, /Run mobile smoke tests\nCheck Android \+ iOS builds/);
  assert.match(expandedMarkup, /companion-native-queued-truncated/);
  assert.match(expandedMarkup, /Queued prompt preview truncated at 4 KiB\./);
  assert.match(expandedMarkup, /1 attachment/);
  assert.match(expandedMarkup, /data-testid="companion-native-queued-strip-steer"[^>]*disabled/);
  assert.match(expandedMarkup, /data-testid="companion-native-queued-strip-cancel"[^>]*disabled/);

  // Pressing toggle again collapses the row back.
  pressHandlers.get('companion-native-queued-toggle')?.();
  assert.equal(expandedById[item.commandId], false);
  pressHandlers.get('companion-native-queued-strip-steer')?.();
  pressHandlers.get('companion-native-queued-strip-cancel')?.();
  assert.deepEqual(steered, ['cmd-remote-1']);
  assert.deepEqual(cancelled, ['cmd-remote-1']);
});
