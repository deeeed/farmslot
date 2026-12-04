import assert from 'node:assert/strict';
import test, { mock } from 'node:test';

import React, { type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import type { PersistedChatArtifactSummary } from '@farmslot/protocol';

import type { ConversationArtifactItem } from '../../../lib/native-artifacts';

function primitive(tag: string) {
  return ({ children, testID }: { children?: ReactNode; testID?: string }) =>
    React.createElement(tag, { 'data-testid': testID }, children);
}

mock.module('react-native', {
  namedExports: {
    Modal: primitive('div'),
    Pressable: primitive('button'),
    ScrollView: primitive('div'),
    StyleSheet: {
      create: (styles: unknown) => styles,
    },
    Text: primitive('span'),
    View: primitive('div'),
  },
});

test('NativeArtifactsSheet renders This session with Jump to message and Recent visuals & HTML items', async () => {
  const { NativeArtifactsSheet } = await import('./NativeArtifactsSheet');

  const sessionItems: ConversationArtifactItem[] = [
    {
      id: '10:0',
      entryKey: 10,
      cardIndex: 0,
      cardKey: 'local:sess-2:10:0',
      kind: 'visual',
      kindLabel: 'Visual',
      title: 'Current Architecture',
      summary: 'Active turn visual card',
      card: {
        version: 1,
        kind: 'visual',
        id: 'vis-10',
        title: 'Current Architecture',
        summary: 'Active turn visual card',
        html: '<div>Arch</div>',
        annotatable: true,
      },
    },
  ];
  const recentItems: PersistedChatArtifactSummary[] = [
    {
      id: '22222222-2222-4222-8222-222222222222',
      kind: 'html',
      title: 'Eval Comparison Report',
      summary: 'Run run-99 · artifacts/report.html',
      createdAt: '2026-12-04T00:04:00.000Z',
      updatedAt: '2026-12-04T00:04:00.000Z',
      byteLength: 4200,
      sourceKind: 'run-report',
      runId: 'run-99',
      reportPath: 'artifacts/report.html',
      httpPath: '/api/copilot-artifact?id=22222222-2222-4222-8222-222222222222',
    },
    {
      id: '33333333-3333-4333-8333-333333333333',
      kind: 'visual',
      title: 'Pre-Rollover Flowchart',
      summary: 'Retained across 24h rollover',
      createdAt: '2026-12-04T00:01:00.000Z',
      updatedAt: '2026-12-04T00:01:00.000Z',
      byteLength: 240,
      sourceKind: 'chat-visual',
      sessionId: 'sess-1',
      entryKey: 3,
      cardIndex: 0,
      httpPath: '/api/copilot-artifact?id=33333333-3333-4333-8333-333333333333',
    },
  ];

  const markup = renderToStaticMarkup(
    React.createElement(NativeArtifactsSheet, {
      visible: true,
      items: sessionItems,
      recentItems,
      onClose: () => {},
      onSelect: () => {},
      onJumpToMessage: () => {},
      onSelectRecent: () => {},
    }),
  );

  assert.match(markup, /Artifacts \(3\)/);
  assert.match(markup, /companion-native-artifacts-section-session/);
  assert.match(markup, /This session \(1\)/);
  assert.match(markup, /Current Architecture/);
  assert.match(markup, /companion-native-artifact-jump-10-0/);
  assert.match(markup, /Jump to message/);
  assert.match(markup, /companion-native-artifacts-section-recent/);
  assert.match(markup, /Recent visuals &amp; HTML \(2\)/);
  assert.match(
    markup,
    /companion-native-recent-artifact-item-22222222-2222-4222-8222-222222222222/,
  );
  assert.match(markup, /Eval Comparison Report/);
  assert.match(markup, /Run report/);
  assert.match(markup, /Pre-Rollover Flowchart/);
});
