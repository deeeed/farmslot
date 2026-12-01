import assert from 'node:assert/strict';
import { mock, test } from 'node:test';

import type { ReactiveControllerHost } from 'lit';

import type {
  NativeSessionEvent,
  NativeSessionInfo,
  NativeToolDiff,
  NativeTurnUsage,
} from '@farmslot/protocol';
import {
  nativeTimeline,
  nativeTimelineRows,
  nativeToolDisclosureKey,
  nativeTurnUsageLabel,
} from '@farmslot/protocol/client-cache';

import { litBinding, litText } from '../../testing/lit-text.js';
import { DiffTestFilterController } from '../shared/diff-test-filter-controller.js';

import {
  buildNativeDisplayRows,
  countUnifiedDiffLines,
  formatWorkFoldLabel,
  isThinkingEntryOpen,
  isThinkingRowStreaming,
  isToolEntryInProgress,
  isToolRowLive,
  nativeActivityGroupSummary,
  nativeThinkingHeaderLabel,
  nativeToolLiveTail,
  renderThinkingDrawer,
  renderToolInlineDiffs,
  renderToolTail,
  renderTurnTelemetryPill,
  resolveTurnUsageByEntryKey,
  summarizeToolDiffs,
} from './native-session-streaming.js';

const stored = new Map<string, string>();
Object.assign(globalThis, {
  localStorage: {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => void stored.set(key, value),
    removeItem: (key: string) => void stored.delete(key),
  },
});

mock.module('./native-workspace.js', { namedExports: {} });
mock.module('../diff-viewer/pierre-views.js', { namedExports: {} });
mock.module('../../gateway-client.js', { namedExports: { gateway: {} } });
mock.module('../../state.js', {
  namedExports: {
    getState: () => ({ globalFilters: { projects: [], machines: [] }, fleet: null }),
    subscribe: () => () => undefined,
  },
});
mock.module('../../resource-cache.js', {
  namedExports: {
    getResourceCache: () => undefined,
    getResourceWorkspaceAccess: () => 'farm',
    getResourceNativeOwnerId: () => undefined,
    getResourceWorkspaceKey: () => undefined,
    subscribeResourceCache: () => () => undefined,
  },
});

const { NativeSessionView } = await import('./native-session-view.js');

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

function sessionInfo(state: NativeSessionInfo['state'] = 'running'): NativeSessionInfo {
  return {
    id: 'session-1',
    generation: 'gen-1',
    hostPid: 1,
    runner: 'pi',
    nativeSessionId: 'native-1',
    ownerPrincipalId: 'owner',
    executionNodeId: 'local',
    accountContextId: 'acct-1',
    cwd: '/workspace',
    executable: '/usr/local/bin/pi',
    version: '1.0.0',
    mode: 'default',
    accountMode: 'native',
    state,
    capabilities: {
      modes: ['default'],
      streaming: true,
      tools: true,
      approvals: true,
      questions: true,
      interrupt: true,
      resume: true,
    },
  };
}

