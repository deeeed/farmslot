// The queue screen, its sheet and the edit hook as a phone runs them, over a gateway held by the
// test. Only native UI, the review picker and the network are stand-ins.
import assert from 'node:assert/strict';
import { mock, test } from 'node:test';

import React, { act, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { create } from 'zustand';

import { Methods, type QueueItem, type SourcesStatusResult } from '@farmslot/protocol';
import type { ResourceQuery, ResourceQueryState } from '@farmslot/protocol/client-cache';
import type { ReviewDispatchViewModel } from '@farmslot/review-dispatch';

import { bottomSheetStub } from '../../components/bottom-sheet.fixtures';
import {
  collapsibleHeaderScrollStub,
  collapsibleHeaderStub,
} from '../../components/collapsible-header.fixtures';
import { installMinimalDom } from '../../components/minimal-dom.fixtures';
import { settle } from '../../components/wait-for.fixtures';
import { testFeedback } from '../../lib/feedback.fixtures';

interface Control {
  children?: ReactNode;
  testID?: string;
  disabled?: boolean;
  editable?: boolean;
  value?: string;
  onPress?: () => void;
  onChangeText?: (text: string) => void;
}
const controls = new Map<string, Control>();
function Box(props: Control) {
  const { testID } = props;
  React.useLayoutEffect(() => {
    if (!testID) return undefined;
    controls.set(testID, props);
    return () => void controls.delete(testID);
  });
  return React.createElement('div', {}, props.children);
}
const Nothing = () => null;

Object.assign(globalThis, { __DEV__: false });
mock.module('react-native', {
  namedExports: {
    ActivityIndicator: Nothing,
    Platform: { OS: 'android', select: (options: { android?: unknown }) => options.android },
    Pressable: Box,
    StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1 },
    Text: Box,
    TextInput: Box,
    View: Box,
  },
});
interface ListProps {
  data: QueueItem[];
  renderItem: (row: { item: QueueItem }) => ReactNode;
}
mock.module('react-native-reanimated', {
  defaultExport: {
    FlatList: ({ data, renderItem }: ListProps) =>
      data.map((item) =>
        React.createElement(React.Fragment, { key: item.id }, renderItem({ item })),
      ),
  },
});
mock.module('@expo/vector-icons', { namedExports: { Ionicons: Nothing } });
mock.module('../../components/CollapsibleHeader', { namedExports: collapsibleHeaderStub(Box) });
mock.module('../../components/use-collapsible-header-scroll', {
  namedExports: collapsibleHeaderScrollStub(),
});
mock.module('../../components/FallbackHeaderBack', { namedExports: { HeaderBackButton: Nothing } });
mock.module('../../components/ResourceReadStatus', {
  namedExports: { ResourceReadStatus: Nothing },
});
mock.module('../../components/BottomSheet', { namedExports: bottomSheetStub(Box) });
mock.module('../../components/view-state', {
  namedExports: { useViewToggle: (_key: string, initial: boolean) => React.useState(initial) },
});
mock.module('../../farmslot/sources-cache-proof', {
  namedExports: { observeSourcesController: () => () => {} },
});
mock.module('../review-dispatch/ReviewDispatchPicker', {
  namedExports: {
    // Presses drop the plan's last review, as the picker's own remove button does.
    ReviewDispatchPicker: (props: { model: ReviewDispatchViewModel; onChange: () => void }) =>
      React.createElement(Box, {
        testID: 'drop-review',
        onPress: () => {
          props.model.removeRow(props.model.rows.at(-1)!.id);
          props.onChange();
        },
      }),
  },
});
const feedback = testFeedback();
mock.module('../../lib/feedback', { namedExports: feedback.module });

const item = (extra: Partial<QueueItem> = {}): QueueItem => ({
  id: 'q-1',
  flowType: 'fix-bug',
  project: 'wallet',
  ticketOrPr: 'WAL-1',
  status: 'queued',
  priority: 10,
  createdAt: '2026-01-01T00:00:00.000Z',
  allowedSlots: ['wal-1'],
  ...extra,
});

