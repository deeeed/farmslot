import assert from 'node:assert/strict';
import test, { mock } from 'node:test';

import React, { type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

interface PrimitiveProps {
  children?: ReactNode;
  testID?: string;
  accessible?: boolean;
  accessibilityActions?: Array<{ name: string; label?: string }>;
  onPress?: () => void;
}

const openedExternalUrls: string[] = [];
const pushedRoutes: unknown[] = [];
let lastLinkPress: (() => void) | undefined;

mock.module('react-native', {
  namedExports: {
    Alert: { alert: () => {} },
    Linking: {
      openURL: async (url: string) => {
        openedExternalUrls.push(url);
        return true;
      },
    },
    Pressable: ({ children, testID, accessible, accessibilityActions }: PrimitiveProps) =>
      React.createElement(
        'div',
        {
          'data-testid': testID,
          'data-pressable': '1',
          'data-accessible': accessible === undefined ? 'default' : String(accessible),
          'data-a11y-actions': accessibilityActions?.map((action) => action.name).join(','),
        },
        children,
      ),
    StyleSheet: { create: (styles: unknown) => styles },
    Text: ({ children, testID, onPress }: PrimitiveProps) => {
      if (testID === 'companion-native-link' && onPress) lastLinkPress = onPress;
      return React.createElement('span', { 'data-testid': testID }, children);
    },
    View: ({ children, testID }: PrimitiveProps) =>
      React.createElement('div', { 'data-testid': testID }, children),
  },
});

mock.module('expo-router', {
  namedExports: {
    router: {
      push: (route: unknown) => {
        pushedRoutes.push(route);
      },
    },
  },
});

mock.module('../../../store/connection', {
  namedExports: {
    useConnectionStore: {
      getState: () => ({ gatewayUrl: 'wss://gateway.test/ws' }),
    },
  },
});

mock.module('../use-copy-text', {
  namedExports: {
    useCopyText: () => ({ copied: undefined, copy: async () => {} }),
  },
});

test('NativeCopyableCard exposes copy accessibility action on header without trapping nested controls in an accessible Pressable', async () => {
  const { NativeCopyableCard } = await import('./NativeMessageActions');

  const markup = renderToStaticMarkup(
    React.createElement(NativeCopyableCard, {
      id: 'msg-1',
      text: 'Hello world',
      roleLabel: 'You',
      testID: 'companion-native-entry-1',
      isUser: true,
      footer: React.createElement('button', { 'data-testid': 'nested-edit' }, 'Edit'),
      children: React.createElement(
        React.Fragment,
        null,
        React.createElement('span', {}, 'Hello world'),
        React.createElement('button', { 'data-testid': 'nested-show-all' }, 'Show all'),
      ),
    }),
  );

  // Outer card is a View (not a Pressable), so nested footer controls remain siblings.
  assert.match(markup, /^<div data-testid="companion-native-entry-1">/);
  // Header exposes the named 'copy' accessibility action for VoiceOver.
  assert.match(markup, /data-a11y-actions="copy"[^>]*><span>You<\/span>/);
  // Body long-press wrapper sets accessible={false} so nested Show all / links remain focusable.
  assert.match(markup, /data-pressable="1" data-accessible="false"><span>Hello world<\/span>/);
  assert.match(markup, /data-testid="nested-show-all"/);
  assert.match(markup, /data-testid="nested-edit"/);
});

test('NativeLinkedText resolves farmslot://view/#native?... in-app via router.push and never calls Linking.openURL', async () => {
  const { NativeLinkedText } = await import('./NativeMessageActions');
  openedExternalUrls.length = 0;
  pushedRoutes.length = 0;
  lastLinkPress = undefined;

  const href =
    'farmslot://view/#native?sessionId=22222222-2222-4222-8222-222222222222&executionNodeId=macpro';
  const markup = renderToStaticMarkup(
    React.createElement(NativeLinkedText, {
      text: `[from: worker-w2 | waiting] Open: ${href}`,
      style: {},
    }),
  );

  assert.match(markup, /data-testid="companion-native-link"/);
  assert.equal(typeof lastLinkPress, 'function');
  lastLinkPress!();
  // Allow dynamic import microtasks inside openMessageLink to settle.
  for (let i = 0; i < 10 && pushedRoutes.length === 0; i += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }

  assert.deepEqual(pushedRoutes, [
    {
      pathname: '/native',
      params: {
        sessionId: '22222222-2222-4222-8222-222222222222',
        executionNodeId: 'macpro',
      },
    },
  ]);
  assert.deepEqual(openedExternalUrls, []);
});
