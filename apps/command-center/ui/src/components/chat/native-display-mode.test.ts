import assert from 'node:assert/strict';
import test from 'node:test';

import { html } from 'lit';

import type { NativeSessionEvent } from '@farmslot/protocol';
import { nativeTimeline, nativeTimelineRows } from '@farmslot/protocol/client-cache';

import { litText } from '../../testing/lit-text.js';

import {
  buildNativeDisplayRowsForMode,
  NATIVE_DISPLAY_MODE_STORAGE_KEY,
  nativeDisplayModeLabel,
  nextNativeDisplayMode,
  normalizeNativeDisplayMode,
  readNativeDisplayMode,
  renderQuietTurnPill,
  resolveFoldOpenForMode,
  resolveThinkingOpenForMode,
  resolveToolExpandedForMode,
  type StorageLike,
  writeNativeDisplayMode,
} from './native-display-mode.js';

function event(
  sequence: number,
  type: NativeSessionEvent['type'],
  extra: Partial<NativeSessionEvent> = {},
): NativeSessionEvent {
  return {
    sessionId: 'sess-1',
    generation: '1',
    sequence,
    at: new Date(1_700_000_000_000 + sequence * 1000).toISOString(),
    type,
    ...extra,
  };
}

test('display mode normalization, cycling, and localStorage persistence default safely to standard', () => {
  assert.equal(normalizeNativeDisplayMode(undefined), 'standard');
  assert.equal(normalizeNativeDisplayMode('bogus'), 'standard');
  assert.equal(normalizeNativeDisplayMode('quiet'), 'quiet');
  assert.equal(normalizeNativeDisplayMode('verbose'), 'verbose');

  assert.equal(nextNativeDisplayMode('standard'), 'quiet');
  assert.equal(nextNativeDisplayMode('quiet'), 'verbose');
  assert.equal(nextNativeDisplayMode('verbose'), 'standard');
  assert.equal(nativeDisplayModeLabel('quiet'), 'Quiet');
  assert.equal(nativeDisplayModeLabel('standard'), 'Standard');
  assert.equal(nativeDisplayModeLabel('verbose'), 'Verbose');

  const backing = new Map<string, string>();
  const storage: StorageLike = {
    getItem: (key) => backing.get(key) ?? null,
    setItem: (key, value) => {
      backing.set(key, value);
    },
  };
  assert.equal(readNativeDisplayMode(storage), 'standard');
  assert.equal(writeNativeDisplayMode('quiet', storage), true);
  assert.equal(backing.get(NATIVE_DISPLAY_MODE_STORAGE_KEY), 'quiet');
  assert.equal(readNativeDisplayMode(storage), 'quiet');

  const brokenStorage: StorageLike = {
    getItem() {
      throw new Error('blocked');
    },
    setItem() {
      throw new Error('blocked');
    },
  };
  assert.equal(readNativeDisplayMode(brokenStorage), 'standard');
  assert.equal(writeNativeDisplayMode('verbose', brokenStorage), false);
});

test('thinking, work fold, and tool expansion respect verbose defaults and manual overrides', () => {
  const overrides = new Map<number, boolean>();
  assert.equal(resolveThinkingOpenForMode(10, false, overrides, 'standard'), false);
  assert.equal(resolveThinkingOpenForMode(10, true, overrides, 'standard'), true);
  assert.equal(resolveThinkingOpenForMode(10, false, overrides, 'verbose'), true);
  overrides.set(10, false);
  assert.equal(resolveThinkingOpenForMode(10, false, overrides, 'verbose'), false);

  const fold = {
    kind: 'work' as const,
    key: 20,
    label: 'Worked for 4s · 2 tools',
    tools: [11, 12],
  };
  assert.equal(resolveFoldOpenForMode(20, fold, new Set(), new Map(), 'standard'), false);
  assert.equal(resolveFoldOpenForMode(20, fold, new Set(), new Map(), 'verbose'), true);
  assert.equal(
    resolveFoldOpenForMode(20, fold, new Set(), new Map([[20, false]]), 'verbose'),
    false,
  );

  assert.equal(resolveToolExpandedForMode(11, 'standard', new Set(), new Set()), false);
  assert.equal(resolveToolExpandedForMode(11, 'standard', new Set(['tool:11']), new Set()), true);
  assert.equal(resolveToolExpandedForMode(11, 'verbose', new Set(), new Set()), true);
  assert.equal(resolveToolExpandedForMode(11, 'verbose', new Set(), new Set(['tool:11'])), false);
});

