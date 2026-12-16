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
  movePaneKey,
  orderPaneItems,
  parsePaneOrder,
  shiftPaneKey,
  sortByKeys,
  stableMountOrder,
} from './pane-order.js';
import { paneTintKey, runTintKey, splitPaneKey, tmuxTintKey } from './session-identity.js';
import { parseSessionTints, sessionTintStyle, withSessionTint } from './session-tint.js';

const id = (k: string) => k;

test('saved pane order applies, unknown panes stay first in natural order', () => {
  assert.deepEqual(orderPaneItems(['a', 'b', 'c', 'd'], ['c', 'a', 'b'], id), ['d', 'c', 'a', 'b']);
  assert.deepEqual(orderPaneItems(['a', 'b'], [], id), ['a', 'b']);
});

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

test('stored pane order and tints drop invalid entries', () => {
  assert.deepEqual(parsePaneOrder('["a","a",1,"",null,"b"]'), ['a', 'b']);
  assert.deepEqual(parsePaneOrder('{"a":1}'), []);
  assert.deepEqual(parseSessionTints('{"x":"blue","y":"neon","":"teal"}'), { x: 'blue' });
  assert.deepEqual(parseSessionTints('["blue"]'), {});
});

test('tint assignment and reset', () => {
  const tinted = withSessionTint({}, 'native:local:s1', 'rose');
  assert.deepEqual(tinted, { 'native:local:s1': 'rose' });
  assert.deepEqual(withSessionTint(tinted, 'native:local:s1', null), {});
  assert.equal(sessionTintStyle('rose'), '--session-accent:#f43f5e;');
  assert.equal(sessionTintStyle(undefined), '');
});

const chat = (sessionId: string): NativeSessionPaneRef => ({ sessionId, executionNodeId: 'local' });
const chatPane = (sessionId: string): TerminalPane => ({ type: 'native', ref: chat(sessionId) });
const isChat = (pane: TerminalPane) => pane.type === 'native';

test('live panes keep their DOM order across any reorder; only new panes are appended', () => {
  const mounted = stableMountOrder([], ['a', 'b', 'c', 'd']);
  assert.deepEqual(stableMountOrder(mounted, ['d', 'c', 'b', 'a']), ['a', 'b', 'c', 'd']);
  assert.deepEqual(stableMountOrder(mounted, ['b', 'e', 'a']), ['a', 'b', 'e']);
  assert.deepEqual(
    sortByKeys(['x', 'b', 'a'], ['a', 'b'], (k) => k),
    ['a', 'b', 'x'],
  );
});

test('chat pane order is the URL order; a stale saved order only places chats among other panes', () => {
  // Saved locally: A before B. The incoming URL says B before A.
  const fromUrl = reconcileNativePanesFromUrl(
    [encodeNativePaneUrlEntry(chat('B')), encodeNativePaneUrlEntry(chat('A'))],
    [chat('A'), chat('B')],
  );
  const natural: TerminalPane[] = [
    ...fromUrl.map((ref) => ({ type: 'native' as const, ref })),
    {
      type: 'run',
      runId: 'r1',
    },
  ];
  const staleSaved = [encodeNativePaneKey(chat('A')), 'run:r1', encodeNativePaneKey(chat('B'))];
  assert.deepEqual(orderPaneItems(natural, staleSaved, splitPaneKey, isChat).map(splitPaneKey), [
    encodeNativePaneKey(chat('B')),
    'run:r1',
    encodeNativePaneKey(chat('A')),
  ]);
});

test('a reorder serializes chat panes into the URL in the new order, and Back restores the old one', () => {
  const before = [chat('A'), chat('B'), chat('C')];
  const beforeUrl = before.map(encodeNativePaneUrlEntry);
  const keys = before.map(encodeNativePaneKey);
  const moved = movePaneKey(keys, keys[2], keys[0]);
  const after = sortByKeys(before, moved, encodeNativePaneKey);
  assert.deepEqual(
    after.map((ref) => ref.sessionId),
    ['C', 'A', 'B'],
  );
  const afterUrl = after.map(encodeNativePaneUrlEntry);
  assert.deepEqual(afterUrl, ['local:C', 'local:A', 'local:B']);
  // Back: the previous history entry's nativePanes is restored as the selection order.
  const back = reconcileNativePanesFromUrl(beforeUrl, after);
  assert.deepEqual(
    orderPaneItems(
      back.map((ref) => ({ type: 'native' as const, ref })),
      moved,
      splitPaneKey,
      isChat,
    ).map((pane) => (pane.type === 'native' ? pane.ref.sessionId : '')),
    ['A', 'B', 'C'],
  );
  assert.deepEqual(chatPane('A'), { type: 'native', ref: chat('A') });
});

test('tints key by the exact tmux session and run, never by the pane or slot container', () => {
  const pane = { nodeId: 'mac', target: '%4' };
  const first: TmuxWorkerRef = { ...pane, session: 'farm-1' };
  const linked: TmuxWorkerRef = { ...pane, session: 'farm-1-view' };
  assert.equal(
    splitPaneKey({ type: 'worker', ref: first }),
    splitPaneKey({ type: 'worker', ref: linked }),
  );
  assert.notEqual(tmuxTintKey(first), tmuxTintKey(linked));
  assert.notEqual(
    paneTintKey({ type: 'worker', ref: first }, ''),
    paneTintKey({ type: 'worker', ref: linked }, ''),
  );

  const slot: TerminalPane = { type: 'slot', slotId: 'mac-1', index: 0 };
  assert.equal(paneTintKey(slot, 'run-1'), runTintKey('run-1'));
  assert.notEqual(paneTintKey(slot, 'run-1'), paneTintKey(slot, 'run-2'));
  assert.equal(paneTintKey(slot, ''), null);
  assert.equal(paneTintKey({ type: 'run', runId: 'run-2' }, ''), runTintKey('run-2'));
});
