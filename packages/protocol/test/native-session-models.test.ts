import assert from 'node:assert/strict';
import test from 'node:test';

import {
  nativeTimeline,
  type NativeTimelineEntry,
  nativeTimelineRows,
} from '../src/client-cache/index.js';
import {
  artifactKindLabel,
  buildNativeDisplayRows,
  buildNativeDisplayRowsForMode,
  countUnifiedDiffLines,
  dispatchSlashCommand,
  extractConversationArtifacts,
  formatThinkingDuration,
  matchSlashCommandQuery,
  NATIVE_SLASH_COMMANDS,
  nextNativeDisplayMode,
  normalizeNativeDisplayMode,
  projectQuietTimelineRows,
  resolveFoldOpenForMode,
  resolveThinkingOpenForMode,
  selectSlashCommandItem,
  summarizeToolDiffs,
} from '../src/native-session-models/index.js';
import {
  DEFAULT_RECIPE_PLAYBACK_SLOW_MS,
  recipeRunnerUiOptions,
  recipeRunnerUiOptionsForProject,
} from '../src/recipe/runner-ui-options.js';
import type { NativeSessionEvent } from '../src/rpc/native-session.js';

function event(
  sequence: number,
  type: NativeSessionEvent['type'],
  extra: Partial<NativeSessionEvent> = {},
): NativeSessionEvent {
  return {
    sessionId: 'sess-shared',
    generation: '1',
    sequence,
    at: new Date(1_700_000_000_000 + sequence * 1000).toISOString(),
    type,
    ...extra,
  };
}

test('extractConversationArtifacts supports both Map and Record card receipt lookups', () => {
  const cardFence = [
    'Here is a visual card:',
    '```farmslot-card',
    JSON.stringify({
      kind: 'navigate',
      title: 'Inspect run',
      links: [{ label: 'Open run', target: { view: 'run', runId: 'r1' } }],
    }),
    '```',
  ].join('\n');
  const entry: NativeTimelineEntry = {
    key: 42,
    kind: 'assistant',
    text: cardFence,
    event: event(42, 'text.delta', { text: cardFence }),
  };

  const fromRecord = extractConversationArtifacts([entry], {
    sessionScope: 's1',
    cardReceipts: {
      's1:42:0': { phase: 'submitted', updatedAt: '2026-01-01T00:00:00.000Z' },
    },
  });
  const fromMap = extractConversationArtifacts([entry], {
    sessionScope: 's1',
    cardReceipts: new Map([
      ['s1:42:0', { phase: 'dispatched', updatedAt: '2026-01-01T00:00:00.000Z' }],
    ]),
  });

  assert.equal(fromRecord.length, 1);
  assert.equal(fromRecord[0]?.kindLabel, artifactKindLabel('navigate'));
  assert.equal(fromRecord[0]?.summary, 'Open run');
  assert.equal(fromRecord[0]?.receiptLabel, 'Sent');
  assert.equal(fromMap[0]?.receiptLabel, 'Dispatched');
});

test('slash command registry, matching, dispatch, and selection work consistently', () => {
  assert.equal(matchSlashCommandQuery('/').length, NATIVE_SLASH_COMMANDS.length);
  assert.deepEqual(
    matchSlashCommandQuery('/v').map((item) => item.id),
    ['verbose', 'visual'],
  );
  assert.deepEqual(dispatchSlashCommand('/quiet'), {
    kind: 'set-display-mode',
    mode: 'quiet',
    notice: 'Switched to Quiet mode.',
  });
  assert.equal(dispatchSlashCommand('/Users/example/path').kind, 'passthrough');
  const compactSpec = NATIVE_SLASH_COMMANDS.find((item) => item.id === 'compact')!;
  assert.equal(selectSlashCommandItem(compactSpec).kind, 'update-draft');
});

