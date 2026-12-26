import assert from 'node:assert/strict';
import test, { mock, type TestContext } from 'node:test';
import { setImmediate } from 'node:timers/promises';

import React, { act, type ReactNode, useLayoutEffect } from 'react';
import { createRoot } from 'react-dom/client';

import type { NativeSessionEvent, NativeSessionInfo } from '@farmslot/protocol';
import { nativeTimeline } from '@farmslot/protocol/client-cache';

import { installMinimalDom } from '../../../components/minimal-dom.fixtures';

interface PrimitiveProps {
  children?: ReactNode;
  testID?: string;
  disabled?: boolean;
  value?: unknown;
  onPress?: () => void;
  onChangeText?: (text: string) => void;
  onValueChange?: (on: boolean) => void;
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
const act1 = (use: (props: PrimitiveProps) => void, testID: string) =>
  act(async () => {
    const target = shown.get(testID);
    assert.ok(target, `${testID} is on screen`);
    if (!target.disabled) use(target);
    await setImmediate();
  });
const press = (testID: string) => act1((props) => props.onPress?.(), testID);

mock.module('react-native', {
  namedExports: {
    Pressable: Primitive,
    ScrollView: Primitive,
    StyleSheet: { create: (styles: unknown) => styles },
    Switch: Primitive,
    Text: Primitive,
    TextInput: Primitive,
    View: Primitive,
  },
});

interface Call {
  method: string;
  params: unknown;
  answer: (error?: string) => void;
}
const calls: Call[] = [];
const connection = {
  status: 'connected',
  client: {
    request: (method: string, params: unknown) =>
      new Promise((resolve, reject) =>
        calls.push({
          method,
          params,
          answer: (error) => (error ? reject(new Error(error)) : resolve({})),
        }),
      ),
  },
};
mock.module('../../../store/connection', {
  namedExports: {
    useConnectionStore: (select: (state: typeof connection) => unknown) => select(connection),
  },
});
const catalog = { status: 'ready', data: { runners: [], contexts: [], fileRestore: true } };
mock.module('../use-native-target-catalog', {
  namedExports: { useNativeTargetCatalog: () => catalog },
});
mock.module('../../../components/view-state', {
  namedExports: { useViewChoice: () => [false, () => {}], useViewToggle: () => [false, () => {}] },
});
for (const [path, name] of [
  ['../../native-files/NativeDiffView', 'NativeDiffView'],
  ['../../native-files/NativeMarkdown', 'NativeMarkdown'],
  ['./NativeInteractiveCard', 'NativeInteractiveCard'],
  ['./NativeMessageAttachments', 'NativeMessageAttachments'],
  ['./NativeThinkingCard', 'NativeThinkingCard'],
])
  mock.module(path, { namedExports: { [name]: () => null } });
mock.module('../../native-files/use-native-turn-diff', {
  namedExports: { useNativeTurnDiff: () => ({ status: 'idle' }) },
});
mock.module('./NativeMessageActions', {
  namedExports: {
    NativeCopyableCard: ({ footer, children }: { footer?: ReactNode; children?: ReactNode }) =>
      React.createElement('div', {}, children, footer),
    NativeCopyButton: () => null,
    NativeLinkedText: ({ children }: { children?: ReactNode }) =>
      React.createElement('div', {}, children),
  },
});

const RESTORE = 'companion-native-file-restore';
const changes = {
  from: 'a1',
  to: 'b2',
  files: [{ path: 'a.txt', status: 'modified' as const, additions: 2, deletions: 1 }],
};
const event = (over: Partial<NativeSessionEvent>): NativeSessionEvent => ({
  sessionId: 's1',
  sequence: 4,
  type: 'turn.changes',
  at: '2026-01-01T00:00:00.000Z',
  generation: 'g1',
  changes,
  ...over,
});

function mount(t: TestContext) {
  const { container, restore } = installMinimalDom();
  const root = createRoot(container);
  t.after(async () => {
    await act(async () => root.unmount());
    restore();
  });
  return { container, root };
}

test('a turn is restored after asking, and its own entry undoes that', async (t) => {
  const { NativeTimelineCard } = await import('./NativeTimelineCard');
  const { container, root } = mount(t);
  const render = (over: Partial<NativeSessionEvent>, sessionState: NativeSessionInfo['state']) => {
    const [entry] = nativeTimeline([event(over)]);
    assert.ok(entry);
    return act(async () =>
      root.render(
        React.createElement(NativeTimelineCard, {
          entry,
          onDisclosure: () => {},
          workspace: { sessionId: 's1', executionNodeId: 'local', cwd: '/repo' },
          sessionState,
        }),
      ),
    );
  };

  await render({}, 'running');
  assert.equal(shown.get(RESTORE)?.disabled, true, 'locked during a turn');

  await render({}, 'idle');
  await press(RESTORE);
  assert.equal(calls.length, 0, 'asks first');
  assert.match(container.textContent ?? '', /Every later change is undone too/);
  await press(`${RESTORE}-cancel`);
  assert.equal(shown.has(`${RESTORE}-apply`), false);

  await press(RESTORE);
  await press(`${RESTORE}-apply`);
  assert.deepEqual(
    calls.map(({ method, params }) => [method, params]),
    [['native.session.restoreFiles', { sessionId: 's1', executionNodeId: 'local', sequence: 4 }]],
  );
  await act(async () => {
    calls[0].answer('Another open session (docs) uses this checkout');
    await setImmediate();
  });
  assert.match(container.textContent ?? '', /Another open session \(docs\) uses this checkout/);
  await press(`${RESTORE}-apply`);
  await act(async () => {
    calls[1].answer();
    await setImmediate();
  });
  assert.equal(shown.has(`${RESTORE}-apply`), false);

  await render({ type: 'files.restored', sequence: 5, data: { sequence: 4 } }, 'idle');
  assert.match(container.textContent ?? '', /Undo restore/);

  catalog.data.fileRestore = false;
  await render({}, 'idle');
  assert.equal(shown.has(RESTORE), false, 'hidden on an older gateway');
});

test('New worktree starts empty, names a base and a branch, and turns off', async (t) => {
  const { NativeWorktreeOption } = await import('./NativeWorktreeOption');
  const { root } = mount(t);
  const seen: unknown[] = [];
  const Host = () => {
    const [value, setValue] = React.useState<{ base?: string; branch?: string }>();
    return React.createElement(NativeWorktreeOption, {
      value,
      disabled: false,
      onChange: (next) => {
        seen.push(next);
        setValue(next);
      },
    });
  };
  await act(async () => root.render(React.createElement(Host)));
  const ID = 'companion-native-worktree';
  assert.equal(shown.has(`${ID}-base`), false);
  await act1((props) => props.onValueChange?.(true), ID);
  await act1((props) => props.onChangeText?.(' origin/main '), `${ID}-base`);
  await act1((props) => props.onChangeText?.('fix/login'), `${ID}-branch`);
  await act1((props) => props.onChangeText?.(''), `${ID}-base`);
  await act1((props) => props.onValueChange?.(false), ID);
  assert.deepEqual(seen, [
    {},
    { base: 'origin/main' },
    { base: 'origin/main', branch: 'fix/login' },
    { branch: 'fix/login' },
    undefined,
  ]);
});
