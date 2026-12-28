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
    Image: primitive('img'),
    Modal: primitive('div'),
    Pressable: primitive('button'),
    ScrollView: primitive('div'),
    StyleSheet: { create: (styles: unknown) => styles },
    Text: primitive('span'),
    TextInput: primitive('input'),
    View: primitive('div'),
  },
});
mock.module('../../../components/ArtifactImage', {
  namedExports: {
    ArtifactImage: ({ uri, artifact }: { uri: string; artifact: { path: string } }) =>
      React.createElement('img', { src: uri, alt: artifact.path }),
  },
});
// Its own test covers it, with the gateway record it reads.
mock.module('./ClientSettingCard', { namedExports: { ClientSettingCard: () => null } });
mock.module('../../review-dispatch/ReviewDispatchPicker', {
  namedExports: {
    ReviewDispatchPicker: ({ testID }: { testID?: string }) =>
      React.createElement('div', { 'data-testid': testID ?? 'mock-review-dispatch-picker' }),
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
mock.module('./NativeFileRestore', { namedExports: { NativeFileRestore: () => null } });
/** The Reply action of each card rendered since a test last emptied this. */
const replies: Array<() => void> = [];
mock.module('./NativeMessageActions', {
  namedExports: {
    NativeCopyableCard: ({
      roleLabel,
      origin,
      onReply,
      testID,
      footer,
      children,
    }: {
      roleLabel: string;
      origin?: string;
      onReply?: () => void;
      testID?: string;
      footer?: ReactNode;
      children?: ReactNode;
    }) => {
      if (onReply) replies.push(onReply);
      return React.createElement(
        'div',
        { 'data-testid': testID, 'data-origin': origin },
        React.createElement('span', {}, roleLabel),
        children,
        footer,
      );
    },
    NativeCopyButton: ({
      action = 'Copy',
      testID = 'companion-native-copy',
    }: {
      action?: string;
      testID?: string;
    }) => React.createElement('button', { 'data-testid': testID }, action),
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
      toolLive: true,
    }),
  );
  assert.match(toolMarkup, /companion-native-tool-live-tail/);
  assert.match(toolMarkup, /Live output/);
  assert.match(toolMarkup, /PASS spec\.ts/);
  assert.doesNotMatch(toolMarkup, /\x1b\[/);

  // Once the turn/session ends without tool.completed, the same tool renders as stopped Output.
  const stoppedMarkup = renderToStaticMarkup(
    React.createElement(NativeTimelineCard, {
      entry: runningTool,
      onDisclosure: () => {},
      toolLive: false,
    }),
  );
  assert.match(stoppedMarkup, /companion-native-tool-output-tail/);
  assert.match(stoppedMarkup, /stopped/);
  assert.match(stoppedMarkup, />Output</);
  assert.doesNotMatch(stoppedMarkup, /Live output/);
  assert.doesNotMatch(stoppedMarkup, /companion-native-tool-live-tail/);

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

  // Large deferred diff stays collapsed behind Show diff without rendering NativeDiffView.
  const [largeEdit] = nativeTimeline(
    [
      event(4, 'tool.completed', {
        nativeId: 'edit-large',
        tool: {
          name: 'edit',
          kind: 'file-edit',
          paths: ['src/huge.ts'],
          status: 'completed',
          diffs: [
            {
              path: 'src/huge.ts',
              oldText: Array.from({ length: 80 }, (_, idx) => `old ${idx}`).join('\n'),
              newText: Array.from({ length: 80 }, (_, idx) => `new ${idx}`).join('\n'),
            },
          ],
        },
      }),
    ],
    { includeThinking: true },
  );
  const largeMarkup = renderToStaticMarkup(
    React.createElement(NativeTimelineCard, {
      entry: largeEdit,
      onDisclosure: () => {},
    }),
  );
  assert.match(largeMarkup, /Show diff · Large diff/);
  assert.doesNotMatch(largeMarkup, /mock-native-diff/);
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
  // Compact chat bubbles omit the prominent Copy button row (copy is via long-press).
  assert.doesNotMatch(markup, /companion-native-copy/);
});

test('NativeTimelineCard tags relays and watch wakes with who sent them, not You', async () => {
  const NativeTimelineCard = await loadNativeTimelineCard();
  for (const [text, origin, badge, author] of [
    ['Ship it', 'operator', 'You', 'You'],
    ['Why [from: worker]?', 'operator', 'You', 'You'],
    ['[from: worker | waiting] approve?', 'worker', 'From worker', 'worker'],
    ['[watch:interval] tick 1/3', 'watch', 'Watch · interval', 'Watch · interval'],
  ] as const) {
    const [entry] = nativeTimeline([event(1, 'command.submitted', { text })]);
    const targets: string[][] = [];
    replies.length = 0;
    const markup = renderToStaticMarkup(
      React.createElement(NativeTimelineCard, {
        entry,
        onDisclosure: () => {},
        onReply: (...target) => void targets.push(target),
      }),
    );
    assert.ok(markup.includes(`data-origin="${origin}"><span>${badge}</span>`), markup);
    replies[0]?.();
    assert.deepEqual(targets, [['user', author, text]]);
  }
});
