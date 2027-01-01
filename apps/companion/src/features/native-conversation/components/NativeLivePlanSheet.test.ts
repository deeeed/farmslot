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

test('an open decision card of the chat is a pressable row and opens in the chat', async () => {
  const { NativeLivePlanSheet } = await import('./NativeLivePlanSheet.js');
  const { LivePlanCardsContext } = await import('./live-plan-cards-context.js');
  const { extractConversationArtifacts } = await import('../../../lib/native-artifacts.js');
  const { nativeTimeline } = await import('@farmslot/protocol/client-cache');
  const card = { kind: 'confirm', version: 1, title: 'Ship it?' };
  const cards = extractConversationArtifacts(
    nativeTimeline([
      {
        generation: 'g1',
        sessionId: 'session-1',
        commandId: 'command-1',
        sequence: 1,
        at: '2026-12-25T09:00:00.000Z',
        type: 'text.delta',
        text: `\`\`\`farmslot-card\n${JSON.stringify(card)}\n\`\`\``,
      },
    ]),
  );
  assert.equal(cards.length, 1);
  const markup = renderToStaticMarkup(
    React.createElement(
      LivePlanCardsContext.Provider,
      { value: { cards } },
      React.createElement(NativeLivePlanSheet, { session, onClose: () => undefined }),
    ),
  );
  assert.match(markup, /Needs your call \(1\)/);
  assert.match(markup, new RegExp(`companion-live-plan-row-card:${cards[0]!.cardKey}`));
  assert.match(markup, /Ship it\?/);
});

test('root session pendingRequests drive Needs your call while transient waiting stays In flight', async () => {
  const { NativeLivePlanSheet } = await import('./NativeLivePlanSheet.js');
  const { LivePlanCardsContext } = await import('./live-plan-cards-context.js');
  const rootWaiting = {
    id: 'session-1',
    executionNodeId: 'local',
    state: 'waiting',
    name: 'Lead',
  } as NativeSessionInfo;

  // Snapshot session without pendingRequestSince but with a live unanswered approval -> Needs your call.
  const withApproval = renderToStaticMarkup(
    React.createElement(
      LivePlanCardsContext.Provider,
      {
        value: {
          cards: [],
          pendingRequests: [
            {
              sessionId: 'session-1',
              generation: 'g1',
              sequence: 2,
              at: '2026-12-25T09:05:00.000Z',
              type: 'approval.requested',
              request: { id: 'req-1', title: 'Approve command?' },
            },
          ],
        },
      },
      React.createElement(NativeLivePlanSheet, {
        session: rootWaiting,
        onClose: () => undefined,
      }),
    ),
  );
  assert.match(withApproval, /Needs your call \(1\)/);
  assert.match(withApproval, /Waiting on your answer/);

  // Transient waiting with zero open pendingRequests -> In flight, never Needs your call.
  const transientWaiting = renderToStaticMarkup(
    React.createElement(
      LivePlanCardsContext.Provider,
      { value: { cards: [], pendingRequests: [] } },
      React.createElement(NativeLivePlanSheet, {
        session: { ...rootWaiting, queuedCount: 1 },
        onClose: () => undefined,
      }),
    ),
  );
  assert.match(transientWaiting, /Needs your call \(0\)/);
  assert.match(transientWaiting, /In flight \(1\)/);

  // Oversized approval omitted from stream metadata (pendingRequests: [] + pendingRequestsOmitted: 1) -> Needs your call.
  const omittedApproval = renderToStaticMarkup(
    React.createElement(
      LivePlanCardsContext.Provider,
      { value: { cards: [], pendingRequests: [], pendingRequestsOmitted: 1 } },
      React.createElement(NativeLivePlanSheet, {
        session: rootWaiting,
        onClose: () => undefined,
      }),
    ),
  );
  assert.match(omittedApproval, /Needs your call \(1\)/);
  assert.match(omittedApproval, /Waiting on your answer/);
});