/** The gateway: its queue, and the refusal it gives next. */
let items: QueueItem[] = [];
let refusal = '';
/** Holds the gateway's answer to the next update. */
let answered: Promise<void> | undefined;
const updates: Record<string, unknown>[] = [];
const client = {
  async request(method: string, params: Record<string, unknown>) {
    assert.equal(method, Methods.DISPATCH_QUEUE_UPDATE);
    updates.push(params);
    if (answered) await answered;
    if (refusal) throw new Error(refusal);
    const { itemId, ...patch } = params;
    const saved = Object.fromEntries(
      Object.entries(patch).map(([key, value]) => [key, value ?? undefined]),
    );
    await publish(items.map((each) => (each.id === itemId ? { ...each, ...saved } : each)));
    return { item: items[0] };
  },
};
const connection = create(() => ({ client, status: 'connected', workspaceAccess: 'farm' }));
mock.module('../../store/connection', { namedExports: { useConnectionStore: connection } });
mock.module('../../store/fleet', {
  namedExports: {
    useFleetStore: create(() => ({
      fleet: {
        slots: [
          { slot: 'wal-1', project: 'wallet' },
          { slot: 'wal-2', project: 'wallet' },
          { slot: 'other-1', project: 'other' },
        ],
      },
    })),
  },
});
mock.module('../../lib/connection-authority', {
  namedExports: { currentFarmConnection: () => () => true },
});

const states = new Map<string, ResourceQueryState>();
const observers = new Set<() => void>();
const LOADING: ResourceQueryState = { status: 'loading' };
const cache = {
  /** As the app's cache does, hands over what it holds at once and again on every change. */
  observe(query: ResourceQuery<unknown>, listener: (state: ResourceQueryState) => void) {
    const tell = () => listener(cache.read(query));
    observers.add(tell);
    tell();
    return () => observers.delete(tell);
  },
  read: (query: ResourceQuery<unknown>) => states.get(query.method) ?? LOADING,
};
mock.module('../../lib/resource-cache', {
  namedExports: {
    getResourceCache: () => cache,
    getResourceWorkspaceAccess: () => 'farm',
    getResourceWorkspaceKey: () => 'farm-one',
    subscribeResourceCache: () => () => {},
  },
});

/** A farm with one source. Nothing is pinned or resolved. */
const sources: SourcesStatusResult = {
  configured: true,
  declarationRevision: 1,
  pinRevision: 1,
  declarations: [{ id: 'pack', kind: 'pack', repo: 'https://example.test/team/pack' }],
  effectiveSelections: [],
  resolutions: [],
  locks: [],
  pins: [],
  nodes: [],
  errors: [],
};
states.set(Methods.SOURCES_STATUS, { status: 'ready', data: sources, observedAt: 1 });

let render = () => {};
async function publish(
  next: QueueItem[],
  status: 'ready' | 'stale' = 'ready',
  backlog: 'ready' | 'stale' = status,
) {
  items = next;
  states.set(Methods.DISPATCH_QUEUE_LIST, { status, data: { items }, observedAt: 1 });
  states.set(Methods.BACKLOG_LIST, {
    status: backlog,
    data: { items: [{ id: 'bl-1' }] },
    observedAt: 1,
  });
  await act(async () => {
    for (const listener of observers) listener();
    render();
  });
}

const id = (name: string) => `companion-queue-edit-${name}`;
function control(name: string): Control {
  const found = controls.get(name);
  assert.ok(found, `${name} is on screen; there are ${[...controls.keys()].join(', ')}`);
  return found;
}
async function press(name: string) {
  const { disabled, onPress } = control(name);
  assert.ok(!disabled && onPress, `${name} can be pressed`);
  await act(async () => void onPress());
  await settle();
}
async function type(name: string, text: string) {
  const { editable, onChangeText } = control(id(name));
  assert.ok(editable !== false && onChangeText, `${name} takes text`);
  await act(async () => onChangeText(text));
}
const canSave = () => !control(id('save')).disabled;
const isOpen = () => controls.has(id('form'));