test('quiet mode collapses a settled turn thinking + tools + work fold into a single expandable summary pill', () => {
  const events: NativeSessionEvent[] = [
    event(1, 'command.submitted', { commandId: 'c1', text: 'Check fleet status' }),
    event(2, 'thinking.delta', { commandId: 'c1', text: 'Checking nodes first' }),
    event(3, 'tool.started', {
      commandId: 'c1',
      nativeId: 't1',
      tool: { name: 'Read', title: 'Read status', kind: 'file-read', status: 'in_progress' },
    }),
    event(4, 'tool.completed', {
      commandId: 'c1',
      nativeId: 't1',
      tool: { name: 'Read', title: 'Read status', kind: 'file-read', status: 'completed' },
    }),
    event(5, 'tool.started', {
      commandId: 'c1',
      nativeId: 't2',
      tool: { name: 'Grep', title: 'Search logs', kind: 'search', status: 'in_progress' },
    }),
    event(6, 'tool.completed', {
      commandId: 'c1',
      nativeId: 't2',
      tool: { name: 'Grep', title: 'Search logs', kind: 'search', status: 'completed' },
    }),
    event(7, 'text.delta', { commandId: 'c1', text: 'All nodes are healthy.' }),
    event(8, 'turn.completed', { commandId: 'c1', status: 'completed' }),
  ];

  const entries = nativeTimeline(events, { includeThinking: true });
  const rows = nativeTimelineRows(entries);

  const quietRows = buildNativeDisplayRowsForMode(rows, {
    mode: 'quiet',
    sessionState: 'idle',
  });

  const quietPills = quietRows.filter((row) => row.kind === 'quiet-turn');
  assert.equal(quietPills.length, 1);
  const pill = quietPills[0]!;
  assert.equal(pill.streaming, false);
  assert.equal(pill.stepCount, 3);
  assert.equal(pill.thinkingCount, 1);
  assert.equal(pill.toolCount, 2);
  assert.match(pill.label, /^Worked .+ · 3 steps$/);
  assert.equal(
    quietRows.some((row) => row.kind === 'work'),
    false,
  );
  assert.equal(
    quietRows.some(
      (row) =>
        row.kind === 'entry' &&
        (row.row.entry.kind === 'thinking' || row.row.entry.kind === 'tool'),
    ),
    false,
  );
  assert.equal(
    quietRows.some((row) => row.kind === 'entry' && row.row.entry.kind === 'assistant'),
    true,
  );

  // Collapsed pill renders summary without details; expanded pill renders hidden entries inline.
  const collapsedMarkup = litText(
    renderQuietTurnPill({
      item: pill,
      expanded: false,
      onToggle: () => {},
      renderHiddenEntry: ({ row }) => html`<div class="hidden-step">${row.entry.kind}</div>`,
    }),
  );
  assert.match(collapsedMarkup, /native-quiet-turn-pill/);
  assert.doesNotMatch(collapsedMarkup, /native-quiet-turn-details/);

  const expandedMarkup = litText(
    renderQuietTurnPill({
      item: pill,
      expanded: true,
      onToggle: () => {},
      renderHiddenEntry: ({ row }) => html`<div class="hidden-step">${row.entry.kind}</div>`,
    }),
  );
  assert.match(expandedMarkup, /native-quiet-turn-details/);
  assert.match(expandedMarkup, /thinking/);
  assert.match(expandedMarkup, /tool/);
});

test('quiet mode shows live phase line while streaming and omits pills on pure chat turns', () => {
  const streamingEvents: NativeSessionEvent[] = [
    event(1, 'command.submitted', { commandId: 'c1', text: 'Simple hello' }),
    event(2, 'text.delta', { commandId: 'c1', text: 'Hi there!' }),
    event(3, 'turn.completed', { commandId: 'c1', status: 'completed' }),
    event(4, 'command.submitted', { commandId: 'c2', text: 'Check git status' }),
    event(5, 'thinking.delta', { commandId: 'c2', text: 'Need to inspect repo' }),
    event(6, 'tool.started', {
      commandId: 'c2',
      nativeId: 't1',
      tool: { name: 'Bash', title: 'Checking status', kind: 'command', status: 'in_progress' },
    }),
  ];

  const entries = nativeTimeline(streamingEvents, { includeThinking: true });
  const rows = nativeTimelineRows(entries);

  const quietRows = buildNativeDisplayRowsForMode(rows, {
    mode: 'quiet',
    sessionState: 'running',
  });
  const quietPills = quietRows.filter((row) => row.kind === 'quiet-turn');
  assert.equal(quietPills.length, 1);
  assert.equal(quietPills[0]!.streaming, true);
  assert.equal(quietPills[0]!.label, 'Working · Checking status…');

  // Verbose mode keeps individual tools flat without collapsing consecutive explore tools.
  const verboseRows = buildNativeDisplayRowsForMode(rows, {
    mode: 'verbose',
    sessionState: 'running',
  });
  assert.equal(
    verboseRows.some((row) => row.kind === 'activity-group' || row.kind === 'quiet-turn'),
    false,
  );
});

test('quiet mode keeps steered user messages inside the live turn and uses stable entry-based turn keys', () => {
  const events: NativeSessionEvent[] = [
    event(10, 'command.submitted', { commandId: 'c1', text: 'Run checks' }),
    event(11, 'tool.started', {
      commandId: 'c1',
      nativeId: 't1',
      tool: { name: 'Bash', title: 'Running unit tests', kind: 'command', status: 'in_progress' },
    }),
    event(12, 'tool.completed', {
      commandId: 'c1',
      nativeId: 't1',
      tool: { name: 'Bash', title: 'Running unit tests', kind: 'command', status: 'completed' },
    }),
    event(13, 'command.submitted', { commandId: 'c2', text: 'Also check build' }),
    event(14, 'tool.started', {
      commandId: 'c1',
      nativeId: 't2',
      tool: { name: 'Bash', title: 'Building bundle', kind: 'command', status: 'in_progress' },
    }),
  ];

  const rows = nativeTimelineRows(nativeTimeline(events, { includeThinking: true }));
  const quietRows = buildNativeDisplayRowsForMode(rows, {
    mode: 'quiet',
    sessionState: 'running',
  });
  const pills = quietRows.filter((row) => row.kind === 'quiet-turn');
  assert.equal(pills.length, 1);
  assert.equal(pills[0]!.streaming, true);
  assert.equal(pills[0]!.toolCount, 2);
  assert.equal(pills[0]!.turnKey, 'quiet-turn:11');
  assert.equal(
    quietRows.filter((row) => row.kind === 'entry' && row.row.entry.kind === 'user').length,
    2,
  );
});
