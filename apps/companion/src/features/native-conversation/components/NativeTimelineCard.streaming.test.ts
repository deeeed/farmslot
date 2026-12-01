import assert from 'node:assert/strict';
import test, { mock } from 'node:test';

import React, { type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import type { NativeSessionEvent } from '@farmslot/protocol';
import { nativeTimeline } from '@farmslot/protocol/client-cache';

interface PrimitiveProps {
  children?: ReactNode;
  testID?: string;
}

function primitive(tag: string) {
  return ({ children, testID }: PrimitiveProps) =>
    React.createElement(tag, { 'data-testid': testID }, children);
}

mock.module('react-native', {
  namedExports: {
    Pressable: primitive('button'),
    ScrollView: primitive('div'),
    StyleSheet: { create: (styles: unknown) => styles },
    Text: primitive('span'),
    View: primitive('div'),
  },
});
mock.module('../../../components/view-state', {
  namedExports: {
    useViewChoice: () => [false, () => {}],
    useViewToggle: () => [false, () => {}],
  },
});
mock.module('../../native-files/NativeDiffView', {
  namedExports: {
    NativeDiffView: ({ title }: { title: string }) =>
      React.createElement('div', { 'data-testid': 'mock-native-diff' }, title),
  },
});
mock.module('../../native-files/NativeMarkdown', {
  namedExports: {
    NativeMarkdown: ({ text }: { text: string }) => React.createElement('p', {}, text),
  },
});
mock.module('../../native-files/NativeTurnChanges', {
  namedExports: { NativeTurnChangesList: () => null },
});
mock.module('./NativeMessageActions', {
  namedExports: {
    NativeCopyButton: () => null,
    NativeLinkedText: ({ text }: { text: string }) => React.createElement('span', {}, text),
  },
});

async function loadNativeTimelineCard() {
  const { NativeTimelineCard } = await import('./NativeTimelineCard');
  return NativeTimelineCard;
}

function event(
  sequence: number,
  type: NativeSessionEvent['type'],
  extra: Partial<NativeSessionEvent> = {},
): NativeSessionEvent {
  return {
    sessionId: 'session-1',
    generation: 'gen-1',
    sequence,
    type,
    commandId: 'cmd-1',
    at: '2026-12-01T00:00:00Z',
    ...extra,
  };
}

test('NativeTimelineCard routes thinking entries to NativeThinkingCard instead of Status', async () => {
  const NativeTimelineCard = await loadNativeTimelineCard();
  const [thinkingEntry] = nativeTimeline(
    [event(1, 'thinking.delta', { text: 'Inspecting imports', durationMs: 2400 })],
    { includeThinking: true },
  );
  const openMarkup = renderToStaticMarkup(
    React.createElement(NativeTimelineCard, {
      entry: thinkingEntry,
      onDisclosure: () => {},
      thinkingStreaming: true,
      thinkingOpen: true,
    }),
  );
  assert.match(openMarkup, /companion-native-thinking-toggle/);
  assert.match(openMarkup, /Thinking · 2\.4s/);
  assert.match(openMarkup, /companion-native-thinking-body/);
  assert.match(openMarkup, /Inspecting imports/);
  assert.doesNotMatch(openMarkup, />Status</);

  const collapsedMarkup = renderToStaticMarkup(
    React.createElement(NativeTimelineCard, {
      entry: thinkingEntry,
      onDisclosure: () => {},
      thinkingStreaming: false,
      thinkingOpen: false,
    }),
  );
  assert.match(collapsedMarkup, /Thought for 2\.4s/);
  assert.doesNotMatch(collapsedMarkup, /companion-native-thinking-body/);
});

test('NativeTimelineCard renders live ANSI-stripped tool tail and inline compact diff without expanding raw details', async () => {
  const NativeTimelineCard = await loadNativeTimelineCard();
  const [runningTool] = nativeTimeline(
    [
      event(1, 'tool.started', {
        nativeId: 'bash-1',
        tool: { name: 'bash', kind: 'command', command: 'yarn test', status: 'in_progress' },
      }),
      event(2, 'tool.output.delta', {
        nativeId: 'bash-1',
        chunk: '\x1b[32mPASS\x1b[0m spec.ts\n',
        stream: 'stdout',
      }),
    ],
    { includeThinking: true },
  );
  const toolMarkup = renderToStaticMarkup(
    React.createElement(NativeTimelineCard, {
      entry: runningTool,
      onDisclosure: () => {},
    }),
  );
  assert.match(toolMarkup, /companion-native-tool-live-tail/);
  assert.match(toolMarkup, /PASS spec\.ts/);
  assert.doesNotMatch(toolMarkup, /\x1b\[/);

  const [editTool] = nativeTimeline(
    [
      event(3, 'tool.completed', {
        nativeId: 'edit-1',
        tool: {
          name: 'edit',
          kind: 'file-edit',
          paths: ['src/app.ts'],
          status: 'completed',
          diffs: [{ path: 'src/app.ts', oldText: 'old\n', newText: 'new\n' }],
        },
      }),
    ],
    { includeThinking: true },
  );
  const editMarkup = renderToStaticMarkup(
    React.createElement(NativeTimelineCard, {
      entry: editTool,
      onDisclosure: () => {},
    }),
  );
  assert.match(editMarkup, /mock-native-diff/);
  assert.match(editMarkup, /\+1 −1/);
});

test('NativeTimelineCard renders turn telemetry pill below assistant answers', async () => {
  const NativeTimelineCard = await loadNativeTimelineCard();
  const [assistantEntry] = nativeTimeline(
    [event(1, 'text.delta', { text: 'All checks passed.' })],
    { includeThinking: true },
  );
  const markup = renderToStaticMarkup(
    React.createElement(NativeTimelineCard, {
      entry: assistantEntry,
      onDisclosure: () => {},
      turnUsage: {
        inputTokens: 1200,
        outputTokens: 420,
        tokensPerSecond: 68,
        local: true,
      },
    }),
  );
  assert.match(markup, /companion-native-turn-telemetry/);
  assert.match(markup, /1\.2k in · 420 out · 68 tok\/s · local/);
});