/** Opens the first item of a queue holding `queued`. */
async function open(queued: QueueItem) {
  controls.clear();
  updates.length = 0;
  refusal = '';
  render = () => {};
  const { default: DispatchQueueScreen } = await import('./DispatchQueueScreen');
  const dom = installMinimalDom();
  const root = createRoot(dom.container);
  const actions = { back() {}, retry: () => undefined };
  render = () =>
    root.render(
      React.createElement(DispatchQueueScreen, {
        screen: {
          state: {
            items,
            observation: { status: 'ready' as const, data: { items }, observedAt: 1 },
            canRetry: true,
            canRead: true,
            bottomPadding: 0,
          },
          actions,
        },
      }),
    );
  answered = undefined;
  await publish([queued]);
  await press(`companion-queue-${queued.id}`);
  assert.ok(isOpen(), 'a press on the card opens it');
  return {
    text: () => dom.container.textContent ?? '',
    [Symbol.dispose]() {
      act(() => root.unmount());
      dom.restore();
    },
  };
}

test('a press opens the item, and one request saves only what changed', async () => {
  using screen = await open(item({ runner: 'codex', initialContext: 'Keep the spinner.' }));
  assert.match(screen.text(), /Fixed when queued.*codex.*Keep the spinner\./s);
  assert.equal(canSave(), false, 'nothing to save yet');
  assert.ok(!controls.has(id('slot-other-1')), 'a slot of another project is not offered');

  await type('label', '  Faster unlock ');
  await type('priority', '3');
  await press(id('slot-wal-2'));
  await press(id('save'));
  assert.deepEqual(updates, [
    { itemId: 'q-1', label: 'Faster unlock', priority: 3, allowedSlots: ['wal-1', 'wal-2'] },
  ]);
  assert.equal(isOpen(), false, 'a save closes the sheet');
  assert.match(screen.text(), /Faster unlock.*Priority 3/s);

  // Opened again, it holds what was saved; an emptied slot list is sent as null.
  await press('companion-queue-q-1');
  assert.equal(control(id('label')).value, 'Faster unlock');
  await press(id('slot-wal-1'));
  await press(id('slot-wal-2'));
  await press(id('save'));
  assert.deepEqual(updates.at(-1), { itemId: 'q-1', allowedSlots: null });
});

test('an invalid edit says why and cannot be saved, and cancel sends nothing', async () => {
  using screen = await open(item());
  for (const priority of ['', '0', '-2', '1.5', 'soon']) {
    await type('priority', priority);
    assert.match(screen.text(), /Priority must be a whole number of 1 or more\./);
    assert.equal(canSave(), false);
  }
  await press(id('cancel'));
  assert.equal(isOpen(), false);
  await press('companion-queue-q-1');
  assert.equal(control(id('priority')).value, '10', 'the abandoned edit is gone');
  assert.deepEqual(updates, []);
});

test('a refusal from the gateway stays on screen with the edit', async () => {
  using screen = await open(item());
  refusal = 'Selected slots are outside the declared workflow execution policy';
  await press(id('slot-wal-2'));
  await press(id('save'));
  assert.ok(isOpen());
  assert.ok(screen.text().includes(refusal));
  refusal = '';
  await press(id('save'));
  assert.deepEqual(updates.at(-1), { itemId: 'q-1', allowedSlots: ['wal-1', 'wal-2'] });
  assert.equal(isOpen(), false);
});

test('an unedited form follows the queue, and an edited one asks before losing its draft', async () => {
  using screen = await open(item());
  await publish([item({ priority: 20 })]);
  assert.equal(control(id('priority')).value, '20');

  await type('label', 'Mine');
  await publish([item({ priority: 30 })]);
  assert.match(screen.text(), /This item changed while you were editing it\./);
  assert.equal(canSave(), false);
  assert.equal(control(id('label')).value, 'Mine');
  await press(id('reload'));
  assert.equal(control(id('label')).value, '');
  assert.equal(control(id('priority')).value, '30');
});

const assertLocked = (text: string, reason: RegExp) => {
  assert.match(text, reason);
  assert.equal(control(id('label')).editable, false);
  assert.equal(canSave(), false);
};

test('an item that left the queue or is only saved offline is locked', async () => {
  using screen = await open(item());
  await publish([item({ status: 'dispatching' })]);
  assertLocked(screen.text(), /already dispatching/);
  await publish([]);
  assertLocked(screen.text(), /no longer queued/);
  await publish([item()], 'stale');
  assertLocked(screen.text(), /waits for a current read/);
});

test('an item whose backlog item is gone opens locked', async () => {
  using screen = await open(item({ backlogItemId: 'bl-gone' }));
  assertLocked(screen.text(), /backlog item is gone/);
});

