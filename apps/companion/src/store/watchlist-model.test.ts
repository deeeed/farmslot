import assert from 'node:assert/strict';
import test from 'node:test';

import type { NativeSessionInfo, RunListRow, SlotStatus } from '@farmslot/protocol';

import { DECISION_EVIDENCE_RECIPE_RUN_PARAM } from '../lib/artifact-url';

import {
  isNativeInWatchlist,
  isRunInWatchlist,
  nativeWatchlistId,
  redactWatchedRun,
  removeWatchlistItem,
  resolveWatchlistItems,
  runWatchlistId,
  toggleNativeWatchItem,
  toggleRunWatchItem,
} from './watchlist-model';
import { parseWatchlistStorage } from './watchlist-pins';

function makeRunRow(overrides: Partial<RunListRow> = {}): RunListRow {
  return {
    id: 'run-1',
    familyId: 'fam-1',
    project: 'companion-demo',
    flowType: 'feature',
    ticketOrPr: 'PR #128',
    status: 'monitoring',
    slotId: 'macwork-ff-1',
    branch: 'feat/orchestrator',
    transport: 'native',
    createdAt: '2026-12-03T08:00:00.000Z',
    updatedAt: '2026-12-03T08:15:00.000Z',
    steps: [{ name: 'monitor', status: 'running' }],
    decisions: [],
    metrics: { nudgeCount: 0, model: 'gpt-5.2-codex', runner: 'codex' },
    ...overrides,
  } as RunListRow;
}

function makeNativeSession(overrides: Partial<NativeSessionInfo> = {}): NativeSessionInfo {
  return {
    id: 'sess-7',
    executionNodeId: 'macwork',
    runner: 'claude',
    model: 'sonnet',
    cwd: '/Users/dev/farmslot',
    state: 'running',
    ...overrides,
  } as NativeSessionInfo;
}

test('toggleRunWatchItem, toggleNativeWatchItem, and parseWatchlistStorage persist and dedupe cleanly', () => {
  let items = toggleRunWatchItem(
    [],
    { runId: 'run-1', slotId: 'macwork-ff-1', title: 'PR #128', project: 'companion-demo' },
    '2026-12-05T10:00:00.000Z',
  );
  assert.equal(items.length, 1);
  assert.equal(items[0]?.id, runWatchlistId('run-1'));
  assert.equal(isRunInWatchlist(items, 'run-1'), true);

  items = toggleNativeWatchItem(
    items,
    { sessionId: 'sess-7', executionNodeId: 'macwork', title: 'claude · sonnet' },
    '2026-12-05T10:01:00.000Z',
  );
  assert.equal(items.length, 2);
  assert.equal(items[0]?.id, nativeWatchlistId('macwork', 'sess-7'));
  assert.equal(isNativeInWatchlist(items, 'macwork', 'sess-7'), true);

  // Round-trip through JSON storage parser
  const parsed = parseWatchlistStorage(JSON.stringify([...items, items[0], { bad: true }]));
  assert.equal(parsed.corrupt, false);
  assert.equal(parsed.items.length, 2);

  // Corrupt JSON flags corrupt: true without throwing
  const corrupt = parseWatchlistStorage('{not valid json');
  assert.equal(corrupt.corrupt, true);
  assert.deepEqual(corrupt.items, []);

  // Toggling again removes the item
  items = toggleRunWatchItem(items, { runId: 'run-1', title: 'PR #128' });
  assert.equal(isRunInWatchlist(items, 'run-1'), false);
  items = removeWatchlistItem(items, nativeWatchlistId('macwork', 'sess-7'));
  assert.equal(items.length, 0);
});

