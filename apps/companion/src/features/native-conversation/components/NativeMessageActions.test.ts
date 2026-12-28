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
  onLongPress?: () => void;
  onAccessibilityAction?: (event: { nativeEvent: { actionName: string } }) => void;
}

/** Every Pressable rendered since a test last emptied this. */
const pressables: PrimitiveProps[] = [];
const copied: string[] = [];

const openedExternalUrls: string[] = [];
const pushedRoutes: unknown[] = [];

mock.module('react-native', {
  namedExports: {
    Linking: {
      openURL: async (url: string) => {
        openedExternalUrls.push(url);
        return true;
      },
    },
    Pressable: (props: PrimitiveProps) => {
      pressables.push(props);
      const { children, testID, accessible, accessibilityActions } = props;
      return React.createElement(
        'div',
        {
          'data-testid': testID,
          'data-pressable': '1',
          'data-accessible': accessible === undefined ? 'default' : String(accessible),
          'data-a11y-actions': accessibilityActions?.map((action) => action.name).join(','),
        },
        children,
      );
    },
    StyleSheet: { create: (styles: unknown) => styles },
    Text: ({ children, testID }: PrimitiveProps) =>
      React.createElement('span', { 'data-testid': testID }, children),
    View: ({ children, testID }: PrimitiveProps) =>
      React.createElement('div', { 'data-testid': testID }, children),
  },
});

mock.module('../use-copy-text', {
  namedExports: {
    useCopyText: (_id: string, text: string) => ({
      copied: undefined,
      copy: async () => void copied.push(text),
    }),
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
      origin: 'operator',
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

test('a long press replies where a reply can be sent, with Copy still at hand', async () => {
  const { NativeCopyableCard } = await import('./NativeMessageActions');
  let replies = 0;
  const render = (onReply?: () => void) => {
    pressables.length = 0;
    copied.length = 0;
    const markup = renderToStaticMarkup(
      React.createElement(NativeCopyableCard, {
        id: 'msg-1',
        text: 'Hello world',
        roleLabel: 'Codex',
        onReply,
        children: 'Hello world',
      }),
    );
    const find = (testID: string) => pressables.find((item) => item.testID === testID);
    const header = pressables.find((item) => item.accessibilityActions);
    return { markup, find, header };
  };

  const card = render(() => void (replies += 1));
  assert.match(card.markup, /data-a11y-actions="reply,copy"/);
  card.find('companion-native-message-body')?.onLongPress?.();
  card.header?.onLongPress?.();
  card.header?.onAccessibilityAction?.({ nativeEvent: { actionName: 'reply' } });
  assert.equal(replies, 3);
  assert.deepEqual(copied, []);
  card.find('companion-native-copy-message')?.onPress?.();
  card.header?.onAccessibilityAction?.({ nativeEvent: { actionName: 'copy' } });
  assert.deepEqual(copied, ['Hello world', 'Hello world']);

  const readOnly = render();
  readOnly.find('companion-native-message-body')?.onLongPress?.();
  assert.deepEqual(copied, ['Hello world']);
  assert.equal(replies, 3);
});

test('NativeLinkedText resolves farmslot://view/#native?... in-app via router.push and never calls Linking.openURL', async () => {
  const { NativeLinkedText, openMessageLink } = await import('./NativeMessageActions');
  openedExternalUrls.length = 0;
  pushedRoutes.length = 0;

  const href =
    'farmslot://view/#native?sessionId=22222222-2222-4222-8222-222222222222&executionNodeId=macpro';
  const markup = renderToStaticMarkup(
    React.createElement(NativeLinkedText, {
      text: `[from: worker-w2 | waiting] Open: ${href}`,
      style: {},
    }),
  );

  assert.match(markup, /data-testid="companion-native-link"/);

  const errors: string[] = [];
  await openMessageLink(href, {
    gatewayUrl: 'wss://gateway.test/ws',
    pushRoute: (route) => pushedRoutes.push(route),
    openExternal: async (url) => {
      openedExternalUrls.push(url);
    },
    onError: (_title, message) => errors.push(message),
  });

  assert.deepEqual(errors, []);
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
