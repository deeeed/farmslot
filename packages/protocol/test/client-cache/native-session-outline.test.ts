import assert from 'node:assert/strict';
import test from 'node:test';

import {
  nativeEntryTurns,
  type NativeOutlineHost,
  nativeRailMarks,
  nativeRailSequence,
  nativeRailTarget,
  nativeSessionBookmarks,
  nativeSessionChapters,
  NativeSessionOutlineModel,
  nativeSessionSegments,
  NativeTermIndex,
  nativeTermKey,
  nativeTimeline,
  nativeTimelineRows,
} from '../../src/client-cache/index.js';
import { buildNativeDisplayRowsForMode } from '../../src/native-session-models/display-mode.js';
import { resolveNativeJumpTarget } from '../../src/native-session-models/jump-target.js';
import type { NativeSessionEvent } from '../../src/rpc/native-session.js';
import type { NativeSessionOutlineResult } from '../../src/rpc/native-session-outline.js';
import { Methods } from '../../src/rpc/registry.js';

type Body = Partial<NativeSessionEvent> & Pick<NativeSessionEvent, 'type'>;

/** Events of one session, numbered from 1 and a second apart unless `at` says otherwise. */
function journal(...bodies: Body[]): NativeSessionEvent[] {
  return bodies.map((body, index) => ({
    sessionId: 'session',
    generation: 'one',
    sequence: index + 1,
    at: new Date(Date.UTC(2026, 11, 1, 0, 0, index)).toISOString(),
    commandId: 'command',
    ...body,
  }));
}
const prompt = (text: string, rest: Partial<NativeSessionEvent> = {}): Body => ({
  type: 'command.submitted',
  text,
  ...rest,
  commandId: rest.commandId ?? text,
});
const answer = (text: string, commandId = 'command'): Body => ({
  type: 'text.delta',
  text,
  commandId,
});
let tools = 0;
const tool = (command: string, status = 'completed', commandId = 'command'): Body => ({
  type: 'tool.completed',
  nativeId: `tool-${(tools += 1)}`,
  commandId,
  tool: { name: 'shell', kind: 'command', command, output: 'secret output', status },
});
const done: Body = { type: 'turn.completed', status: 'completed' };

const session = journal(
  prompt('Fix the parser\nand its tests'),
  answer(
    'Opened https://github.com/acme/app/pull/12 and again https://github.com/acme/app/pull/12',
  ),
  tool('yarn test', 'failed'),
  done,
  prompt('Now the docs'),
  ...Array.from({ length: 8 }, (_, index) => tool(`cat docs/page-${index}.md`)),
  done,
);

test('bookmarks mark prompts, first links, failures and tool bursts in journal order', () => {
  assert.deepEqual(
    nativeSessionBookmarks(nativeTimeline(session)).map(({ sequence, kind, label, turn }) => [
      sequence,
      kind,
      label,
      turn,
    ]),
    [
      [1, 'prompt', 'Fix the parser and its tests', 1],
      [2, 'link', 'acme/app #12', 1],
      [3, 'error', 'Run yarn test', 1],
      [5, 'prompt', 'Now the docs', 5],
      [6, 'burst', '8 tool calls', 5],
    ],
  );
});

test('the rail merges marks a pointer could not tell apart and names where a drag would go', () => {
  const rail = { scopeStart: 0, totalEvents: 1_000, height: 100 };
  const at = (sequence: number) => ({
    sequence,
    kind: 'prompt' as const,
    label: `p${sequence}`,
    turn: 0,
  });
  const bookmarks = [at(100), at(110), at(500)];
  assert.deepEqual(
    nativeRailMarks(bookmarks, rail).map(({ top, bookmarks: held }) => [top, held.length]),
    [
      [10, 2],
      [50, 1],
    ],
  );
  assert.equal(nativeRailSequence(-5, rail), 0);
  assert.equal(nativeRailSequence(200, rail), 1_000);
  const window = {
    scopeStart: 0,
    totalEvents: 1_000,
    windowed: true,
    earliestLoadedSequence: 200,
    loadingEarlier: false,
    gap: { after: 600, through: 700 },
  };
  assert.deepEqual(nativeRailTarget(52, rail, bookmarks, window), { sequence: 500, label: 'p500' });
  assert.deepEqual(nativeRailTarget(80, rail, bookmarks, window), { sequence: 800 });
  assert.deepEqual(nativeRailTarget(12, rail, bookmarks, window), {
    sequence: 120,
    missing: 'earlier',
  });
  // A jump cannot load a gap, so the rail does not offer it.
  assert.match(nativeRailTarget(65, rail, bookmarks, window).label!, /nearest message/);
});

