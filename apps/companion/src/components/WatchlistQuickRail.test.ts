import assert from 'node:assert/strict';
import test, { mock } from 'node:test';

import React, { type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import type { ResolvedWatchlistItem, WatchlistDestinationHref } from '../store/watchlist-model';

interface PrimitiveProps {
  children?: ReactNode;
  testID?: string;
  onPress?: (event?: { stopPropagation: () => void }) => void;
}

const pressHandlers = new Map<string, (event?: { stopPropagation: () => void }) => void>();

function primitive(tag: string) {
  return ({ children, testID, onPress }: PrimitiveProps) => {
    if (testID && onPress) pressHandlers.set(testID, onPress);
    return React.createElement(tag, { 'data-testid': testID }, children);
  };
}

mock.module('@expo/vector-icons', {
  namedExports: {
    Ionicons: ({ name }: { name?: string }) => React.createElement('i', { 'data-icon': name }),
  },
});

mock.module('react-native', {
  namedExports: {
    Pressable: primitive('button'),
    ScrollView: primitive('div'),
    StyleSheet: { create: (styles: unknown) => styles },
    Text: primitive('span'),
    View: primitive('div'),
  },
});

mock.module('../lib/haptics', {
  namedExports: {
    triggerSelectionHaptic: () => undefined,
  },
});

mock.module('./ui/LivePulseDot', {
  namedExports: {
    LivePulseDot: () => React.createElement('span', { 'data-testid': 'mock-pulse-dot' }),
  },
});

test('WatchlistQuickRail returns null when empty and routes pill tap + unpin button cleanly', async () => {
  pressHandlers.clear();
  const { WatchlistQuickRail } = await import('./WatchlistQuickRail');

  const emptyMarkup = renderToStaticMarkup(
    React.createElement(WatchlistQuickRail, {
      items: [],
      onPressItem: () => undefined,
      onRemoveItem: () => undefined,
    }),
  );
  assert.equal(emptyMarkup, '');

  const opened: WatchlistDestinationHref[] = [];
  const removed: string[] = [];
  const sampleItem: ResolvedWatchlistItem = {
    item: {
      kind: 'run',
      id: 'run:run-42',
      runId: 'run-42',
      slotId: 'macwork-ff-1',
      title: 'PR #128',
      addedAt: '2026-12-05T10:00:00.000Z',
    },
    title: 'PR #128',
    subtitle: 'macwork-ff-1 · Monitoring',
    live: true,
    pulsing: true,
    statusLabel: 'Monitoring',
    statusTone: 'running',
    talkHref: {
      pathname: '/workspace/slot/[slotId]/slot',
      params: {
        slotId: 'macwork-ff-1',
        runId: 'run-42',
        recipeRun: 'decision-evidence',
        mode: 'chat',
      },
    },
  };

  const markup = renderToStaticMarkup(
    React.createElement(WatchlistQuickRail, {
      items: [sampleItem],
      onPressItem: (href) => opened.push(href),
      onRemoveItem: (id) => removed.push(id),
    }),
  );

  assert.match(markup, /data-testid="companion-watchlist-rail"/);
  assert.match(markup, /data-testid="companion-watchlist-pill-run:run-42"/);
  assert.match(markup, /PR #128/);
  assert.match(markup, /data-testid="mock-pulse-dot"/);

  pressHandlers.get('companion-watchlist-pill-run:run-42')?.();
  assert.deepEqual(opened, [sampleItem.talkHref]);

  let stopped = 0;
  pressHandlers.get('companion-watchlist-unpin-run:run-42')?.({
    stopPropagation: () => {
      stopped += 1;
    },
  });
  assert.equal(stopped, 1);
  assert.deepEqual(removed, ['run:run-42']);
});
