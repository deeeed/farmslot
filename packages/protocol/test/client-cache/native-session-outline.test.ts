import assert from 'node:assert/strict';
import test from 'node:test';

import {
  NATIVE_BOOKMARK_KINDS,
  nativeCuratedBookmarks,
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
  SESSION_OUTLINE_FIELDS,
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

test('bookmarks mark prompts, first links and failures in journal order', () => {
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
    nativeRailMarks(bookmarks, rail).map(({ top, stops }) => [top, stops.length]),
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

/**
 * A long agent session: 20,208 events, with 446 messages of which 22 are the operator's, 66 links,
 * 39 failed tools and 138 turns of many tool calls, all spread over it.
 */
const LONG_EVENTS = 20_208;
const longSession = journal(
  ...Array.from({ length: LONG_EVENTS }, (_, index): Body => {
    const at = (count: number, offset: number) =>
      Math.floor(((index - offset + 1) * count) / LONG_EVENTS) >
        Math.floor(((index - offset) * count) / LONG_EVENTS) && index >= offset;
    if (at(22, 7)) return prompt(`Please rework part ${index} of the navigator`);
    if (at(424, 0))
      return prompt(
        index % 2 ? `[from: lead] status of ${index}?` : `[watch:run] run ${index} reached done`,
      );
    if (at(66, 3)) return answer(`Opened https://github.com/acme/app/pull/${index}`, `a${index}`);
    if (at(39, 11)) return tool(`yarn test ${index}`, 'failed');
    return tool(`cat src/file-${index}.ts`);
  }),
);
const longEntries = nativeTimeline(longSession);

test('a long session opens on about ten landmarks spread over it, the operator first', () => {
  const bookmarks = nativeSessionBookmarks(longEntries);
  assert.ok(bookmarks.length > 500, `${bookmarks.length} bookmarks`);
  assert.deepEqual(
    [...new Set(bookmarks.map(({ kind }) => kind))].sort(),
    ['error', 'link', 'prompt'],
    'runs of tool calls are no bookmarks',
  );
  assert.equal((NATIVE_BOOKMARK_KINDS as readonly string[]).includes('burst'), false);

  const landmarks = nativeCuratedBookmarks(bookmarks);
  assert.ok(landmarks.length >= 8 && landmarks.length <= 12, `${landmarks.length} landmarks`);
  for (const { label, signal } of landmarks) {
    assert.match(label, /^Please rework/);
    assert.equal(signal, 'operator');
  }
  const asked = bookmarks.filter(({ signal }) => signal === 'operator');
  assert.equal(landmarks[0], asked[0]);
  assert.equal(landmarks.at(-1), asked.at(-1));
  const places = landmarks.map(({ sequence }) => sequence);
  assert.deepEqual(
    places,
    places.toSorted((a, b) => a - b),
  );
  const widest = Math.max(...places.slice(1).map((place, index) => place - places[index]!));
  assert.ok(widest < LONG_EVENTS / 5, `${widest} events without a landmark`);

  const rail = { scopeStart: 0, totalEvents: LONG_EVENTS, height: 600 };
  for (const stops of [landmarks, bookmarks]) {
    const tops = nativeRailMarks(stops, rail).map(({ top }) => top);
    assert.ok(tops.length <= 600 / 20 + 1, `${tops.length} marks`);
    assert.ok(tops.every((top, index) => index === 0 || top - tops[index - 1]! >= 20));
  }
});

test('each part of a session shows its best signal, and a ping only where there is nothing else', () => {
  const ping = (index: number) => prompt(`[from: worker] ping ${index}`);
  const link = answer('See https://github.com/acme/app/pull/7', 'link');
  const proposal: Body = { type: 'plan.updated', plan: { kind: 'proposal', text: 'Split it' } };
  const bodies = Array.from({ length: 100 }, (_, index) => ping(index));
  bodies[4] = prompt('Build the importer');
  bodies[22] = tool('yarn build', 'failed');
  bodies[25] = link;
  bodies[33] = tool('yarn lint', 'failed');
  bodies[42] = prompt('go on');
  bodies[45] = proposal;
  bodies[55] = {
    ...proposal,
    commandId: 'second',
    plan: { kind: 'proposal', text: 'Merge it' },
  };
  bodies[57] = answer('See https://github.com/acme/app/pull/8', 'other');
  bodies[95] = prompt('Now release the importer');
  const landmarks = nativeCuratedBookmarks(
    nativeSessionBookmarks(nativeTimeline(journal(...bodies))),
  );
  assert.deepEqual(
    landmarks.map(({ signal }) => signal),
    [
      'operator',
      'routine',
      'link',
      'error',
      'reply',
      'proposal',
      'routine',
      'routine',
      'routine',
      'operator',
    ],
  );
});

test('few bookmarks all show, and work bunched at both ends still fills the landmarks', () => {
  const few = nativeSessionBookmarks(
    nativeTimeline(
      journal(
        ...Array(10)
          .fill(0)
          .map((_, i) => prompt(`[from: a] ${i}`)),
      ),
    ),
  );
  assert.equal(nativeCuratedBookmarks(few).length, 10);
  const bunched = nativeSessionBookmarks(
    nativeTimeline(
      Array.from({ length: 40 }, (_, index) => ({
        ...journal(prompt(index % 4 ? `[watch:pr] PR ${index}` : `Change number ${index}`))[0]!,
        sequence: index < 20 ? index + 1 : 20_000 + index,
      })),
    ),
  );
  const landmarks = nativeCuratedBookmarks(bunched);
  assert.equal(landmarks.length, 10);
  assert.ok(landmarks.every(({ signal }) => signal === 'operator'));
});

test('a message that links many pull requests takes one landmark, in short and long sessions', () => {
  const links = (from: number, count: number, commandId: string) =>
    answer(
      Array.from({ length: count }, (_, i) => `https://github.com/acme/app/pull/${from + i}`).join(
        ' ',
      ),
      commandId,
    );
  const places = (landmarks: ReturnType<typeof nativeCuratedBookmarks>) =>
    landmarks.map(({ sequence }) => sequence);
  const short = nativeSessionBookmarks(
    nativeTimeline(
      journal(prompt('Open the pull requests'), links(1, 8, 'a'), tool('yarn test', 'failed')),
    ),
  );
  assert.equal(short.length, 10);
  assert.deepEqual(places(nativeCuratedBookmarks(short)), [1, 2, 3]);

  // Work bunched at the start leaves empty tenths, and links fill those before errors do.
  const events = journal(
    prompt('Open the pull requests'),
    links(1, 12, 'a'),
    ...Array.from({ length: 9 }, (_, index) => tool(`yarn test ${index}`, 'failed')),
    prompt('Now fix what failed'),
  );
  events.at(-1)!.sequence = 1_000;
  const long = nativeSessionBookmarks(nativeTimeline(events));
  const landmarks = nativeCuratedBookmarks(long);
  assert.equal(landmarks.length, 10);
  assert.equal(new Set(places(landmarks)).size, 10);
  assert.equal(landmarks.filter(({ kind }) => kind === 'link').length, 1);
  assert.equal(landmarks.filter(({ kind }) => kind === 'error').length, 7);
});

test('a short session offers the full list when it has kinds to filter or more to show', () => {
  const offers = (...bodies: Body[]) => {
    const { model } = outlineModel(async () => titles);
    model.select({ sessionId: 'session' });
    model.update(nativeTimeline(journal(...bodies)), false);
    return model.hasAllBookmarksView();
  };
  assert.equal(offers(prompt('Run the tests'), tool('yarn test', 'failed')), true);
  assert.equal(offers(prompt('Run the tests'), prompt('Run them again')), false);
  const links = 'https://github.com/acme/app/pull/1 https://github.com/acme/app/pull/2';
  assert.equal(offers(answer(links)), true, 'one highlight stands for two links');
});

test('the marks of a filtered list are worked out once until the session changes', () => {
  const { model } = outlineModel(async () => titles);
  model.select({ sessionId: 'session' });
  model.update(nativeTimeline(session), false);
  const marks = () => model.railStops('all', ['prompt']);
  const first = marks();
  assert.equal(first.length, 2);
  assert.equal(marks(), first);
  assert.notEqual(model.railStops('all', ['error']), first);
  assert.deepEqual(
    model.railStops('all', ['error']).map(({ kind }) => kind),
    ['prompt', 'link', 'prompt'],
  );

  const before = marks();
  model.update(
    nativeTimeline([
      ...session,
      ...journal(tool('yarn lint', 'failed')).map((event) => ({
        ...event,
        sequence: 99,
      })),
    ]),
    false,
  );
  assert.notEqual(marks(), before);
  assert.equal(marks().length, 3, 'the new failure is marked');
  model.select({ sessionId: 'next' });
  assert.deepEqual(marks(), []);
});

test('a long session reads as about ten chapters of even length, named after the operator', () => {
  const steps = nativeSessionSegments(longEntries);
  assert.ok(steps.length > 400, 'the chapter model still reads every step');
  const chapters = nativeSessionChapters(longEntries, undefined);
  assert.ok(chapters.length >= 8 && chapters.length <= 12, `${chapters.length} chapters`);
  assert.equal(chapters[0]!.startSequence, steps[0]!.startSequence);
  assert.equal(chapters.at(-1)!.endSequence, steps.at(-1)!.endSequence);
  const turnsOf = (list: typeof steps) => list.reduce((total, { turns }) => total + turns, 0);
  assert.equal(turnsOf(chapters), turnsOf(steps));
  for (const [index, { startSequence, endSequence, title }] of chapters.entries()) {
    assert.match(title, /^Please rework/);
    const span = endSequence - startSequence;
    assert.ok(span > LONG_EVENTS / 20 && span < LONG_EVENTS / 5, `${span} events`);
    if (index) assert.ok(startSequence > chapters[index - 1]!.endSequence);
  }

  const written = { startSequence: 1, endSequence: 9_000, title: 'Importer', turns: 200 };
  const mixed = nativeSessionChapters(longEntries, { chapters: [written], coveredThrough: 9_000 });
  assert.deepEqual(mixed[0], { ...written, source: 'model' });
  assert.ok(mixed.length >= 9 && mixed.length <= 13, `${mixed.length} chapters`);
  assert.ok(mixed[1]!.startSequence > 9_000);
});

test('one very long step does not swallow the chapters around it', () => {
  const at = (sequence: number) => ({ ...journal(prompt(`Request ${sequence}`))[0]!, sequence });
  const chapters = nativeSessionChapters(
    nativeTimeline([
      ...Array.from({ length: 8 }, (_, index) => at(index + 1)),
      { ...journal(answer('Working', 'Request 8'))[0]!, sequence: 9_000 },
      ...Array.from({ length: 8 }, (_, index) => at(9_001 + index)),
    ]),
    undefined,
  );
  assert.equal(chapters.length, 10);
});

test('the rail marks chapter starts, or the landmarks of what the list shows', () => {
  const { model } = outlineModel(async () => titles);
  model.select({ sessionId: 'session' });
  model.update(longEntries, false);
  assert.deepEqual(model.railStops('closed', []), model.curatedBookmarks);
  assert.deepEqual(model.railStops('bookmarks', ['prompt']), model.curatedBookmarks);
  assert.deepEqual(
    model.railStops('chapters', []).map(({ sequence }) => sequence),
    model.chapters.map(({ startSequence }) => startSequence),
  );
  const errors = model.railStops('all', ['prompt', 'link']);
  assert.ok(errors.length <= 12 && errors.every(({ kind }) => kind === 'error'));
  // An old link can still hide the kind that is gone.
  const { hiddenKinds } = SESSION_OUTLINE_FIELDS;
  const old = hiddenKinds.read(new URLSearchParams('outlineKinds=burst,error'));
  assert.equal(
    model.visibleBookmarks(old).length,
    model.bookmarks.filter(({ kind }) => kind !== 'error').length,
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