test('words come from prose, files, symbols and programs, and never from tool output', () => {
  const entries = nativeTimeline(
    journal(
      prompt('Check parseHeader in src/lib/header.ts, the scheduler stalls'),
      answer('The scheduler reads `tokenBuffer`.\n```ts\nconst hiddenWord = parseHeader(x)\n```'),
      tool('cd app && FOO=1 yarn build | tee log'),
      done,
      prompt('Scheduler again'),
    ),
  );
  const index = new NativeTermIndex();
  assert.equal(
    index.sync(entries, 8, () => 0),
    true,
  );
  const terms = new Map(index.top().map((term) => [nativeTermKey(term), term]));
  assert.deepEqual(terms.get('keyword:scheduler')?.matches, [1, 5]);
  assert.equal(terms.get('keyword:scheduler')?.count, 3);
  assert.equal(terms.get('file:header.ts')?.count, 1);
  assert.equal(terms.get('symbol:parseHeader')?.count, 2);
  assert.ok(terms.has('symbol:tokenBuffer'));
  assert.ok(terms.has('command:yarn') && terms.has('command:tee'));
  for (const absent of ['keyword:secret', 'keyword:output', 'keyword:const', 'command:cd'])
    assert.equal(terms.has(absent), false, absent);
});

test('the word index works in slices, re-reads a growing message and drops what left', () => {
  const entries = nativeTimeline(
    journal(prompt('alpha'), prompt('bravo'), prompt('charlie'), prompt('delta')),
  );
  const index = new NativeTermIndex();
  let clock = 0;
  const slices: number[] = [];
  while (!index.sync(entries, 1, () => (clock += 1))) slices.push(index.top().length);
  assert.deepEqual(slices, [1, 2, 3], 'a spent budget stops the pass, after one entry at least');
  assert.equal(index.top().length, 4);

  const grown = nativeTimeline(
    journal(prompt('alpha'), prompt('bravo'), prompt('charlie'), prompt('delta echo echo')),
    entries,
  );
  while (!index.sync(grown));
  assert.deepEqual(
    index
      .top()
      .map(({ text, count }) => `${text}${count}`)
      .sort(),
    ['alpha1', 'bravo1', 'charlie1', 'delta1', 'echo2'],
  );

  // After a jump to the start other entries take the place of as many old ones.
  const moved = nativeTimeline(
    ['foxtrot', 'golf', 'hotel', 'india'].map((text, offset) => ({
      ...journal(prompt(text))[0]!,
      sequence: 100 + offset,
    })),
  );
  while (!index.sync(moved));
  assert.deepEqual(
    index
      .top()
      .map(({ text }) => text)
      .sort(),
    ['foxtrot', 'golf', 'hotel', 'india'],
  );
});

test('chapters start at a message, a proposed plan or a return after ten minutes', () => {
  const entries = nativeTimeline(
    journal(
      prompt('# Fix the parser'),
      answer('Working'),
      { ...answer('Back again', 'later'), at: '2026-12-01T00:20:00.000Z' },
      { ...prompt('Docs'), at: '2026-12-01T00:20:05.000Z' },
    ),
  );
  const segments = nativeSessionSegments(entries);
  assert.deepEqual(
    segments.map(({ startSequence, title, turns }) => [startSequence, title, turns]),
    [
      [1, 'Fix the parser', 1],
      [3, 'Back again', 0],
      [4, 'Docs', 1],
    ],
  );
  const written = { startSequence: 1, endSequence: 3, title: 'Parser repair', turns: 1 };
  assert.deepEqual(
    nativeSessionChapters(entries, { chapters: [written], coveredThrough: 3 }).map(
      ({ title, source }) => [title, source],
    ),
    [
      ['Parser repair', 'model'],
      ['Docs', 'rules'],
    ],
  );
});

test('a jump names the fold, group or quiet turn that hides its row', () => {
  const entries = nativeTimeline(session);
  const rows = nativeTimelineRows(entries);
  for (const mode of ['standard', 'quiet', 'verbose'] as const) {
    const display = buildNativeDisplayRowsForMode(rows, { mode, sessionState: 'idle' });
    const target = resolveNativeJumpTarget(display, 9)!;
    assert.equal(target.entryKey, 9, mode);
    const row = display[target.index]!;
    if (mode === 'quiet') assert.equal(row.kind === 'quiet-turn' && row.turnKey, target.quietTurn);
    else assert.notEqual(target.fold ?? target.activityGroup, undefined, mode);
    assert.equal(resolveNativeJumpTarget(display, 5)?.entryKey, 5, mode);
  }
  assert.equal(resolveNativeJumpTarget([], 5), undefined);
});

