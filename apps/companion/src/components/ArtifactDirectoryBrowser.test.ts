import assert from 'node:assert/strict';
import test, { mock } from 'node:test';

import React, { type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

interface MockProps {
  children?: ReactNode;
  testID?: string;
  placeholder?: string;
  value?: string;
  style?: unknown;
}

function mockTag(tag: string) {
  return ({ children, testID, placeholder, value }: MockProps) =>
    React.createElement(tag, { 'data-testid': testID, placeholder, value }, children);
}

mock.module('react-native', {
  namedExports: {
    Pressable: mockTag('button'),
    ScrollView: mockTag('div'),
    StyleSheet: { create: (styles: unknown) => styles },
    Text: mockTag('span'),
    TextInput: mockTag('input'),
    View: mockTag('div'),
  },
});

mock.module('@expo/vector-icons', {
  namedExports: {
    Ionicons: ({ name }: { name: string }) => React.createElement('i', { 'data-icon': name }),
  },
});

mock.module('@shopify/flash-list', {
  namedExports: {
    FlashList: ({
      data,
      renderItem,
      ListEmptyComponent,
    }: {
      data: unknown[];
      renderItem: (info: { item: unknown; index: number }) => ReactNode;
      ListEmptyComponent?: ReactNode;
    }) =>
      React.createElement(
        'div',
        { 'data-testid': 'mock-flash-list' },
        data.length > 0
          ? data.map((item, index) =>
              React.createElement(React.Fragment, { key: index }, renderItem({ item, index })),
            )
          : ListEmptyComponent,
      ),
  },
});

test('ArtifactDirectoryBrowser renders search bar, key files, type chips, expand controls, and folder-first tree', async () => {
  const { ArtifactDirectoryBrowser } = await import('./ArtifactDirectoryBrowser');
  const html = renderToStaticMarkup(
    React.createElement(ArtifactDirectoryBrowser, {
      artifacts: [
        { path: 'artifacts/report.md', purpose: 'report', sizeBytes: 1200 },
        { path: 'artifacts/screenshots/before.png', purpose: 'screenshot', sizeBytes: 42000 },
        { path: 'artifacts/screenshots/after.png', purpose: 'screenshot', sizeBytes: 44000 },
        { path: 'artifacts/logs/run.log', purpose: 'log', sizeBytes: 800 },
      ],
      onOpenFile: () => undefined,
      onAnnotateImage: () => undefined,
    }),
  );

  assert.match(html, /data-testid="companion-artifact-tree-search"/);
  assert.match(html, /data-testid="companion-artifact-tree-key-report"/);
  assert.match(html, /data-testid="companion-artifact-tree-expand-all"/);
  assert.match(html, /data-testid="companion-artifact-tree-collapse-all"/);
  assert.match(html, /artifacts\//);
  assert.match(html, /screenshots\//);
  assert.match(html, /logs\//);
  assert.match(html, /report\.md/);
  // Folders come before files at the same level
  assert.ok(html.indexOf('screenshots/') < html.indexOf('report.md'));
});

test('ArtifactDirectoryBrowser renders empty state when there are no artifacts', async () => {
  const { ArtifactDirectoryBrowser } = await import('./ArtifactDirectoryBrowser');
  const html = renderToStaticMarkup(
    React.createElement(ArtifactDirectoryBrowser, {
      artifacts: [],
      onOpenFile: () => undefined,
    }),
  );
  assert.match(html, /No artifacts yet/);
});
