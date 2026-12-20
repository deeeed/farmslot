import assert from 'node:assert/strict';
import test, { mock } from 'node:test';

import React, { type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import {
  type DropItem,
  type NativeSessionInfo,
  type NativeSessionWorkLinks,
  resolveSessionWorkLinkDrops,
  sessionWorkLinkItems,
} from '@farmslot/protocol';

interface PrimitiveProps {
  children?: ReactNode;
  testID?: string;
  onPress?: () => void;
}

const pressHandlers = new Map<string, () => void>();

// Platform stub: react-native primitives render as plain elements so the markup can be read.
mock.module('react-native', {
  namedExports: {
    Pressable: ({ children, testID, onPress }: PrimitiveProps) => {
      if (testID && onPress) pressHandlers.set(testID, onPress);
      return React.createElement('button', { 'data-testid': testID }, children);
    },
    StyleSheet: { create: (styles: unknown) => styles },
    Text: ({ children, testID }: PrimitiveProps) =>
      React.createElement('span', { 'data-testid': testID }, children),
    View: ({ children, testID }: PrimitiveProps) =>
      React.createElement('div', { 'data-testid': testID }, children),
  },
});
mock.module('@expo/vector-icons', {
  namedExports: { Ionicons: () => React.createElement('i') },
});

const AT = '2026-12-18T00:00:00.000Z';
const NO_LINKS: NativeSessionWorkLinks = { prs: [], tickets: [], runIds: [], dropIds: [] };
const dropId = (n: number) => `${n.toString(16).padStart(8, '0')}-drop`;

async function cardMarkup(workLinks: NativeSessionWorkLinks) {
  const { NativeSessionCard } = await import('../../workers/components/NativeSessionCard');
  const session: NativeSessionInfo = {
    id: 'sess-1',
    generation: 'gen-1',
    hostPid: 1,
    ownerPrincipalId: 'operator',
    executionNodeId: 'local',
    runner: 'claude',
    cwd: '/tmp',
    executable: '/bin/claude',
    version: '1',
    model: 'm',
    mode: 'default',
    accountMode: 'native',
    approvalMode: 'ask',
    state: 'idle',
    nativeSessionId: 'native-1',
    accountContextId: 'account-1',
    capabilities: {
      modes: ['default'],
      approvalModes: ['ask'],
      streaming: true,
      tools: true,
      approvals: true,
      questions: false,
      interrupt: true,
      resume: true,
      contextCompaction: false,
    },
    workLinks,
  };
  return renderToStaticMarkup(
    React.createElement(NativeSessionCard, {
      session,
      lanes: {
        count: 2,
        rollup: { total: 2, active: 2, running: 0, attention: 0, status: 'idle' },
      },
      watched: false,
      onPress: () => {},
      onToggleWatch: () => {},
    }),
  );
}

test('session card folds drops into one count chip beside lanes', async () => {
  const none = await cardMarkup({ ...NO_LINKS, runIds: ['run-1'] });
  assert.match(none, /2 lanes/);
  assert.doesNotMatch(none, /drop/);
  const one = await cardMarkup({ ...NO_LINKS, dropIds: [dropId(1)] });
  assert.match(one, /2 lanes<\/span><span[^>]*>1 drop<\/span>/);
  const many = await cardMarkup({
    ...NO_LINKS,
    tickets: [{ tracker: 'jira', key: 'ABC-1', source: 'manual', attachedAt: AT }],
    dropIds: Array.from({ length: 28 }, (_, i) => dropId(i)),
  });
  assert.match(many, /28 drops<\/span><span[^>]*>ABC-1/);
  assert.doesNotMatch(many, /drop 0000/);
});

test('linked-work rows show resolved drop label, kind and age, and keep open and remove', async () => {
  const { NativeLinkRow } = await import('./NativeLinkRow');
  const drops: DropItem[] = [
    {
      id: dropId(1),
      kind: 'artifact',
      text: '',
      label: 'Release board',
      principalId: 'p',
      createdAt: new Date(Date.now() - 3 * 3_600_000).toISOString(),
      artifact: { contentType: 'text/markdown', byteLength: 1, sha256: 'x', path: '/p' },
    },
  ];
  const rows = resolveSessionWorkLinkDrops(
    sessionWorkLinkItems({ ...NO_LINKS, dropIds: [dropId(1), dropId(2)] }),
    drops,
  );
  const opened: string[] = [];
  const removed: unknown[] = [];
  const render = (editing: boolean) =>
    rows
      .map((row) =>
        renderToStaticMarkup(
          React.createElement(NativeLinkRow, {
            row,
            editing,
            busy: false,
            onOpen: (item) => opened.push(item.id),
            onRemove: (remove) => removed.push(remove),
          }),
        ),
      )
      .join('');
  assert.doesNotMatch(render(false), /Remove/);
  const markup = render(true);
  assert.match(markup, /Release board[\s\S]*MD · 3h ago[\s\S]*Remove/);
  assert.match(markup, /drop 00000002/);
  for (const id of [dropId(1), dropId(2)]) {
    pressHandlers.get(`companion-native-link-open-drop:${id}`)?.();
    pressHandlers.get(`companion-native-link-remove-drop:${id}`)?.();
  }
  assert.deepEqual(opened, [dropId(1), dropId(2)]);
  assert.deepEqual(removed, [{ dropIds: [dropId(1)] }, { dropIds: [dropId(2)] }]);
});
