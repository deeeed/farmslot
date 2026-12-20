import assert from 'node:assert/strict';
import test from 'node:test';

import React, { act } from 'react';
import { createRoot } from 'react-dom/client';

import type { NativeSessionEvent } from '@farmslot/protocol';
import { type NativeConversationState, nativeTimelineRows } from '@farmslot/protocol/client-cache';

import { installMinimalDom } from '../../components/minimal-dom.fixtures';
import { nativeTranscriptListForMode } from '../../lib/native-conversation';
import { projectNativeTimeline } from '../../lib/native-streaming-ui';

import { transcriptCellFor, transcriptRowFor, useTranscriptJump } from './use-transcript-jump';

const event = (
  sequence: number,
  body: Partial<NativeSessionEvent> & Pick<NativeSessionEvent, 'type'>,
): NativeSessionEvent => ({
  sessionId: 'session',
  generation: 'generation',
  sequence,
  at: `2026-12-01T00:00:${String(sequence).padStart(2, '0')}Z`,
  commandId: sequence < 7 ? 'first' : 'second',
  ...body,
});
const tool = (sequence: number) =>
  event(sequence, {
    type: 'tool.completed',
    nativeId: `tool-${sequence}`,
    tool: { name: 'read', command: 'cat a.ts', output: 'ok', status: 'completed' },
  });
const events = [
  event(1, { type: 'command.submitted', text: 'First' }),
  tool(2),
  tool(3),
  event(5, { type: 'text.delta', text: 'Done' }),
  event(6, { type: 'turn.completed', status: 'completed' }),
  event(7, { type: 'command.submitted', text: 'Second' }),
];
const rows = nativeTimelineRows(projectNativeTimeline(events));
const list = (mode: 'standard' | 'quiet', open: boolean) =>
  nativeTranscriptListForMode(rows, {
    mode,
    foldIsOpen: () => open,
    expandedQuietTurns: new Set(),
    sessionState: 'idle',
    pendingCommandId: undefined,
    requests: [],
  }).items;

test('a jump finds the row of a sequence, or the one before an event without a row', () => {
  assert.equal(transcriptRowFor(rows, 2)?.key, 2);
  assert.equal(transcriptRowFor(rows, 4)?.key, 3);
  assert.equal(transcriptRowFor(rows, 0)?.key, 1, 'the start shows the first row');
  assert.equal(transcriptRowFor([], 4), undefined);
});

test('a folded step has no cell until its fold opens', () => {
  const step = transcriptRowFor(rows, 3)!;
  assert.notEqual(step.fold, undefined);
  assert.equal(transcriptCellFor(list('standard', false), 3), undefined);
  const items = list('standard', true);
  const cell = transcriptCellFor(items, 3);
  const item = items[cell!.index]!;
  assert.equal(item.kind === 'entry' && item.key, 3);
});

test('a step hidden by quiet mode names the turn to expand', () => {
  const items = list('quiet', false);
  const cell = transcriptCellFor(items, 3)!;
  const item = items[cell.index]!;
  assert.equal(item.kind, 'quiet-turn');
  assert.equal(cell.quietTurn, item.kind === 'quiet-turn' && item.turnKey);
});

type JumpParams = Parameters<typeof useTranscriptJump>[0];

/** Mounts the hook in real React; `update` renders it again with changed input. */
async function mountJump(initial: Partial<NativeConversationState>) {
  const dom = installMinimalDom();
  const frames: FrameRequestCallback[] = [];
  const previousFrame = globalThis.requestAnimationFrame;
  globalThis.requestAnimationFrame = (callback) => frames.push(callback);
  const root = createRoot(dom.container);
  const scrolled: number[] = [];
  const calls: string[] = [];
  let loadable = { rows, items: list('standard', false) };
  let state = {
    status: 'ready',
    data: { events, cursor: 7 },
    ...initial,
  } as NativeConversationState;
  let hook: ReturnType<typeof useTranscriptJump> | undefined;
  const list_ = {
    scrollToIndex: async ({ index }: { index: number }) => void scrolled.push(index),
  } as NonNullable<JumpParams['listRef']['current']>;
  const listRef = { current: list_ };
  const load = (name: string) => {
    calls.push(name);
    state = { ...state, loadingEarlier: true, earlierError: undefined };
  };
  const actions = {
    leaveEnd: () => void calls.push('leaveEnd'),
    openFold: (fold: number) => {
      calls.push(`fold ${fold}`);
      loadable = { ...loadable, items: list('standard', true) };
    },
    openQuietTurn: (turn: string) => void calls.push(`turn ${turn}`),
    loadStartWindow: () => load('loadStartWindow'),
    loadFromStart: () => load('loadFromStart'),
    cancelEarlierLoad: () => void calls.push('cancelEarlierLoad'),
  };
  const Host = () => {
    hook = useTranscriptJump({ listRef, scope: 'one', history: state, ...loadable, ...actions });
    return null;
  };
  const render = () => act(async () => root.render(React.createElement(Host)));
  await render();
  return {
    scrolled,
    calls,
    jump: async (sequence: number) => {
      await act(async () => hook!.jumpTo(sequence));
      await render();
    },
    cancel: () => act(async () => hook!.cancelLoad()),
    update: async (next: Partial<NativeConversationState>) => {
      state = { ...state, ...next };
      await render();
    },
    frame: async () => {
      for (const callback of frames.splice(0)) callback(0);
    },
    close: async () => {
      await act(async () => root.unmount());
      globalThis.requestAnimationFrame = previousFrame;
      dom.restore();
    },
  };
}