test('resolveWatchlistItems routes active slot-bound runs to chat or terminal, completed/detached runs to timeline, and native sessions to /native', () => {
  let items = toggleRunWatchItem([], {
    runId: 'run-native',
    slotId: 'slot-1',
    title: 'Native Run',
  });
  items = toggleRunWatchItem(items, {
    runId: 'run-tmux',
    slotId: 'slot-2',
    title: 'Tmux Run',
  });
  items = toggleRunWatchItem(items, {
    runId: 'run-done',
    slotId: 'slot-3',
    title: 'Done Run',
  });
  items = toggleNativeWatchItem(items, {
    sessionId: 'sess-7',
    executionNodeId: 'macwork',
    title: 'Saved Title',
  });
  items = toggleNativeWatchItem(items, {
    sessionId: 'sess-closed',
    executionNodeId: 'mini',
    title: 'Closed Session',
  });

  const resolved = resolveWatchlistItems(items, {
    runs: [
      makeRunRow({ id: 'run-native', slotId: 'slot-1', status: 'monitoring', transport: 'native' }),
      makeRunRow({ id: 'run-tmux', slotId: 'slot-2', status: 'monitoring', transport: 'tmux' }),
      makeRunRow({ id: 'run-done', slotId: 'slot-3', status: 'done', transport: 'native' }),
    ],
    slots: [
      { slot: 'slot-1', machine: 'macwork' } as SlotStatus,
      { slot: 'slot-2', machine: 'macwork' } as SlotStatus,
    ],
    nativeSessions: [
      makeNativeSession({
        id: 'sess-7',
        executionNodeId: 'macwork',
        state: 'running',
        name: 'Lead Chat',
      }),
      makeNativeSession({ id: 'sess-closed', executionNodeId: 'mini', state: 'closed' }),
    ],
  });

  const byId = new Map(resolved.map((entry) => [entry.item.id, entry] as const));

  const nativeRun = byId.get('run:run-native');
  assert.ok(nativeRun);
  assert.equal(nativeRun.live, true);
  assert.equal(nativeRun.pulsing, true);
  assert.deepEqual(nativeRun.talkHref, {
    pathname: '/workspace/slot/[slotId]/slot',
    params: {
      slotId: 'slot-1',
      runId: 'run-native',
      recipeRun: DECISION_EVIDENCE_RECIPE_RUN_PARAM,
      mode: 'chat',
    },
  });
  assert.deepEqual(nativeRun.timelineHref, {
    pathname: '/workspace/slot/[slotId]/slot',
    params: {
      slotId: 'slot-1',
      runId: 'run-native',
      recipeRun: DECISION_EVIDENCE_RECIPE_RUN_PARAM,
      mode: 'timeline',
    },
  });

  const tmuxRun = byId.get('run:run-tmux');
  assert.ok(tmuxRun);
  assert.equal(tmuxRun.live, true);
  assert.deepEqual(tmuxRun.talkHref, {
    pathname: '/workspace/slot/[slotId]/slot',
    params: {
      slotId: 'slot-2',
      runId: 'run-tmux',
      recipeRun: DECISION_EVIDENCE_RECIPE_RUN_PARAM,
      mode: 'terminal',
    },
  });

  const doneRun = byId.get('run:run-done');
  assert.ok(doneRun);
  assert.equal(doneRun.live, false);
  assert.equal(doneRun.pulsing, false);
  assert.deepEqual(doneRun.talkHref, {
    pathname: '/workspace/run/[runId]/timeline',
    params: {
      runId: 'run-done',
      recipeRun: DECISION_EVIDENCE_RECIPE_RUN_PARAM,
    },
  });

  const liveNative = byId.get('native:macwork:sess-7');
  assert.ok(liveNative);
  assert.equal(liveNative.title, 'Lead Chat');
  assert.equal(liveNative.live, true);
  assert.equal(liveNative.pulsing, true);
  assert.deepEqual(liveNative.talkHref, {
    pathname: '/native',
    params: { sessionId: 'sess-7', executionNodeId: 'macwork' },
  });

  const closedNative = byId.get('native:mini:sess-closed');
  assert.ok(closedNative);
  assert.equal(closedNative.live, false);
  assert.equal(closedNative.pulsing, false);
  assert.equal(closedNative.statusLabel, 'closed');
});

test('a watched run Sessions may not describe never shows what the pin saved', () => {
  const [entry] = resolveWatchlistItems(
    toggleRunWatchItem([], {
      runId: '8a5091a6-38a0',
      slotId: 'slot-9',
      title: 'SECRET-TICKET',
      project: 'secret-project',
    }),
    {},
  );
  assert.ok(entry);
  for (const owner of ['foreign', 'unknown'] as const) {
    const { item, ...shown } = redactWatchedRun(entry, owner);
    assert.equal(item, entry.item);
    const { title, subtitle, statusLabel } = shown;
    assert.doesNotMatch([title, subtitle, statusLabel].join(' '), /secret|slot-9/i, owner);
    assert.equal(Boolean(shown.private), owner === 'foreign');
    assert.equal(shown.redacted, owner);
  }
});

test('resolveWatchlistItems treats queued or submitting native chats as running/queued, only real pendingRequestSince as waiting', () => {
  let items = toggleNativeWatchItem([], {
    sessionId: 'sess-submitting',
    executionNodeId: 'macwork',
    title: 'Submitting',
  });
  items = toggleNativeWatchItem(items, {
    sessionId: 'sess-queued',
    executionNodeId: 'macwork',
    title: 'Queued',
  });
  items = toggleNativeWatchItem(items, {
    sessionId: 'sess-approval',
    executionNodeId: 'macwork',
    title: 'Approval',
  });
  const resolved = resolveWatchlistItems(items, {
    nativeSessions: [
      makeNativeSession({
        id: 'sess-submitting',
        executionNodeId: 'macwork',
        state: 'waiting',
        queuedCount: 1,
      }),
      makeNativeSession({
        id: 'sess-queued',
        executionNodeId: 'macwork',
        state: 'idle',
        queuedCount: 2,
      }),
      makeNativeSession({
        id: 'sess-approval',
        executionNodeId: 'macwork',
        state: 'waiting',
        pendingRequestSince: '2026-12-18T10:00:00.000Z',
      }),
    ],
  });
  const byId = new Map(resolved.map((entry) => [entry.item.id, entry] as const));
  assert.equal(byId.get('native:macwork:sess-submitting')?.statusLabel, 'running');
  assert.equal(byId.get('native:macwork:sess-submitting')?.statusTone, 'running');
  assert.equal(byId.get('native:macwork:sess-submitting')?.pulsing, true);

  assert.equal(byId.get('native:macwork:sess-queued')?.statusLabel, 'queued');
  assert.equal(byId.get('native:macwork:sess-queued')?.statusTone, 'running');
  assert.equal(byId.get('native:macwork:sess-queued')?.pulsing, true);

  assert.equal(byId.get('native:macwork:sess-approval')?.statusLabel, 'waiting');
  assert.equal(byId.get('native:macwork:sess-approval')?.statusTone, 'warn');
  assert.equal(byId.get('native:macwork:sess-approval')?.pulsing, false);
});