test('display mode helpers handle Map and Record overrides and project quiet/standard/verbose rows', () => {
  assert.equal(normalizeNativeDisplayMode('invalid'), 'standard');
  assert.equal(nextNativeDisplayMode('standard'), 'quiet');
  assert.equal(nextNativeDisplayMode('quiet'), 'verbose');
  assert.equal(nextNativeDisplayMode('verbose'), 'standard');

  assert.equal(resolveThinkingOpenForMode(5, false, { '5': true }, 'standard'), true);
  assert.equal(resolveThinkingOpenForMode(5, false, new Map([[5, false]]), 'verbose'), false);

  const fold = { kind: 'work' as const, key: 10, label: 'Worked for 2s · 1 tool', tools: [2] };
  assert.equal(resolveFoldOpenForMode(10, fold, new Set(), {}, 'verbose'), true);
  assert.equal(
    resolveFoldOpenForMode(10, fold, new Set(), new Map([[10, false]]), 'verbose'),
    false,
  );

  const events: NativeSessionEvent[] = [
    event(1, 'command.submitted', { commandId: 'c1', text: 'Inspect files' }),
    event(2, 'thinking.delta', { commandId: 'c1', text: 'Planning read' }),
    event(3, 'tool.started', {
      commandId: 'c1',
      nativeId: 't1',
      tool: {
        name: 'Read',
        title: 'Read a.ts',
        kind: 'file-read',
        paths: ['a.ts'],
        status: 'in_progress',
      },
    }),
    event(4, 'tool.completed', {
      commandId: 'c1',
      nativeId: 't1',
      tool: {
        name: 'Read',
        title: 'Read a.ts',
        kind: 'file-read',
        paths: ['a.ts'],
        status: 'completed',
      },
    }),
    event(5, 'tool.started', {
      commandId: 'c1',
      nativeId: 't2',
      tool: {
        name: 'Read',
        title: 'Read b.ts',
        kind: 'file-read',
        paths: ['b.ts'],
        status: 'in_progress',
      },
    }),
    event(6, 'tool.completed', {
      commandId: 'c1',
      nativeId: 't2',
      tool: {
        name: 'Read',
        title: 'Read b.ts',
        kind: 'file-read',
        paths: ['b.ts'],
        status: 'completed',
      },
    }),
    event(7, 'text.delta', { commandId: 'c1', text: 'Done inspecting.' }),
    event(8, 'turn.completed', { commandId: 'c1', status: 'completed' }),
  ];

  const rows = nativeTimelineRows(nativeTimeline(events, { includeThinking: true }));
  const standardRows = buildNativeDisplayRows(rows);
  assert.equal(
    standardRows.some((row) => row.kind === 'activity-group'),
    true,
  );

  const quietRows = projectQuietTimelineRows(rows, { sessionState: 'idle', inspectVerb: 'Tap' });
  const quietPills = quietRows.filter((row) => row.kind === 'quiet-turn');
  assert.equal(quietPills.length, 1);
  assert.equal(quietPills[0]?.stepCount, 3);

  const verboseRows = buildNativeDisplayRowsForMode(rows, {
    mode: 'verbose',
    sessionState: 'idle',
  });
  assert.equal(
    verboseRows.some((row) => row.kind === 'activity-group'),
    false,
  );
});

test('streaming helpers format thinking durations and count/summarize tool diffs', () => {
  assert.equal(formatThinkingDuration(50), '<1s');
  assert.equal(formatThinkingDuration(2400), '2.4s');
  assert.equal(formatThinkingDuration(65_000), '1m 5s');

  const counts = countUnifiedDiffLines(
    ['--- a/x.md', '+++ b/x.md', '@@ -1,2 +1,2 @@', '----', '+++counter', ' keep'].join('\n'),
  );
  assert.equal(counts.additions, 1);
  assert.equal(counts.deletions, 1);

  const summary = summarizeToolDiffs([
    { path: 'a.ts', oldText: 'const x = 1;\n', newText: 'const x = 2;\n' },
  ]);
  assert.equal(summary?.files, 1);
  assert.equal(summary?.compact, true);
  assert.equal(summary?.label, '+1 −1');
});

test('recipeRunnerUiOptions derives playback and video flags from project capabilities', () => {
  assert.deepEqual(recipeRunnerUiOptions(null), {
    playbackSlowMs: 0,
    showPlayback: false,
    showRecordVideo: false,
    recordVideo: false,
  });
  assert.deepEqual(
    recipeRunnerUiOptions({
      recipeRunSupportsPlaybackSlow: true,
      recipeRunSupportsVideoRecording: true,
    }),
    {
      playbackSlowMs: DEFAULT_RECIPE_PLAYBACK_SLOW_MS,
      showPlayback: true,
      showRecordVideo: true,
      recordVideo: true,
    },
  );
  assert.equal(
    recipeRunnerUiOptionsForProject('demo', [{ name: 'demo', recipeRunSupportsPlaybackSlow: true }])
      .showPlayback,
    true,
  );
});
