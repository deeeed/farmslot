import assert from 'node:assert/strict';
import test from 'node:test';

import type { TmuxWorkerRef } from '@farmslot/protocol';

import {
  encodeNativePaneKey,
  encodeNativePaneUrlEntry,
  type NativeSessionPaneRef,
  reconcileNativePanesFromUrl,
  type TerminalPane,
} from '../split-view-model.js';

import {
  chatOnlyReorderable,
  movePaneKey,
  resolveFocusedPane,
  shiftPaneKey,
  sortByKeys,
  stableMountOrder,
} from './pane-order.js';
import {
  paneTintKey,
  runTintKey,
  slotIdleTintKey,
  splitPaneKey,
  tmuxTintKey,
} from './session-identity.js';
import { parseSessionTints, sessionTintStyle, withSessionTint } from './session-tint.js';

const chat = (sessionId: string): NativeSessionPaneRef => ({ sessionId, executionNodeId: 'local' });

test('drag moves a pane into the target position across rows', () => {
  const keys = ['a', 'b', 'c', 'd', 'e', 'f'];
  assert.deepEqual(movePaneKey(keys, 'a', 'e'), ['b', 'c', 'd', 'e', 'a', 'f']);
  assert.deepEqual(movePaneKey(keys, 'f', 'b'), ['a', 'f', 'b', 'c', 'd', 'e']);
  assert.deepEqual(movePaneKey(keys, 'a', 'missing'), keys);
});

test('keyboard shift moves one step and clamps at the ends', () => {
  assert.deepEqual(shiftPaneKey(['a', 'b', 'c'], 'b', -1), ['b', 'a', 'c']);
  assert.deepEqual(shiftPaneKey(['a', 'b', 'c'], 'b', 1), ['a', 'c', 'b']);
  assert.deepEqual(shiftPaneKey(['a', 'b', 'c'], 'c', 1), ['a', 'b', 'c']);
});

test('stored tints drop invalid entries; assignment and reset', () => {
  assert.deepEqual(parseSessionTints('{"x":"blue","y":"neon","":"teal"}'), { x: 'blue' });
  assert.deepEqual(parseSessionTints('["blue"]'), {});
  const tinted = withSessionTint({}, 'native:local:s1', 'rose');
  assert.deepEqual(tinted, { 'native:local:s1': 'rose' });
  assert.deepEqual(withSessionTint(tinted, 'native:local:s1', null), {});
  assert.equal(sessionTintStyle('rose'), '--session-accent:#f43f5e;');
  assert.equal(sessionTintStyle(undefined), '');
});

test('live panes keep their DOM order across any reorder; only new panes are appended', () => {
  const mounted = stableMountOrder([], ['a', 'b', 'c', 'd']);
  assert.deepEqual(stableMountOrder(mounted, ['d', 'c', 'b', 'a']), ['a', 'b', 'c', 'd']);
  assert.deepEqual(stableMountOrder(mounted, ['b', 'e', 'a']), ['a', 'b', 'e']);
  assert.deepEqual(
    sortByKeys(['x', 'b', 'a'], ['a', 'b'], (k) => k),
    ['a', 'b', 'x'],
  );
});

test('only chat-only grids reorder, so the nativePanes URL is the whole layout', () => {
  assert.equal(chatOnlyReorderable(['native', 'native']), true);
  assert.equal(chatOnlyReorderable(['native', 'slot']), false);
  assert.equal(chatOnlyReorderable(['worker', 'run']), false);
  assert.equal(chatOnlyReorderable(['native']), false);
});

test('a chat reorder serializes into the URL in the new order, and Back restores the old one', () => {
  const before = [chat('A'), chat('B'), chat('C')];
  const keys = before.map(encodeNativePaneKey);
  const after = sortByKeys(before, movePaneKey(keys, keys[2], keys[0]), encodeNativePaneKey);
  assert.deepEqual(after.map(encodeNativePaneUrlEntry), ['local:C', 'local:A', 'local:B']);
  const back = reconcileNativePanesFromUrl(before.map(encodeNativePaneUrlEntry), after);
  assert.deepEqual(
    back.map((ref) => ref.sessionId),
    ['A', 'B', 'C'],
  );
});

test('tints key by the exact tmux session and run, never by the pane container', () => {
  const pane = { nodeId: 'mac', target: '%4' };
  const first: TmuxWorkerRef = { ...pane, session: 'farm-1' };
  const linked: TmuxWorkerRef = { ...pane, session: 'farm-1-view' };
  assert.equal(
    splitPaneKey({ type: 'worker', ref: first }),
    splitPaneKey({ type: 'worker', ref: linked }),
  );
  assert.notEqual(tmuxTintKey(first), tmuxTintKey(linked));
  const sibling = { ...first, target: '%5' };
  assert.equal(tmuxTintKey(first), tmuxTintKey(sibling));
  assert.equal(parseSessionTints('{"tmux:mac:farm-1:%4":"blue"}')[tmuxTintKey(sibling)], 'blue');
  assert.notEqual(
    paneTintKey({ type: 'worker', ref: first }),
    paneTintKey({ type: 'worker', ref: linked }),
  );
  assert.equal(paneTintKey({ type: 'run', runId: 'run-2' }), runTintKey('run-2'));
});

test('an idle slot shell keeps its own tint, which never carries into the next run', () => {
  const pane: TerminalPane = { type: 'slot', slotId: 'mac-1', index: 0 };
  const idle = { slot: 'mac-1', machine: 'mac', session: 'farm-mac-1', currentRunId: undefined };
  const idleKey = paneTintKey(pane, idle);
  assert.equal(idleKey, slotIdleTintKey(idle));
  // Stable across reloads: the same slot shell resolves to the same key.
  assert.equal(paneTintKey(pane, { ...idle }), idleKey);
  const firstRun = paneTintKey(pane, { ...idle, currentRunId: 'run-1' });
  const nextRun = paneTintKey(pane, { ...idle, currentRunId: 'run-2' });
  assert.equal(firstRun, runTintKey('run-1'));
  assert.notEqual(firstRun, nextRun);
  for (const runKey of [firstRun, nextRun]) assert.notEqual(runKey, idleKey);
  assert.notEqual(idleKey, encodeNativePaneKey(chat('mac-1')));
  assert.equal(paneTintKey(pane), null);
});

test('resolveFocusedPane: expanded wins, then a still-shown focus, else the first tile', () => {
  assert.equal(resolveFocusedPane(['a', 'b'], null, null), 'a');
  assert.equal(resolveFocusedPane(['a', 'b'], 'b', null), 'b');
  assert.equal(resolveFocusedPane(['a', 'b'], 'gone', null), 'a');
  assert.equal(resolveFocusedPane(['a', 'b'], 'a', 'b'), 'b');
  assert.equal(resolveFocusedPane([], null, null), undefined);
});