test('collapsible live thinking renders while active, auto-collapses on assistant text, and preserves manual toggles', () => {
  const prompt = event(1, 'command.submitted', { text: 'Inspect router' });
  const t1 = event(2, 'thinking.delta', { text: 'Checking routes\n', durationMs: 1200 });
  const t2 = event(3, 'thinking.delta', { text: 'Tracing handlers', durationMs: 2400 });

  // Active thinking phase (no assistant text yet): open by default with duration label + pulse.
  const activeRows = nativeTimelineRows(
    nativeTimeline([prompt, t1, t2], { includeThinking: true }),
  );
  const activeThinkingIndex = activeRows.findIndex(
    (row) => row.kind === 'entry' && row.entry.kind === 'thinking',
  );
  assert.ok(activeThinkingIndex >= 0);
  const activeRow = activeRows[activeThinkingIndex];
  assert.equal(activeRow.kind, 'entry');
  assert.equal(isThinkingRowStreaming(activeRows, activeThinkingIndex), true);
  assert.equal(nativeThinkingHeaderLabel(activeRow.entry, true), 'Thinking · 2.4s');

  const overrides = new Map<number, boolean>();
  assert.equal(isThinkingEntryOpen(activeRow.key, true, overrides), true);
  const activeMarkup = litText(
    renderThinkingDrawer({
      entry: activeRow.entry,
      streaming: true,
      open: isThinkingEntryOpen(activeRow.key, true, overrides),
      onToggle: (key, nextOpen) => overrides.set(key, nextOpen),
    }),
  );
  assert.match(activeMarkup, /Thinking · 2\.4s/);
  assert.match(activeMarkup, /Checking routes/);
  assert.match(activeMarkup, /Tracing handlers/);

  // Assistant text begins streaming: thinking auto-collapses unless user manually opened it.
  const t3 = event(4, 'thinking.delta', { text: ' done', durationMs: 3800 });
  const answer = event(5, 'text.delta', { text: 'Here is the fix.' });
  const answeringRows = nativeTimelineRows(
    nativeTimeline([prompt, t1, t2, t3, answer], { includeThinking: true }),
  );
  const settledIndex = answeringRows.findIndex(
    (row) => row.kind === 'entry' && row.entry.kind === 'thinking',
  );
  const settledRow = answeringRows[settledIndex];
  assert.equal(settledRow.kind, 'entry');
  assert.equal(isThinkingRowStreaming(answeringRows, settledIndex), false);
  assert.equal(nativeThinkingHeaderLabel(settledRow.entry, false), 'Thought for 3.8s');
  assert.equal(isThinkingEntryOpen(settledRow.key, false, overrides), false);

  const collapsedTemplate = renderThinkingDrawer({
    entry: settledRow.entry,
    streaming: false,
    open: isThinkingEntryOpen(settledRow.key, false, overrides),
    onToggle: (key, nextOpen) => overrides.set(key, nextOpen),
  });
  const collapsedMarkup = litText(collapsedTemplate);
  assert.match(collapsedMarkup, /Thought for 3\.8s/);
  assert.doesNotMatch(collapsedMarkup, /Tracing handlers/);

  // Manual expansion persists even after more assistant text and turn.completed arrive.
  const toggleHandler = litBinding(collapsedTemplate, /@click=$/);
  assert.equal(typeof toggleHandler, 'function');
  (toggleHandler as () => void)();
  assert.equal(overrides.get(settledRow.key), true);

  const completedRows = nativeTimelineRows(
    nativeTimeline(
      [
        prompt,
        t1,
        t2,
        t3,
        answer,
        event(6, 'text.delta', { text: ' All set.' }),
        event(7, 'turn.completed', { status: 'completed' }),
      ],
      { includeThinking: true },
    ),
  );
  const doneThinking = completedRows.find(
    (row) => row.kind === 'entry' && row.entry.kind === 'thinking',
  );
  assert.ok(doneThinking?.kind === 'entry');
  assert.equal(isThinkingEntryOpen(doneThinking.key, false, overrides), true);

  // Without durationMs, settled thinking falls back cleanly to "Thought".
  const noDurationEntry = nativeTimeline(
    [event(10, 'thinking.delta', { text: 'Silent thought' })],
    {
      includeThinking: true,
    },
  )[0];
  assert.equal(nativeThinkingHeaderLabel(noDurationEntry, true), 'Thinking…');
  assert.equal(nativeThinkingHeaderLabel(noDurationEntry, false), 'Thought');
});

