import assert from 'node:assert/strict';
import test from 'node:test';

import type { NativeSessionEvent } from '@farmslot/protocol';
import { nativeTimeline, nativeTimelineRows } from '@farmslot/protocol/client-cache';

import {
  nativeTranscriptItemKey,
  nativeTranscriptItemType,
  nativeTranscriptListForMode,
} from './native-conversation';
import {
  type AsyncStorageLike,
  buildQuietTimelineRows,
  loadNativeDisplayMode,
  NATIVE_DISPLAY_MODE_STORAGE_KEY,
  nativeDisplayModeLabel,
  nextNativeDisplayMode,
  normalizeNativeDisplayMode,
  resolveFoldOpenForMode,
  resolveThinkingOpenForMode,
  saveNativeDisplayMode,
} from './native-display-mode';

function event(
  sequence: number,
  type: NativeSessionEvent['type'],
  extra: Partial<NativeSessionEvent> = {},
): NativeSessionEvent {
  return {
    sessionId: 'sess-comp',
    generation: '1',
    sequence,
    at: new Date(1_700_000_000_000 + sequence * 1000).toISOString(),
    type,
    ...extra,
  };
}

test('Companion display mode normalization, cycling, and AsyncStorage persistence default to standard', async () => {
  assert.equal(normalizeNativeDisplayMode(null), 'standard');
  assert.equal(normalizeNativeDisplayMode('invalid'), 'standard');
  assert.equal(normalizeNativeDisplayMode('quiet'), 'quiet');
  assert.equal(normalizeNativeDisplayMode('verbose'), 'verbose');

  assert.equal(nextNativeDisplayMode('standard'), 'quiet');
  assert.equal(nextNativeDisplayMode('quiet'), 'verbose');
  assert.equal(nextNativeDisplayMode('verbose'), 'standard');
  assert.equal(nativeDisplayModeLabel('quiet'), 'Quiet');
  assert.equal(nativeDisplayModeLabel('standard'), 'Standard');
  assert.equal(nativeDisplayModeLabel('verbose'), 'Verbose');

  const backing = new Map<string, string>();
  const storage: AsyncStorageLike = {
    async getItem(key) {
      return backing.get(key) ?? null;
    },
    async setItem(key, value) {
      backing.set(key, value);
    },
  };
  assert.equal(await loadNativeDisplayMode(storage), 'standard');
  await saveNativeDisplayMode(storage, 'quiet');
  assert.equal(backing.get(NATIVE_DISPLAY_MODE_STORAGE_KEY), 'quiet');
  assert.equal(await loadNativeDisplayMode(storage), 'quiet');

  const failingStorage: AsyncStorageLike = {
    async getItem() {
      throw new Error('disk unavailable');
    },
    async setItem() {
      throw new Error('disk unavailable');
    },
  };
  assert.equal(await loadNativeDisplayMode(failingStorage), 'standard');
  await saveNativeDisplayMode(failingStorage, 'verbose');
});

test('Companion thinking and fold expansion default open in verbose mode and honor overrides', () => {
  assert.equal(resolveThinkingOpenForMode(5, false, {}, 'standard'), false);
  assert.equal(resolveThinkingOpenForMode(5, true, {}, 'standard'), true);
  assert.equal(resolveThinkingOpenForMode(5, false, {}, 'verbose'), true);
  assert.equal(resolveThinkingOpenForMode(5, false, { '5': false }, 'verbose'), false);

  const fold = { kind: 'work' as const, key: 12, label: 'Worked for 3s · 2 tools', tools: [7, 8] };
  assert.equal(resolveFoldOpenForMode(12, fold, new Set(), {}, 'standard'), false);
  assert.equal(resolveFoldOpenForMode(12, fold, new Set(), {}, 'verbose'), true);
  assert.equal(resolveFoldOpenForMode(12, fold, new Set(), { '12': false }, 'verbose'), false);
});

