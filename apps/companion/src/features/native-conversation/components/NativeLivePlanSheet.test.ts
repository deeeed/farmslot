import assert from 'node:assert/strict';
import test, { mock } from 'node:test';

import React, { type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import type { NativeSessionInfo } from '@farmslot/protocol';

import { bottomSheetStub } from '../../../components/bottom-sheet.fixtures';

interface PrimitiveProps {
  children?: ReactNode;
  testID?: string;
}

function primitive(tag: string) {
  return (props: PrimitiveProps) =>
    React.createElement(tag, { 'data-testid': props.testID }, props.children);
}

let sheetProps: object | undefined;
mock.module('../../../components/BottomSheet', {
  namedExports: bottomSheetStub(primitive('section'), (props) => {
    sheetProps = props;
  }),
});
mock.module('react-native', {
  namedExports: {
    Pressable: primitive('div'),
    StyleSheet: { create: (styles: unknown) => styles },
    Text: primitive('span'),
    View: primitive('div'),
  },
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

test('the Live Plan is a two-detent sheet with its title, sections and close control', async () => {
  const { NativeLivePlanSheet } = await import('./NativeLivePlanSheet.js');
  const onClose = () => undefined;
  const markup = renderToStaticMarkup(
    React.createElement(NativeLivePlanSheet, { session, onClose }),
  );
  assert.match(markup, /data-testid="companion-live-plan-sheet"/);
  assert.match(markup, /Live PlanNo plan graph tracks this session yet/);
  assert.match(markup, /data-testid="companion-live-plan-close"/);
  assert.match(markup, /data-testid="companion-live-plan-needs-call"/);
  assert.partialDeepStrictEqual(sheetProps, { visible: true, detents: [0.6, 0.88], onClose });
});
