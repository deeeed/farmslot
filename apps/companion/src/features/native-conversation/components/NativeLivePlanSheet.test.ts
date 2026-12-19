import assert from 'node:assert/strict';
import test, { mock } from 'node:test';

import React, { type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import type { NativeSessionInfo } from '@farmslot/protocol';

interface PrimitiveProps {
  children?: ReactNode;
  testID?: string;
  style?: unknown;
  statusBarTranslucent?: boolean;
}

const rendered: PrimitiveProps[] = [];
function primitive(tag: string) {
  return (props: PrimitiveProps) => {
    rendered.push(props);
    return React.createElement(tag, { 'data-testid': props.testID }, props.children);
  };
}

let topInset = 0;
let modalProps: PrimitiveProps | undefined;

mock.module('react-native', {
  namedExports: {
    Modal: (props: PrimitiveProps) => {
      modalProps = props;
      return React.createElement('section', {}, props.children);
    },
    Pressable: primitive('div'),
    ScrollView: primitive('div'),
    StyleSheet: { create: (styles: unknown) => styles },
    Text: primitive('span'),
    View: primitive('div'),
  },
});
mock.module('react-native-safe-area-context', {
  namedExports: { useSafeAreaInsets: () => ({ top: topInset, right: 0, bottom: 0, left: 0 }) },
});
mock.module('expo-router', { namedExports: { useRouter: () => ({ push: () => undefined }) } });
mock.module('../../../hooks/useResourceQuery', {
  namedExports: { useResourceQuery: () => ({ data: undefined }) },
});
mock.module('../../../lib/resource-cache', {
  namedExports: { getResourceNativeOwnerId: () => 'owner-1' },
});
mock.module('../../../lib/sessions-screen', {
  namedExports: { createStandaloneNativeListQuery: () => undefined },
});
mock.module('../../../lib/use-workspace-render-access', {
  namedExports: { useWorkspaceRenderAccess: () => 'farm' },
});
mock.module('../../../store/runs', {
  namedExports: { useRunStore: (select: (state: { runs: [] }) => unknown) => select({ runs: [] }) },
});
mock.module('../../planning/live-plan-navigation', {
  namedExports: { openLivePlanTarget: () => undefined },
});
mock.module('../../planning/planning-resources', {
  namedExports: { workGraphsPlanningQuery: undefined },
});
mock.module('../styles/native-conversation.styles', { namedExports: { nativeStyles: {} } });

const session = { id: 'session-1' } as NativeSessionInfo;

async function renderSheet(inset: number) {
  const { NativeLivePlanSheet } = await import('./NativeLivePlanSheet.js');
  const { spacing } = await import('../../../lib/theme.js');
  topInset = inset;
  rendered.length = 0;
  modalProps = undefined;
  const markup = renderToStaticMarkup(
    React.createElement(NativeLivePlanSheet, { session, onClose: () => undefined }),
  );
  assert.match(markup, /data-testid="companion-live-plan-close"/);
  const sheet = rendered.find((props) => props.testID === 'companion-live-plan-sheet');
  assert.ok(sheet);
  const style = Object.assign({}, ...[sheet.style].flat()) as { paddingTop?: number };
  return { paddingTop: style.paddingTop, spacing };
}

test('the Live Plan sheet starts below the status bar', async () => {
  const { paddingTop, spacing } = await renderSheet(44);
  assert.equal(paddingTop, 44 + spacing.lg);
  // Android only draws under the status bar, where the inset applies, when the modal opts in.
  assert.equal(modalProps?.statusBarTranslucent, true);
});

test('the Live Plan sheet keeps its normal padding without a top inset', async () => {
  const { paddingTop, spacing } = await renderSheet(0);
  assert.equal(paddingTop, spacing.lg);
});
