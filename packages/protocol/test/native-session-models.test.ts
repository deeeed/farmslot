import assert from 'node:assert/strict';
import test from 'node:test';

import {
  nativeTimeline,
  type NativeTimelineEntry,
  nativeTimelineRows,
} from '../src/client-cache/index.js';
import {
  formatChoiceCardReply,
  formatConfirmCardReply,
  formatDispatchCardReply,
  validateInteractiveCard,
} from '../src/interactive-cards.js';
import {
  artifactKindLabel,
  buildCompactSlashPrompt,
  buildNativeDisplayRows,
  buildNativeDisplayRowsForMode,
  countConversationArtifactDecisions,
  countUnifiedDiffLines,
  DEFAULT_SLASH_MATCH_LIMIT,
  dispatchSlashCommand,
  extractConversationArtifacts,
  formatThinkingDuration,
  inferredCardReceipts,
  isKnownSlashCommandDraft,
  matchSlashCommandQuery,
  mergeSlashCommandCatalog,
  NATIVE_SLASH_COMMANDS,
  nextNativeDisplayMode,
  normalizeNativeDisplayMode,
  projectQuietTimelineRows,
  resolveFoldOpenForMode,
  resolveThinkingOpenForMode,
  selectSlashCommandItem,
  splitConversationArtifacts,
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

test('mergeSlashCommandCatalog, dynamic matching, selection, and native compaction routing work end-to-end', () => {
  const catalog = mergeSlashCommandCatalog(
    [
      { name: 'compact', description: 'duplicate built-in', source: 'runner' },
      { name: 'codex-review', description: 'Run Codex review', source: 'skill' },
      {
        name: '/skill:foo_bar',
        description: 'Namespaced skill',
        argumentHint: '<target>',
        source: 'skill',
      },
      { name: 'brainstorm', description: 'Refine an idea', source: 'skill' },
      { name: 'review-pr', description: 'Review pull request', source: 'runner' },
      { name: 'bad/path', description: 'Ignored path-like name', source: 'runner' },
    ],
    { supportsNativeCompaction: true },
  );

  // Built-ins stay first, duplicates of built-ins are excluded, and dynamic entries are sorted.
  assert.deepEqual(
    catalog.map((item) => item.id),
    [
      'quiet',
      'standard',
      'verbose',
      'visual',
      'compact',
      'brainstorm',
      'codex-review',
      'review-pr',
      'skill:foo_bar',
    ],
  );
  const compactSpec = catalog.find((item) => item.id === 'compact')!;
  assert.match(compactSpec.description, /natively/i);

  // Prefix matches rank ahead of token-boundary and substring matches.
  assert.deepEqual(
    matchSlashCommandQuery('/review', catalog).map((item) => item.id),
    ['review-pr', 'codex-review'],
  );
  assert.deepEqual(
    matchSlashCommandQuery('/skill:foo', catalog).map((item) => item.id),
    ['skill:foo_bar'],
  );
  assert.deepEqual(
    matchSlashCommandQuery('/foo_b', catalog).map((item) => item.id),
    ['skill:foo_bar'],
  );
  assert.deepEqual(matchSlashCommandQuery('/Users/example/path', catalog), []);

  // Picking dynamic skills/runner items populates draft with trailing space and clean notice.
  const skillSpec = catalog.find((item) => item.id === 'skill:foo_bar')!;
  assert.equal(skillSpec.badge, 'Skill');
  assert.equal(skillSpec.usage, '/skill:foo_bar <target>');
  assert.deepEqual(selectSlashCommandItem(skillSpec, { supportsNativeCompaction: true }), {
    kind: 'update-draft',
    draft: '/skill:foo_bar ',
    notice: 'Inserted /skill:foo_bar (<target>). Add arguments or send.',
  });

  // Dynamic skills pass through verbatim when dispatched.
  assert.deepEqual(dispatchSlashCommand('/skill:foo_bar src/app.ts'), { kind: 'passthrough' });
  assert.deepEqual(dispatchSlashCommand('/codex-review --staged'), { kind: 'passthrough' });

  // Native compaction routing sends raw /compact when supported, summary prompt otherwise.
  assert.deepEqual(dispatchSlashCommand('/compact', { supportsNativeCompaction: true }), {
    kind: 'send-prompt',
    command: 'compact',
    prompt: '/compact',
    native: true,
  });
  assert.deepEqual(
    dispatchSlashCommand('/compact keep auth state', { supportsNativeCompaction: true }),
    {
      kind: 'send-prompt',
      command: 'compact',
      prompt: '/compact keep auth state',
      native: true,
    },
  );
  assert.equal(
    buildCompactSlashPrompt('focus', { supportsNativeCompaction: true }),
    '/compact focus',
  );
  assert.deepEqual(selectSlashCommandItem(compactSpec, { supportsNativeCompaction: true }), {
    kind: 'update-draft',
    draft: '/compact ',
    notice: 'Press send to compact context natively, or add a focus topic.',
  });

  // Known slash command drafts are recognized so context prefixes never break leading `/`.
  assert.equal(isKnownSlashCommandDraft('/codex-review --staged', catalog), true);
  assert.equal(isKnownSlashCommandDraft('/skill:foo_bar target', catalog), true);
  assert.equal(isKnownSlashCommandDraft('/Users/example/path', catalog), false);
  assert.equal(isKnownSlashCommandDraft('/unknown-cmd', catalog), false);

  // Catalog results are memoized per advertised array reference and matches are bounded.
  const largeAdvertised = Array.from({ length: 80 }, (_, index) => ({
    name: `skill-${String(index).padStart(2, '0')}`,
    source: 'skill' as const,
  }));
  const largeA = mergeSlashCommandCatalog(largeAdvertised);
  const largeB = mergeSlashCommandCatalog(largeAdvertised);
  assert.equal(largeA, largeB);
  assert.equal(matchSlashCommandQuery('/', largeA).length, DEFAULT_SLASH_MATCH_LIMIT);
  assert.deepEqual(
    matchSlashCommandQuery('/skill-79', largeA).map((item) => item.id),
    ['skill-79'],
  );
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

function cardEntry(key: number, cards: readonly Record<string, unknown>[]): NativeTimelineEntry {
  const text = cards
    .map((card) => ['```farmslot-card', JSON.stringify(card), '```'].join('\n'))
    .join('\n\n');
  return { key, kind: 'assistant', text, event: event(key, 'text.delta', { text }) };
}

function userEntry(key: number, text: string): NativeTimelineEntry {
  return { key, kind: 'user', text, event: event(key, 'command.submitted', { text }) };
}

const targetChoice = {
  kind: 'choice',
  id: 'target',
  title: 'Pick a target',
  questions: [
    { id: 'env', prompt: 'Environment', options: [{ label: 'Staging' }, { label: 'Prod' }] },
  ],
};
const shipConfirm = { kind: 'confirm', title: 'Ship it?', confirmLabel: 'Ship' };
const runLinks = {
  kind: 'navigate',
  title: 'Run links',
  links: [{ label: 'Open run', target: { view: 'run', runId: 'r1' } }],
};

test('artifacts split open decisions from past cards with receipt summaries and info cards', () => {
  const items = extractConversationArtifacts(
    [
      cardEntry(1, [targetChoice, runLinks]),
      cardEntry(2, [shipConfirm]),
      cardEntry(3, [{ ...shipConfirm, title: 'Deploy now?' }]),
    ],
    {
      sessionScope: 's',
      cardReceipts: {
        's:2:0': { phase: 'submitted', summary: 'Ship' },
        's:3:0': { phase: 'dismissed' },
      },
    },
  );
  assert.deepEqual(
    items.map((item) => [item.title, item.decisionState, item.receiptLabel, item.receiptSummary]),
    [
      ['Pick a target', 'open', undefined, undefined],
      ['Run links', 'info', undefined, undefined],
      ['Ship it?', 'handled', 'Sent', 'Ship'],
      ['Deploy now?', 'dismissed', 'Dismissed', undefined],
    ],
  );
  assert.deepEqual(countConversationArtifactDecisions(items), { total: 4, openDecisionCount: 1 });
  const { open, past } = splitConversationArtifacts(items);
  assert.deepEqual(
    open.map((item) => item.title),
    ['Pick a target'],
  );
  assert.deepEqual(
    past.map((item) => item.title),
    ['Deploy now?', 'Ship it?', 'Run links'],
  );
});

test('a card answered on another device reads as handled from the formatted reply turn', () => {
  const choice = validateInteractiveCard(targetChoice);
  const confirm = validateInteractiveCard(shipConfirm);
  assert.ok(choice?.kind === 'choice' && confirm?.kind === 'confirm');
  const items = extractConversationArtifacts([
    cardEntry(1, [targetChoice]),
    cardEntry(2, [shipConfirm]),
    userEntry(3, '[worker] review finished, queued notification'),
    userEntry(4, `[Current screen: chat]\n\n${formatChoiceCardReply(choice, { env: ['Prod'] })}`),
    userEntry(5, formatConfirmCardReply(confirm, { decision: 'cancel' })),
  ]);
  assert.deepEqual(
    items.map((item) => [item.decisionState, item.receiptLabel, item.receiptSummary]),
    [
      ['handled', 'Sent', 'Prod'],
      ['handled', 'Sent', 'Cancelled (Cancel)'],
    ],
  );
  assert.equal(countConversationArtifactDecisions(items).openDecisionCount, 0);
});

test('only a later card with the same id supersedes; follow-up user turns keep a card open', () => {
  const items = extractConversationArtifacts([
    cardEntry(1, [targetChoice, shipConfirm]),
    userEntry(2, 'Actually, which one is faster?'),
    cardEntry(3, [{ ...targetChoice, title: 'Pick a target, revised' }]),
    cardEntry(4, [shipConfirm]),
  ]);
  assert.deepEqual(
    items.map((item) => [item.entryKey, item.decisionState, item.receiptLabel]),
    [
      [1, 'superseded', 'Superseded'],
      [1, 'open', undefined],
      [3, 'open', undefined],
      [4, 'open', undefined],
    ],
  );
  assert.equal(countConversationArtifactDecisions(items).openDecisionCount, 3);
});

test('a reply two open cards could take marks neither, and a card answered here consumes its own reply', () => {
  const confirm = validateInteractiveCard(shipConfirm);
  assert.ok(confirm?.kind === 'confirm');
  const reply = formatConfirmCardReply(confirm, { decision: 'confirm' });
  const entries = [cardEntry(1, [shipConfirm]), cardEntry(2, [shipConfirm]), userEntry(3, reply)];
  // Another device: both same-title cards could take the reply, so neither is marked.
  assert.deepEqual(
    extractConversationArtifacts(entries).map((item) => item.decisionState),
    ['open', 'open'],
  );
  // The answering device: card 2 holds the receipt and its own reply; card 1 stays open.
  const here = extractConversationArtifacts(entries, {
    sessionScope: 's',
    cardReceipts: { 's:2:0': { phase: 'submitted', summary: 'Ship' } },
  });
  assert.deepEqual(
    here.map((item) => [item.decisionState, item.receiptInferred]),
    [
      ['open', undefined],
      ['handled', undefined],
    ],
  );
});

test('dispatch replies from any device mark the dispatch card handled, with an inferred receipt', () => {
  const dispatch = { kind: 'dispatch', title: 'Run the fix', project: 'farmslot' };
  const card = validateInteractiveCard(dispatch);
  assert.ok(card?.kind === 'dispatch');
  for (const [selection, summary] of [
    [{}, 'Confirmed defaults'],
    [{ runner: 'codex', note: 'go' }, 'Runner: codex · Note: go'],
  ] as const) {
    const items = extractConversationArtifacts(
      [cardEntry(1, [dispatch]), userEntry(2, formatDispatchCardReply(card, selection))],
      { sessionScope: 's' },
    );
    assert.equal(items[0]?.decisionState, 'handled');
    assert.equal(items[0]?.receiptSummary, summary);
    assert.deepEqual(inferredCardReceipts(items), {
      [items[0]!.cardKey]: { phase: 'submitted', summary },
    });
  }
});

test('a reply sent before its card is re-issued never moves to another same-title card', () => {
  const ship = (id: string) => ({ kind: 'confirm', id, title: 'Ship?', confirmLabel: 'Ship' });
  const card = validateInteractiveCard(ship('staging'));
  assert.ok(card?.kind === 'confirm');
  const entries = [
    cardEntry(1, [ship('staging'), ship('production')]),
    userEntry(2, formatConfirmCardReply(card, { decision: 'confirm' })),
    cardEntry(3, [ship('staging')]),
  ];
  const items = extractConversationArtifacts(entries, { sessionScope: 's' });
  assert.deepEqual(
    items.map((item) => [item.id, item.decisionState, item.receiptInferred]),
    [
      ['1:0', 'superseded', undefined],
      ['1:1', 'open', undefined],
      ['3:0', 'open', undefined],
    ],
  );
  assert.deepEqual(inferredCardReceipts(items), {});
});