function outlineModel(answerWith: () => Promise<NativeSessionOutlineResult>) {
  const calls: Array<[string, unknown]> = [];
  const idle: Array<() => void> = [];
  const host: NativeOutlineHost = {
    request: (method, params) => {
      calls.push([method, params]);
      return answerWith();
    },
    changed: () => undefined,
    whenIdle: (work) => {
      idle.push(work);
      return () => idle.splice(idle.indexOf(work), 1);
    },
  };
  const model = new NativeSessionOutlineModel(host);
  return { model, calls, idle };
}
const titles: NativeSessionOutlineResult = {
  enabled: true,
  model: 'local/small',
  modelSource: 'preference',
  running: false,
};

test('the outline indexes words only when shown and asks for titles once per stretch of work', async () => {
  const entries = nativeTimeline(
    journal(...Array.from({ length: 6 }, (_, index) => prompt(`step ${index} parser`))),
  );
  const { model, calls, idle } = outlineModel(async () => titles);
  model.select({ sessionId: 'session', executionNodeId: 'local' });
  model.update(entries, false);
  assert.equal(idle.length, 0);
  assert.equal(model.bookmarks.length, 6);
  assert.equal(model.visibleBookmarks(['prompt']).length, 0);
  model.update(entries, true);
  idle.shift()!();
  assert.ok(model.selectedTerm('keyword:parser'));

  model.refreshIfDue('idle');
  assert.equal(calls.length, 0, 'nothing is asked before the settings are known');
  await model.readTitles();
  model.refreshIfDue('running');
  assert.equal(calls.length, 1, 'a running turn is not settled');
  model.refreshIfDue('idle');
  model.refreshIfDue('idle');
  assert.deepEqual(calls.at(-1), [
    Methods.NATIVE_SESSION_OUTLINE_UPDATE,
    { sessionId: 'session', executionNodeId: 'local', refresh: true },
  ]);
  assert.equal(calls.length, 2);
  model.receive({ sessionId: 'other', executionNodeId: 'local' });
  assert.equal(calls.length, 2);

  model.select({ sessionId: 'next', executionNodeId: 'local' });
  assert.equal(model.titles, undefined);
  assert.equal(model.bookmarks.length, 0);
});

test('a long streamed session is marked again once the client is idle, not on every delta', () => {
  const long = (count: number) =>
    nativeTimeline(
      journal(...Array.from({ length: count }, (_, index) => prompt(`step ${index}`))),
    );
  const { model, idle } = outlineModel(async () => titles);
  model.select({ sessionId: 'session' });
  model.update(long(1_500), false);
  assert.equal(model.bookmarks.length, 1_500, 'the first marks do not wait');
  model.update(long(1_501), false);
  model.update(long(1_502), false);
  assert.equal(model.bookmarks.length, 1_500);
  assert.equal(idle.length, 1);
  idle.shift()!();
  assert.equal(model.bookmarks.length, 1_502);
});

test('titles stay quiet when off or on a gateway without them, and an old answer is dropped', async () => {
  const off = outlineModel(async () => ({ ...titles, enabled: false }));
  off.model.select({ sessionId: 'session' });
  off.model.update(nativeTimeline(session), false);
  await off.model.readTitles();
  off.model.refreshIfDue('idle');
  assert.equal(off.calls.length, 1);

  const old = outlineModel(async () => {
    throw Object.assign(new Error('Unknown method'), { code: 'METHOD_NOT_FOUND' });
  });
  old.model.select({ sessionId: 'session' });
  await old.model.readTitles();
  assert.equal(old.model.titlesUnsupported, true);
  assert.equal(old.model.titlesError, '');

  let release: (value: NativeSessionOutlineResult) => void = () => undefined;
  const late = outlineModel(() => new Promise((resolve) => (release = resolve)));
  late.model.select({ sessionId: 'first' });
  const reading = late.model.readTitles();
  late.model.select({ sessionId: 'second' });
  release(titles);
  await reading;
  assert.equal(late.model.titles, undefined);
});

test('turns are named by the message that opened them', () => {
  assert.deepEqual(nativeEntryTurns(nativeTimeline(session)).slice(0, 5), [1, 1, 1, 1, 5]);
});