test('a linked item waits for a current backlog, which decides whether it is orphaned', async () => {
  const linked = item({ backlogItemId: 'bl-1' });
  using screen = await open(linked);
  await type('label', 'Kept');
  assert.equal(canSave(), true);
  await publish([linked], 'ready', 'stale');
  assertLocked(screen.text(), /waits for a current read/);
});

test('a save that ends after its sheet was dismissed leaves the next item open', async () => {
  using _screen = await open(item());
  const other = item({ id: 'q-2', ticketOrPr: 'WAL-2', priority: 20 });
  await publish([item(), other]);
  for (const refused of ['', 'Queue item is claimed']) {
    let release = () => {};
    answered = new Promise((resolve) => (release = resolve));
    refusal = refused;
    await press('companion-queue-q-1');
    await type('label', `Late ${refused}`);
    await press(id('save'));
    await press(id('cancel'));
    await press('companion-queue-q-2');
    await type('label', 'Draft of the second');
    await act(async () => {
      release();
      await answered;
      await new Promise((resolve) => setImmediate(resolve));
    });
    assert.equal(control(id('label')).value, 'Draft of the second');
    assert.equal(feedback.toasts.getSnapshot().at(-1)?.message, refused || undefined);
    await press(id('cancel'));
  }
});

test('a parked run at priority 0 can be renamed', async () => {
  using _screen = await open(item({ kind: 'restore', priority: 0 }));
  await type('label', 'Later');
  await press(id('save'));
  assert.deepEqual(updates, [{ itemId: 'q-1', label: 'Later' }]);
});

test('the slot a failed dispatch tried is not a pin, so picking it is saved', async () => {
  using _screen = await open(Object.assign(item({ slotId: 'wal-1' }), { requestedSlotId: null }));
  await press(id('pin-wal-1'));
  await press(id('save'));
  assert.deepEqual(updates, [{ itemId: 'q-1', slotId: 'wal-1' }]);
});

test('a source takes a full commit or a pushed branch, and says which it saves', async () => {
  const commit = 'c'.repeat(40);
  using screen = await open(item());
  await press('sources-open');
  const ref = 'source-pack-branch';
  const enter = (text: string) => act(async () => control(ref).onChangeText?.(text));
  await enter(commit.slice(0, 7) + '..');
  assert.equal(canSave(), false, 'neither a branch nor a full commit');
  await enter(commit);
  await press(id('save'));
  await press('companion-queue-q-1');
  await press('sources-open');
  assert.equal(control(ref).value, commit);
  await enter('feature/unlock');
  await press(id('save'));
  assert.deepEqual(
    updates.map((update) => update.sourceSelections),
    [
      [{ sourceId: 'pack', selection: 'commit', ref: commit }],
      [{ sourceId: 'pack', selection: 'branch', ref: 'feature/unlock' }],
    ],
  );
  assert.ok(!screen.text().includes('Select a full'));
});

test('a parked run can go back to priority 0 and other work cannot', async () => {
  for (const [kind, saves] of [
    ['restore', true],
    ['dispatch', false],
  ] as const) {
    using _screen = await open(item({ kind }));
    await type('priority', '0');
    assert.equal(canSave(), saves);
  }
});

test('dropping the last planned review clears the plan', async () => {
  using _screen = await open(
    item({ reviewSequence: [{ runner: 'codex', model: null, effort: null, mode: 'cold' }] }),
  );
  await press('drop-review');
  await press(id('save'));
  assert.equal(updates.length, 1);
  assert.equal(updates[0].reviewSequence, null);
});

test('dropping one review keeps the lineage a COLD one was queued with', async () => {
  const cold = { runner: 'codex', model: null, effort: null, mode: 'cold' as const };
  const lineage = { reviewId: 'r1', familyId: 'f1' };
  using _screen = await open(
    item({
      reviewSequence: [cold, { ...cold, runner: 'claude' }],
      reviewSequenceContext: { reviewLineages: [lineage, null] },
    }),
  );
  await press('drop-review');
  await press(id('save'));
  assert.deepEqual(updates, [
    { itemId: 'q-1', reviewSequence: [cold], reviewSequenceContext: { reviewLineages: [lineage] } },
  ]);
});
