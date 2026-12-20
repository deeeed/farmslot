import assert from 'node:assert/strict';
import test, { mock } from 'node:test';

import React, { type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import { bottomSheetStub } from './bottom-sheet.fixtures';

interface PrimitiveProps {
  children?: ReactNode;
  testID?: string;
}

function primitive(tag: string) {
  return ({ children, testID }: PrimitiveProps) =>
    React.createElement(tag, { 'data-testid': testID }, children);
}

let heldConnected = true;

mock.module('react-native', {
  namedExports: {
    Pressable: primitive('button'),
    ScrollView: primitive('div'),
    StyleSheet: { create: (styles: unknown) => styles },
    Text: primitive('span'),
    View: primitive('div'),
  },
});

mock.module('./BottomSheet', { namedExports: bottomSheetStub(primitive('div')) });

mock.module('../store/held-connection', {
  namedExports: {
    useHeldConnection: () => heldConnected,
  },
});

test('ResourceReadStatus preserves its reserved slot by default and collapses when collapseWhenIdle is set', async () => {
  heldConnected = true;
  const { ResourceReadStatus } = await import('./ResourceReadStatus');

  const defaultQuietMarkup = renderToStaticMarkup(
    React.createElement(ResourceReadStatus, {
      observation: { status: 'ready', data: { run: {} }, observedAt: Date.now() },
      label: 'run',
    }),
  );
  assert.match(defaultQuietMarkup, /resource-read-status-slot/);

  const readyMarkup = renderToStaticMarkup(
    React.createElement(ResourceReadStatus, {
      observation: { status: 'ready', data: { nodes: [] }, observedAt: Date.now() },
      label: 'workers',
      collapseWhenIdle: true,
    }),
  );
  assert.equal(readyMarkup, '');

  // Routine connected reread within grace stays completely silent and collapsed (zero layout space).
  const routineRefreshMarkup = renderToStaticMarkup(
    React.createElement(ResourceReadStatus, {
      observation: { status: 'stale', data: { nodes: [] }, observedAt: Date.now() - 2_000 },
      label: 'workers',
      collapseWhenIdle: true,
    }),
  );
  assert.equal(routineRefreshMarkup, '');
});

test('ResourceReadStatus renders a single compact strip when a real read error or catch-up exists', async () => {
  heldConnected = true;
  const { ResourceReadStatus } = await import('./ResourceReadStatus');

  const errorMarkup = renderToStaticMarkup(
    React.createElement(ResourceReadStatus, {
      observations: [
        {
          label: 'workers',
          observation: {
            status: 'error',
            error: { code: 'TIMEOUT', message: 'Gateway timed out' },
          },
        },
        {
          label: 'native sessions',
          observation: { status: 'ready', data: { sessions: [] } },
        },
      ],
      collapseWhenIdle: true,
      onRetry: () => {},
    }),
  );
  assert.match(errorMarkup, /resource-read-status-slot/);
  assert.match(errorMarkup, /Could not read workers: Gateway timed out/);
  assert.match(errorMarkup, />Retry</);
});