test('live tool.output.delta renders ANSI-stripped tail output directly inside an in_progress tool card', () => {
  const started = event(1, 'tool.started', {
    nativeId: 'bash-1',
    tool: { name: 'bash', kind: 'command', command: 'yarn test', status: 'in_progress' },
  });
  const delta1 = event(2, 'tool.output.delta', {
    nativeId: 'bash-1',
    chunk: '\x1b[32mPASS\x1b[0m suite-a.test.ts\n',
    stream: 'stdout',
  });
  const delta2 = event(3, 'tool.output.delta', {
    nativeId: 'bash-1',
    chunk: '\x1b[36mRUNNING\x1b[0m suite-b.test.ts\n',
    stream: 'stdout',
  });
  const timeline = nativeTimeline([started, delta1, delta2], { includeThinking: true });
  assert.equal(timeline.length, 1);
  assert.equal(isToolEntryInProgress(timeline[0]), true);

  const tail = nativeToolLiveTail(timeline[0].event.tool);
  assert.ok(tail);
  assert.equal(tail.text, 'PASS suite-a.test.ts\nRUNNING suite-b.test.ts');
  assert.ok(!tail.text.includes('\x1b['), 'ANSI escape codes must be stripped');

  const view = new NativeSessionView();
  const rendered = litText(Reflect.get(view, 'renderEntry').call(view, timeline[0], sessionInfo()));
  assert.match(rendered, /Run yarn test/);
  assert.match(rendered, /PASS suite-a\.test\.ts/);
  assert.match(rendered, /RUNNING suite-b\.test\.ts/);
  assert.doesNotMatch(rendered, /\x1b\[/);
});

test('inline diffs render compactly for small tool.diffs and stay collapsible for large diffs', () => {
  const host: ReactiveControllerHost = {
    addController() {},
    removeController() {},
    requestUpdate() {},
    updateComplete: Promise.resolve(true),
  };
  const filter = new DiffTestFilterController(host);

  const smallDiff: NativeToolDiff = {
    path: 'src/app.ts',
    oldText: 'const mode = "old";\n',
    newText: 'const mode = "new";\n',
  };
  const smallSummary = summarizeToolDiffs([smallDiff]);
  assert.ok(smallSummary);
  assert.equal(smallSummary.compact, true);
  assert.equal(smallSummary.additions, 1);
  assert.equal(smallSummary.deletions, 1);
  assert.equal(smallSummary.label, '+1 −1');

  const smallMarkup = litText(
    renderToolInlineDiffs({
      entryKey: 1,
      tool: { name: 'edit', kind: 'file-edit', paths: ['src/app.ts'], diffs: [smallDiff] },
      testFilter: filter,
      diffExpanded: false,
      onToggleDiff: () => undefined,
    }),
  );
  assert.doesNotMatch(smallMarkup, /Show diff/);

  const largeOld = Array.from({ length: 80 }, (_, index) => `line-${index}`).join('\n');
  const largeNew = Array.from({ length: 80 }, (_, index) => `changed-${index}`).join('\n');
  const largeDiff: NativeToolDiff = { path: 'src/large.ts', oldText: largeOld, newText: largeNew };
  let patchCalls = 0;
  const largeSummary = summarizeToolDiffs([largeDiff], () => {
    patchCalls++;
    return '';
  });
  assert.ok(largeSummary);
  assert.equal(largeSummary.compact, false);
  assert.equal(largeSummary.deferred, true);
  assert.equal(patchCalls, 0, 'over-budget diff must not eagerly generate a unified patch');

  const collapsedLarge = litText(
    renderToolInlineDiffs({
      entryKey: 2,
      tool: { name: 'edit', kind: 'file-edit', paths: ['src/large.ts'], diffs: [largeDiff] },
      summary: largeSummary,
      testFilter: filter,
      diffExpanded: false,
      onToggleDiff: () => undefined,
    }),
  );
  assert.match(collapsedLarge, /Show diff · Large diff/);

  // Markdown horizontal rule deletion (`---` -> `----`) and `++counter` addition (`+++counter`).
  const trickyDiff: NativeToolDiff = {
    path: 'README.md',
    oldText: 'heading\n---\n',
    newText: 'heading\n++counter\n',
  };
  const trickySummary = summarizeToolDiffs([trickyDiff]);
  assert.ok(trickySummary);
  assert.equal(trickySummary.additions, 1);
  assert.equal(trickySummary.deletions, 1);
  assert.equal(trickySummary.label, '+1 −1');

  assert.deepEqual(
    countUnifiedDiffLines(
      [
        'diff --git a/doc.md b/doc.md',
        '--- a/doc.md',
        '+++ b/doc.md',
        '@@ -1,2 +1,2 @@',
        ' title',
        '----',
        '+++counter',
      ].join('\n'),
    ),
    { additions: 1, deletions: 1, totalLines: 7 },
  );
});

test('grouped read/search activity folds consecutive reads/searches and enriches work folds', () => {
  const readTool = (seq: number, file: string): NativeSessionEvent =>
    event(seq, 'tool.completed', {
      nativeId: `read-${seq}`,
      tool: { name: 'read', kind: 'file-read', paths: [file], status: 'completed' },
    });
  const searchTool = (seq: number, query: string): NativeSessionEvent =>
    event(seq, 'tool.completed', {
      nativeId: `search-${seq}`,
      tool: { name: 'grep', kind: 'search', paths: [query], status: 'completed' },
    });

  assert.equal(
    nativeActivityGroupSummary([
      readTool(1, 'a.ts').tool,
      readTool(2, 'b.ts').tool,
      readTool(3, 'c.ts').tool,
      readTool(4, 'd.ts').tool,
    ]),
    'Explored 4 files',
  );
  assert.equal(
    nativeActivityGroupSummary([
      searchTool(1, 'foo').tool,
      searchTool(2, 'bar').tool,
      searchTool(3, 'baz').tool,
    ]),
    'Searched 3 queries',
  );
  assert.equal(
    nativeActivityGroupSummary([
      readTool(1, 'a.ts').tool,
      readTool(2, 'b.ts').tool,
      searchTool(3, 'foo').tool,
    ]),
    'Explored 2 files, searched 1 query',
  );
  assert.equal(
    formatWorkFoldLabel('Worked for 3s · 4 tools', [
      readTool(1, 'a.ts').tool,
      readTool(2, 'b.ts').tool,
      readTool(3, 'c.ts').tool,
      readTool(4, 'd.ts').tool,
    ]),
    'Worked for 3s · Explored 4 files',
  );

  const rows = nativeTimelineRows(
    nativeTimeline(
      [
        event(1, 'command.submitted', { text: 'Find usages' }),
        readTool(2, 'src/a.ts'),
        readTool(3, 'src/b.ts'),
        readTool(4, 'src/c.ts'),
        readTool(5, 'src/d.ts'),
        event(6, 'text.delta', { text: 'Found them.' }),
        event(7, 'turn.completed', { status: 'completed', at: '2026-12-01T00:00:04Z' }),
      ],
      { includeThinking: true },
    ),
  );
  const display = buildNativeDisplayRows(rows);
  const group = display.find((item) => item.kind === 'activity-group');
  assert.ok(group);
  assert.equal(group.summary, 'Explored 4 files');
  assert.equal(group.entries.length, 4);

  const work = display.find((item) => item.kind === 'work');
  assert.ok(work);
  assert.equal(work.label, 'Worked for 4s · Explored 4 files');
});

test('turn telemetry pill renders local and hosted usage via nativeTurnUsageLabel without duplication', () => {
  const localUsage: NativeTurnUsage = {
    inputTokens: 1200,
    outputTokens: 420,
    tokensPerSecond: 68,
    costUsd: 0,
    local: true,
  };
  const hostedUsage: NativeTurnUsage = {
    inputTokens: 1200,
    outputTokens: 420,
    tokensPerSecond: 54,
    costUsd: 0.012,
    local: false,
  };

  assert.equal(nativeTurnUsageLabel(localUsage), '1.2k in · 420 out · 68 tok/s · local');
  assert.equal(nativeTurnUsageLabel(hostedUsage), '1.2k in · 420 out · 54 tok/s · $0.01');
  assert.match(
    litText(renderTurnTelemetryPill(localUsage)),
    /1\.2k in · 420 out · 68 tok\/s · local/,
  );
  assert.match(
    litText(renderTurnTelemetryPill(hostedUsage)),
    /1\.2k in · 420 out · 54 tok\/s · \$0\.01/,
  );

  // Completed turn attaches telemetry once onto its assistant entry, not twice on status/work.
  const rows = nativeTimelineRows(
    nativeTimeline(
      [
        event(1, 'command.submitted', { text: 'Summarize' }),
        event(2, 'text.delta', { text: 'Done.' }),
        event(3, 'turn.completed', { status: 'completed', usage: localUsage }),
      ],
      { includeThinking: true },
    ),
  );
  const usageMap = resolveTurnUsageByEntryKey(rows);
  assert.equal(usageMap.size, 1);
  const assistantRow = rows.find((row) => row.kind === 'entry' && row.entry.kind === 'assistant');
  assert.ok(assistantRow?.kind === 'entry');
  assert.deepEqual(usageMap.get(assistantRow.key), localUsage);

  const view = new NativeSessionView();
  const renderedAssistant = litText(
    Reflect.get(view, 'renderEntry').call(
      view,
      assistantRow.entry,
      sessionInfo('idle'),
      false,
      true,
      {
        turnUsage: usageMap.get(assistantRow.key),
      },
    ),
  );
  assert.match(renderedAssistant, /1\.2k in · 420 out · 68 tok\/s · local/);
});

test('running or manually expanded read/search tools stay visible outside collapsed activity groups', () => {
  const completedRead = event(2, 'tool.completed', {
    nativeId: 'read-1',
    tool: { name: 'read', kind: 'file-read', paths: ['src/a.ts'], status: 'completed' },
  });
  const runningSearch = event(3, 'tool.started', {
    nativeId: 'search-2',
    tool: {
      name: 'grep',
      kind: 'search',
      paths: ['src'],
      status: 'in_progress',
      output: 'matching lines\n',
    },
  });
  const rows = nativeTimelineRows(
    nativeTimeline(
      [event(1, 'command.submitted', { text: 'Explore' }), completedRead, runningSearch],
      { includeThinking: true },
    ),
  );
  const display = buildNativeDisplayRows(rows);
  assert.equal(
    display.some((item) => item.kind === 'activity-group'),
    false,
    'in_progress read/search must not collapse with the preceding completed read',
  );
  assert.equal(
    display.filter((item) => item.kind === 'entry' && item.row.entry.kind === 'tool').length,
    2,
  );

  // Manually expanded completed tool also stays outside collapsed activity groups.
  const secondRead = event(4, 'tool.completed', {
    nativeId: 'read-2',
    tool: { name: 'read', kind: 'file-read', paths: ['src/b.ts'], status: 'completed' },
  });
  const completedRows = nativeTimelineRows(
    nativeTimeline(
      [event(1, 'command.submitted', { text: 'Explore' }), completedRead, secondRead],
      {
        includeThinking: true,
      },
    ),
  );
  const expanded = new Set([nativeToolDisclosureKey(completedRead.sequence)]);
  const ungrouped = buildNativeDisplayRows(completedRows, { expandedMessages: expanded });
  assert.equal(
    ungrouped.some((item) => item.kind === 'activity-group'),
    false,
    'manually expanded read tool must stay visible outside a collapsed group',
  );
});

test('unfinished tools render as stopped Output after a turn or session ends', () => {
  const started = event(2, 'tool.started', {
    nativeId: 'bash-crash',
    tool: {
      name: 'bash',
      kind: 'command',
      command: 'yarn build',
      status: 'in_progress',
      output: 'compiling...\n',
    },
  });
  const liveRows = nativeTimelineRows(
    nativeTimeline([event(1, 'command.submitted', { text: 'Build' }), started], {
      includeThinking: true,
    }),
  );
  const liveToolIndex = liveRows.findIndex(
    (row) => row.kind === 'entry' && row.entry.kind === 'tool',
  );
  assert.equal(isToolRowLive(liveRows, liveToolIndex, 'running'), true);
  assert.equal(isToolRowLive(liveRows, liveToolIndex, 'closed'), false);

  const closedRows = nativeTimelineRows(
    nativeTimeline(
      [
        event(1, 'command.submitted', { text: 'Build' }),
        started,
        event(3, 'session.closed', { status: 'interrupted' }),
      ],
      { includeThinking: true },
    ),
  );
  const closedToolIndex = closedRows.findIndex(
    (row) => row.kind === 'entry' && row.entry.kind === 'tool',
  );
  const closedToolRow = closedRows[closedToolIndex];
  assert.equal(closedToolRow.kind, 'entry');
  assert.equal(isToolRowLive(closedRows, closedToolIndex, 'closed'), false);

  const stoppedTail = nativeToolLiveTail(closedToolRow.entry.event.tool, { live: false });
  assert.ok(stoppedTail);
  assert.equal(stoppedTail.streaming, false);
  const stoppedTailMarkup = litText(renderToolTail(stoppedTail, false));
  assert.match(stoppedTailMarkup, /Output/);
  assert.doesNotMatch(stoppedTailMarkup, /Live output/);

  const view = new NativeSessionView();
  const renderedStopped = litText(
    Reflect.get(view, 'renderEntry').call(
      view,
      closedToolRow.entry,
      sessionInfo('closed'),
      false,
      true,
      { toolLive: false },
    ),
  );
  assert.match(renderedStopped, /Stopped/);
  assert.match(renderedStopped, /compiling\.\.\./);
  assert.doesNotMatch(renderedStopped, /Live output/);
});

test('steering messages inside an active turn keep turn telemetry attached to the turn assistant entry', () => {
  const usage: NativeTurnUsage = {
    inputTokens: 900,
    outputTokens: 300,
    tokensPerSecond: 60,
    local: true,
  };
  const rows = nativeTimelineRows(
    nativeTimeline(
      [
        event(1, 'command.submitted', { commandId: 'cmd-1', text: 'Initial task' }),
        event(2, 'text.delta', { commandId: 'cmd-1', text: 'Working on step 1.' }),
        event(3, 'command.accepted', { commandId: 'cmd-steer', text: 'Also check edge cases' }),
        event(4, 'turn.completed', { commandId: 'cmd-1', status: 'completed', usage }),
      ],
      { includeThinking: true },
    ),
  );
  const usageMap = resolveTurnUsageByEntryKey(rows);
  const assistantRow = rows.find((row) => row.kind === 'entry' && row.entry.kind === 'assistant');
  const statusRow = rows.find((row) => row.kind === 'entry' && row.entry.kind === 'status');
  assert.ok(assistantRow?.kind === 'entry');
  assert.ok(statusRow?.kind === 'entry');
  assert.deepEqual(usageMap.get(assistantRow.key), usage);
  assert.equal(usageMap.get(statusRow.key), undefined);
});