test('quiet mode collapses settled thinking + tools into one expandable pill and expands hidden rows inline', () => {
  const events: NativeSessionEvent[] = [
    event(1, 'command.submitted', { commandId: 'c1', text: 'Inspect status' }),
    event(2, 'thinking.delta', { commandId: 'c1', text: 'Reading state' }),
    event(3, 'tool.started', {
      commandId: 'c1',
      nativeId: 't1',
      tool: { name: 'Read', title: 'Read config', kind: 'file-read', status: 'in_progress' },
    }),
    event(4, 'tool.completed', {
      commandId: 'c1',
      nativeId: 't1',
      tool: { name: 'Read', title: 'Read config', kind: 'file-read', status: 'completed' },
    }),
    event(5, 'text.delta', { commandId: 'c1', text: 'Everything is ready.' }),
    event(6, 'turn.completed', { commandId: 'c1', status: 'completed' }),
  ];

  const entries = nativeTimeline(events, { includeThinking: true });
  const rows = nativeTimelineRows(entries);

  const collapsed = nativeTranscriptListForMode(rows, {
    mode: 'quiet',
    foldIsOpen: () => false,
    expandedQuietTurns: new Set(),
    sessionState: 'idle',
    pendingCommandId: undefined,
    requests: [],
  });
  const quietItems = collapsed.items.filter((item) => item.kind === 'quiet-turn');
  assert.equal(quietItems.length, 1);
  const pill = quietItems[0]!;
  assert.equal(pill.streaming, false);
  assert.equal(pill.stepCount, 2);
  assert.match(pill.label, /^Worked .+ · 2 steps$/);
  assert.equal(nativeTranscriptItemKey(pill), pill.turnKey);
  assert.equal(nativeTranscriptItemType(pill), 'quiet-turn');
  assert.equal(
    collapsed.items.some(
      (item) =>
        item.kind === 'work' ||
        (item.kind === 'entry' && (item.entry.kind === 'thinking' || item.entry.kind === 'tool')),
    ),
    false,
  );

  // Expanding the quiet turn reveals the hidden thinking & tool rows inline right after the pill.
  const expanded = nativeTranscriptListForMode(rows, {
    mode: 'quiet',
    foldIsOpen: () => false,
    expandedQuietTurns: new Set([pill.turnKey]),
    sessionState: 'idle',
    pendingCommandId: undefined,
    requests: [],
  });
  const pillIdx = expanded.items.findIndex((item) => item.kind === 'quiet-turn');
  assert.ok(pillIdx >= 0);
  const nextOne = expanded.items[pillIdx + 1];
  const nextTwo = expanded.items[pillIdx + 2];
  assert.equal(nextOne?.kind === 'entry' && nextOne.entry.kind, 'thinking');
  assert.equal(nextTwo?.kind === 'entry' && nextTwo.entry.kind, 'tool');
});

test('quiet mode shows live streaming phase line for active tools and omits pills when no activity occurred', () => {
  const events: NativeSessionEvent[] = [
    event(1, 'command.submitted', { commandId: 'c1', text: 'Ping' }),
    event(2, 'text.delta', { commandId: 'c1', text: 'Pong' }),
    event(3, 'turn.completed', { commandId: 'c1', status: 'completed' }),
    event(4, 'command.submitted', { commandId: 'c2', text: 'Check tests' }),
    event(5, 'tool.started', {
      commandId: 'c2',
      nativeId: 't1',
      tool: { name: 'Bash', title: 'Checking status', kind: 'command', status: 'in_progress' },
    }),
  ];
  const entries = nativeTimeline(events, { includeThinking: true });
  const rows = nativeTimelineRows(entries);
  const quiet = buildQuietTimelineRows(rows, new Set(), 'running');
  const pills = quiet.filter((item) => item.kind === 'quiet-turn');
  assert.equal(pills.length, 1);
  assert.equal(pills[0]!.streaming, true);
  assert.equal(pills[0]!.label, 'Working · Checking status…');
});
