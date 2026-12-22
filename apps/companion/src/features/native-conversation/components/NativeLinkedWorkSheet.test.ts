import assert from 'node:assert/strict';
import test, { mock } from 'node:test';
import { setImmediate } from 'node:timers/promises';

import React, { act, type ReactNode, useLayoutEffect } from 'react';
import { createRoot } from 'react-dom/client';

import type {
  DropItem,
  NativeSessionInfo,
  NativeSessionLinksUpdateParams,
  NativeSessionWorkLinks,
} from '@farmslot/protocol';

import { bottomSheetStub } from '../../../components/bottom-sheet.fixtures';
import { installMinimalDom } from '../../../components/minimal-dom.fixtures';

interface PrimitiveProps {
  children?: ReactNode;
  testID?: string;
  disabled?: boolean;
  onPress?: () => void;
  onChangeText?: (text: string) => void;
}

/** Props of the elements on screen, by testID. */
const shown = new Map<string, PrimitiveProps>();
function Primitive({ children, ...rest }: PrimitiveProps) {
  const { testID } = rest;
  useLayoutEffect(() => {
    if (!testID) return;
    shown.set(testID, rest);
    return () => void shown.delete(testID);
  });
  return React.createElement('div', {}, children);
}
const press = (testID: string) =>
  act(async () => {
    const onPress = shown.get(testID)?.onPress;
    assert.ok(onPress, `${testID} is on screen`);
    onPress();
    // An update first imports the store; this later import settles after it, then the answer lands.
    await import('../../../store/connection');
    await setImmediate();
  });
const type = (testID: string, text: string) =>
  act(async () => shown.get(testID)?.onChangeText?.(text));
const shownIds = (prefix: string) =>
  [...shown.keys()].filter((testID) => testID.startsWith(`companion-native-${prefix}`));

// Platform stubs: react-native primitives render as plain elements so the screen can be read.
mock.module('react-native', {
  namedExports: {
    Linking: { openURL: async () => undefined },
    Pressable: Primitive,
    StyleSheet: { create: (styles: unknown) => styles },
    Text: Primitive,
    TextInput: Primitive,
    View: Primitive,
  },
});
mock.module('../../../components/BottomSheet', { namedExports: bottomSheetStub(Primitive) });
mock.module('../../../components/InlineSearchInput', {
  namedExports: { InlineSearchInput: Primitive },
});
mock.module('../../../components/ui/SegmentedControl', {
  namedExports: { SegmentedControl: () => null },
});

const ids = (count: number) =>
  Array.from({ length: count }, (_, i) => `${i.toString(16).padStart(8, '0')}-drop`);
const drops: DropItem[] = ids(50).map((id, i) => ({
  id,
  kind: 'text',
  text: '',
  label: `Report ${i}`,
  principalId: 'p',
  createdAt: new Date(Date.now() - (60 - i) * 60_000).toISOString(),
}));
mock.module('../../clipboard/use-clips', {
  namedExports: { useDrops: () => ({ data: { drops } }) },
});

// Stubbed gateway port: records each update and answers with the next links.
const updates: Pick<NativeSessionLinksUpdateParams, 'add' | 'remove'>[] = [];
let answer: () => NativeSessionWorkLinks;
const client = {
  request: async (_method: string, params: NativeSessionLinksUpdateParams) => {
    updates.push({
      ...(params.add ? { add: params.add } : {}),
      ...(params.remove ? { remove: params.remove } : {}),
    });
    return { workLinks: answer() };
  },
};
mock.module('../../../store/connection', {
  namedExports: { useConnectionStore: { getState: () => ({ client }) } },
});

const links: NativeSessionWorkLinks = {
  prs: [],
  tickets: [],
  runIds: ['run-1'],
  dropIds: ids(50),
};

async function openSheet(workLinks: NativeSessionWorkLinks) {
  const { NativeLinkedWorkButton } = await import('./NativeLinkedWorkSheet');
  const { container, restore } = installMinimalDom();
  const root = createRoot(container);
  const session = { id: 's', executionNodeId: 'local', workLinks } as NativeSessionInfo;
  await act(async () => root.render(React.createElement(NativeLinkedWorkButton, { session })));
  await press('companion-native-links-toggle');
  // The drop list reader loads with the first open.
  await act(async () => void (await import('./NativeLinkedWorkRows')));
  return {
    text: () => container.textContent ?? '',
    close: async () => {
      await act(async () => root.unmount());
      restore();
    },
  };
}