test('a jump opens the fold that hides its row, then scrolls to it on the next frame', async (t) => {
  const view = await mountJump({ earliestLoadedSequence: 1 });
  t.after(view.close);
  await view.jump(3);
  await view.frame();
  assert.deepEqual(view.calls, ['leaveEnd', 'fold 6', 'leaveEnd']);
  assert.deepEqual(view.scrolled, [transcriptCellFor(list('standard', true), 3)!.index]);
});

test('a jump waits for a page already loading, then loads the start before it scrolls', async (t) => {
  const view = await mountJump({ earliestLoadedSequence: 6, loadingEarlier: true });
  t.after(view.close);
  await view.jump(1);
  assert.deepEqual(view.calls, ['leaveEnd', 'loadStartWindow']);
  await view.update({ earliestLoadedSequence: 5, loadingEarlier: false });
  assert.deepEqual(view.calls, ['leaveEnd', 'loadStartWindow', 'loadStartWindow']);
  await view.frame();
  assert.deepEqual(view.scrolled, []);
  await view.update({ loadingEarlier: true });
  await view.update({ earliestLoadedSequence: 1, loadingEarlier: false });
  await view.frame();
  assert.deepEqual(view.scrolled, [0]);
});

test('a failed load drops its jump, and an older failure does not hold up a loaded one', async (t) => {
  const view = await mountJump({ earliestLoadedSequence: 5 });
  t.after(view.close);
  await view.jump(1);
  await view.update({ earlierError: 'offline', loadingEarlier: false });
  await view.update({ earlierError: undefined, earliestLoadedSequence: 1 });
  await view.frame();
  assert.deepEqual(view.scrolled, []);
  await view.update({ earliestLoadedSequence: 5, earlierError: 'offline' });
  await view.jump(7);
  await view.frame();
  assert.equal(view.scrolled.length, 1);
});

test('a jump leaves the end again after its page came in, before it scrolls', async (t) => {
  const view = await mountJump({ earliestLoadedSequence: 5 });
  t.after(view.close);
  await view.jump(0);
  await view.update({ ...STARTED });
  assert.deepEqual(view.calls.splice(0), ['leaveEnd', 'loadStartWindow']);
  await view.frame();
  assert.deepEqual(view.calls, ['leaveEnd']);
  assert.deepEqual(view.scrolled, [0]);
});

/** The state after one page of a 7,248-event session, of which the last 200 were here. */
const STARTED: Partial<NativeConversationState> = {
  earliestLoadedSequence: 1,
  historyGap: { after: 200, through: 7_048 },
  loadingEarlier: false,
};

test('a jump up to the opening prompt loads one page, and one further in loads everything', async (t) => {
  const openingPrompt = { commandId: 'first', sequence: 2, text: 'First' };
  const view = await mountJump({
    earliestLoadedSequence: 5,
    data: { events, cursor: 7, openingPrompt } as NativeConversationState['data'],
  });
  t.after(view.close);
  await view.jump(2);
  assert.deepEqual(view.calls.splice(0), ['leaveEnd', 'loadStartWindow']);
  await view.update(STARTED);
  assert.deepEqual(view.calls.splice(0), ['fold 6'], 'the gap behind the start holds nothing up');
  await view.update({});
  await view.frame();
  assert.equal(view.scrolled.length, 1);
  view.calls.length = 0;
  await view.jump(0);
  await view.frame();
  assert.deepEqual(view.calls.splice(0), ['leaveEnd', 'leaveEnd'], 'the start is loaded by now');
  await view.jump(3_000);
  assert.deepEqual(view.calls, ['leaveEnd', 'loadFromStart']);
});

test('a jump to the start does not wait for the rest of a full load', async (t) => {
  const view = await mountJump({ earliestLoadedSequence: 6, loadingEarlier: true });
  t.after(view.close);
  await view.jump(0);
  await view.update({ ...STARTED, loadingEarlier: true });
  await view.frame();
  assert.deepEqual(view.scrolled, [0]);
});

test('cancelling a load drops the jump that waits for it', async (t) => {
  const view = await mountJump({ ...STARTED });
  t.after(view.close);
  await view.jump(3_000);
  await view.update({ loadingEarlier: true });
  await view.cancel();
  await view.update({ historyGap: { after: 700, through: 7_048 }, loadingEarlier: false });
  await view.frame();
  assert.deepEqual(view.calls, ['leaveEnd', 'loadFromStart', 'cancelEarlierLoad']);
  assert.deepEqual(view.scrolled, []);
});
