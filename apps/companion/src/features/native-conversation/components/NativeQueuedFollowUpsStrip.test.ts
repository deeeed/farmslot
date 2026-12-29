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
  value?: string;
  onPress?: () => void;
  style?: unknown;
}

const pressHandlers = new Map<string, () => void>();
const stylesById = new Map<string, unknown>();

function primitive(tag: string) {
  return ({ children, testID, disabled, value, onPress, style }: PrimitiveProps) => {
    if (testID) stylesById.set(testID, style);
    if (testID && onPress) pressHandlers.set(testID, onPress);
    return React.createElement(tag, { 'data-testid': testID, disabled, value }, children);
  };
}

mock.module('react-native', {
  namedExports: {
    Image: primitive('img'),
    Pressable: primitive('button'),
    ScrollView: primitive('section'),
    StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 0.5 },
    Text: primitive('span'),
    TextInput: primitive('textarea'),
    useWindowDimensions: () => ({ height: 1000, width: 400 }),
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
    inlineEditable: false,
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
  // This client's own queued message is listed with the others.
  assert.match(markup, /Local pending message/);
  // Legacy remote receipt renders graceful fallback + hint without toggle.
  assert.match(markup, /Queued follow-up from another client/);
  assert.match(
    markup,
    new RegExp(NATIVE_QUEUED_LEGACY_HINT.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')),
  );
  // Collapsed by default: full second line is not rendered until expanded.
  assert.doesNotMatch(markup, /Second line details/);
  // One compact header count; no per-row QUEUED pill or default delivery subtitle.
  assert.match(markup, /Queued \(3\)/);
  assert.doesNotMatch(markup, />QUEUED</);
  assert.doesNotMatch(markup, /Queued for the next turn/);
  assert.doesNotMatch(markup, /companion-native-queued-status/);

  // Steer button targets the first queued remote command cleanly.
  pressHandlers.get('companion-native-queued-strip-steer')?.();
  assert.deepEqual(steered, ['cmd-remote']);
  const emptyMarkup = renderToStaticMarkup(
    React.createElement(NativeQueuedFollowUpsStrip, {
      items: [],
      disabled: false,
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

test('NativeQueuedFollowUpsStrip renders Steer all (N) for >= 2 items, inline edit button, and inline editor with error', async () => {
  const { NativeQueuedFollowUpsStrip, QueuedFollowUpRow } =
    await import('./NativeQueuedFollowUpsStrip');
  pressHandlers.clear();

  const items = [
    makeItem({ commandId: 'q-1', text: 'First queued', inlineEditable: true, steerable: true }),
    makeItem({ commandId: 'q-2', text: 'Second queued', inlineEditable: true, steerable: false }),
  ];
  const steeredAll: string[][] = [];

  // Single item keeps the count header without Steer all; >= 2 shows Steer all (2) with FIFO items.
  const singleMarkup = renderToStaticMarkup(
    React.createElement(NativeQueuedFollowUpsStrip, {
      items: items.slice(0, 1),
      disabled: false,
      onCancel: () => {},
      onEdit: async () => ({ ok: true as const }),
      onSteerAll: (entries) => steeredAll.push(entries.map((e) => e.commandId)),
    }),
  );
  assert.match(singleMarkup, /Queued \(1\)/);
  assert.doesNotMatch(singleMarkup, /companion-native-queued-steer-all/);
  assert.match(singleMarkup, /companion-native-queued-strip-edit/);

  const multiMarkup = renderToStaticMarkup(
    React.createElement(NativeQueuedFollowUpsStrip, {
      items,
      disabled: false,
      onCancel: () => {},
      onEdit: async () => ({ ok: true as const }),
      onSteerAll: (entries) => steeredAll.push(entries.map((e) => e.commandId)),
    }),
  );
  assert.match(multiMarkup, /companion-native-queued-header/);
  assert.match(multiMarkup, /Queued \(2\)/);
  assert.match(multiMarkup, /companion-native-queued-steer-all/);
  assert.match(multiMarkup, /Steer all \(2\)/);

  pressHandlers.get('companion-native-queued-steer-all')?.();
  assert.deepEqual(steeredAll, [['q-1', 'q-2']]);

  // A steering row shows its non-default delivery status.
  const steeringMarkup = renderToStaticMarkup(
    React.createElement(QueuedFollowUpRow, {
      item: makeItem({ deliveryLabel: 'Interrupting turn to send next' }),
      expanded: false,
      disabled: false,
      onToggle: () => {},
      onCancel: () => {},
    }),
  );
  assert.match(
    steeringMarkup,
    /data-testid="companion-native-queued-status"[^>]*>Interrupting turn to send next/,
  );

  // Inline editor renders TextInput, Save, Cancel, and inline conflict error.
  let saved = 0;
  let cancelledEdit = 0;
  const editingMarkup = renderToStaticMarkup(
    React.createElement(QueuedFollowUpRow, {
      item: items[0]!,
      expanded: false,
      disabled: false,
      editState: {
        commandId: 'q-1',
        draft: 'Updated mobile prompt',
        saving: false,
        error: 'Queued message already started or was removed',
      },
      onToggle: () => {},
      onCancel: () => {},
      onEditDraftChange: () => {},
      onEditSave: () => {
        saved += 1;
      },
      onEditCancel: () => {
        cancelledEdit += 1;
      },
    }),
  );
  assert.match(editingMarkup, /companion-native-queued-edit-input/);
  assert.match(editingMarkup, /companion-native-queued-edit-save/);
  assert.match(editingMarkup, /companion-native-queued-edit-cancel/);
  assert.match(editingMarkup, /companion-native-queued-edit-error/);
  assert.match(editingMarkup, /Queued message already started or was removed/);

  pressHandlers.get('companion-native-queued-edit-save')?.();
  pressHandlers.get('companion-native-queued-edit-cancel')?.();
  assert.equal(saved, 1);
  assert.equal(cancelledEdit, 1);
});

test('queued image messages show their files, in an area that cannot push the input away', async () => {
  const { NativeQueuedFollowUpsStrip } = await import('./NativeQueuedFollowUpsStrip');
  const image = (attachmentId: string, filename: string) => ({
    attachmentId,
    filename,
    kind: 'image' as const,
    mimeType: 'image/png' as const,
    byteLength: 2048,
  });
  const own = { text: undefined, attachmentCount: 1, isLocal: true };
  const markup = renderToStaticMarkup(
    React.createElement(NativeQueuedFollowUpsStrip, {
      items: [
        makeItem({ ...own, commandId: 'q-1' }),
        makeItem({ ...own, commandId: 'q-2' }),
        makeItem({ commandId: 'q-3', attachmentCount: 1 }),
      ],
      attachments: { 'q-1': [image('a-1', 'before.png')], 'q-2': [image('a-2', 'after.png')] },
      attachmentPreviewUris: { 'a-1': 'file:///before.png' },
      disabled: false,
      onCancel: () => {},
    }),
  );
  assert.match(markup, /before\.png/);
  assert.match(markup, /after\.png/);
  assert.equal(markup.match(/<img/g)?.length, 1, 'a thumbnail where this device still has one');
  assert.equal(markup.match(/companion-native-queued-attachments/g)?.length, 1, 'others: a count');
  assert.deepEqual(stylesById.get('companion-native-queued-rows'), { maxHeight: 220 });
});

test('messages on their way follow the queued ones, and each unconfirmed one has Retry and Dismiss', async () => {
  const { NativeQueuedFollowUpsStrip } = await import('./NativeQueuedFollowUpsStrip');
  pressHandlers.clear();
  const calls: string[] = [];
  const item = (commandId: string, state: 'sending' | 'unconfirmed') => ({
    commandId,
    text: commandId,
    attachmentCount: 0,
    state,
    deliveryLabel: state === 'sending' ? 'Sending…' : 'Delivery unconfirmed',
    ...(state === 'unconfirmed' ? { error: 'Request timed out' } : {}),
  });
  const render = (outbox: ReturnType<typeof item>[], items: NativeQueuedFollowUp[] = []) =>
    renderToStaticMarkup(
      React.createElement(NativeQueuedFollowUpsStrip, {
        items,
        outbox,
        disabled: false,
        onCancel: () => undefined,
        onRetry: (id) => void calls.push(`retry ${id}`),
        onDismiss: (id) => void calls.push(`dismiss ${id}`),
      }),
    );

  const sending = render([item('first', 'sending')]);
  assert.match(sending, /Sending…/);
  assert.doesNotMatch(sending, /outbox-retry|outbox-dismiss/);

  const mixed = render([item('lost', 'unconfirmed'), item('next', 'sending')], [makeItem()]);
  assert.match(mixed, /Queued \(3\)/);
  assert.match(mixed, /Run mobile smoke tests[\s\S]*lost[\s\S]*Request timed out[\s\S]*next/);
  assert.equal(mixed.match(/companion-native-outbox-retry/g)?.length, 1);
  pressHandlers.get('companion-native-outbox-retry')?.();
  pressHandlers.get('companion-native-outbox-dismiss')?.();
  assert.deepEqual(calls, ['retry lost', 'dismiss lost']);
});