test('browsing a long list: newest first, filtered and searched, with no removal controls', async () => {
  const sheet = await openSheet(links);
  assert.match(sheet.text(), /Linked work \(51\)[\s\S]*All 51Drops 50Runs 1/);
  assert.match(sheet.text(), /Runs 1Report 49[\s\S]*Report 48[\s\S]*Report 0[\s\S]*run run-1$/);
  assert.deepEqual(shownIds('link-remove'), []);
  assert.deepEqual(shownIds('link-form'), []);

  await press('companion-native-links-filter-run');
  assert.deepEqual(shownIds('link-open'), ['companion-native-link-open-run:run-1']);
  await press('companion-native-links-filter-all');
  await type('companion-native-links-search', 'report 48');
  assert.match(sheet.text(), /All 1Drops 1Runs 0Report 48/);
  await type('companion-native-links-search', 'zzz');
  assert.match(sheet.text(), /No linked work matches\.$/);
  await sheet.close();
});

test('Edit shows the removal controls and Done hides them', async () => {
  const sheet = await openSheet({ ...links, dropIds: [] });
  assert.deepEqual(shownIds('links-search'), []);
  await press('companion-native-links-edit');
  answer = () => ({ ...links, runIds: ['run-2'], dropIds: [] });
  await press('companion-native-link-remove-run:run-1');
  assert.deepEqual(updates.splice(0), [{ remove: { runIds: ['run-1'] } }]);
  assert.deepEqual(shownIds('link-remove'), ['companion-native-link-remove-run:run-2']);
  await press('companion-native-links-edit');
  assert.deepEqual(shownIds('link-remove'), []);
  await sheet.close();
});

test('removing the last link of the chosen kind goes back to All for good', async () => {
  const sheet = await openSheet(links);
  await press('companion-native-links-filter-run');
  await press('companion-native-links-edit');
  answer = () => ({ ...links, runIds: [] });
  await press('companion-native-link-remove-run:run-1');
  assert.equal(shownIds('link-open').length, 50);
  answer = () => links;
  await press(`companion-native-link-remove-drop:${ids(50)[49]}`);
  assert.equal(shownIds('link-open').length, 51);
  updates.length = 0;
  await sheet.close();
});

test('+ Add opens the form above the list; a rejected link keeps it, a saved one closes it', async () => {
  const sheet = await openSheet(links);
  await press('companion-native-links-add-toggle');
  assert.match(sheet.text(), /CloseLink work itemCancel[\s\S]*All 51/);
  await type('companion-native-link-input', '#');
  await press('companion-native-link-add');
  assert.equal(shownIds('link-error').length, 1);
  await press('companion-native-link-cancel');
  assert.deepEqual([...shownIds('link-form'), ...shownIds('link-error')], []);

  await press('companion-native-links-add-toggle');
  await type('companion-native-link-input', 'acme/app#7');
  answer = () => {
    throw new Error('Too many links');
  };
  await press('companion-native-link-add');
  assert.match(sheet.text(), /Link work item[\s\S]*Too many links/);
  answer = () => ({ ...links, runIds: ['run-1', 'run-2'] });
  await press('companion-native-link-add');
  assert.equal(updates.splice(0).length, 2);
  assert.deepEqual([...shownIds('link-form'), ...shownIds('link-error')], []);
  assert.match(sheet.text(), /Linked work \(52\)/);
  await sheet.close();
});

test('a session without links opens on the form', async () => {
  const sheet = await openSheet({ ...links, runIds: [], dropIds: [] });
  assert.match(sheet.text(), /Linked work \(0\)[\s\S]*Link work item[\s\S]*No linked work yet\.$/);
  assert.deepEqual(shownIds('links-edit'), []);
  await sheet.close();
});

test('drops the farm no longer has fold away below the live ones', async () => {
  const sheet = await openSheet({ ...links, dropIds: ['evicted-1', ...ids(2), 'evicted-2'] });
  assert.match(sheet.text(), /All 3Drops 2Runs 1Report 1[\s\S]*run run-1▸ 2 expired drops$/);
  await press('companion-native-links-folded');
  assert.match(sheet.text(), /▾ 2 expired dropsdrop evicted-drop evicted-$/);
  assert.equal(shown.get('companion-native-link-open-drop:evicted-1')?.disabled, true);
  assert.equal(shown.get(`companion-native-link-open-drop:${ids(1)[0]}`)?.disabled, false);
  await sheet.close();
});
