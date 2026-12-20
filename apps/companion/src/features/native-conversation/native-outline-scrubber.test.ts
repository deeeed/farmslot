import assert from 'node:assert/strict';
import test, { mock } from 'node:test';

import type { NativeSessionEvent } from '@farmslot/protocol';
import {
  type NativeHistoryWindowSummary,
  nativeRailMarks,
  nativeSessionBookmarks,
  NativeSessionOutlineModel,
  nativeTimelineRows,
} from '@farmslot/protocol/client-cache';

import { projectNativeTimeline } from '../../lib/native-streaming-ui';

import {
  bookmarkDetail,
  createLanding,
  eventPosition,
  eventTime,
  matchOffsets,
  neighbourStop,
  previewCardTop,
  type Scrub,
  SCRUB_INSET,
  scrubPreview,
  scrubReleased,
  scrubTo,
  scrubTouch,
  unloadedBands,
} from './native-outline-scrubber';
import { transcriptRowFor } from './use-transcript-jump';

const event = (
  sequence: number,
  body: Partial<NativeSessionEvent> & Pick<NativeSessionEvent, 'type'>,
): NativeSessionEvent => ({
  sessionId: 'session',
  generation: 'generation',
  sequence,
  at: new Date(Date.UTC(2026, 11, 1, 0, 0, sequence)).toISOString(),
  ...body,
});
const entries = projectNativeTimeline([
  event(101, { type: 'command.submitted', commandId: 'a', text: 'Fix the login page' }),
  event(150, { type: 'text.delta', commandId: 'a', text: 'Looking at it.' }),
  event(160, { type: 'turn.completed', commandId: 'a', status: 'completed' }),
  event(300, { type: 'command.submitted', commandId: 'b', text: 'Now the tests' }),
  event(400, { type: 'text.delta', commandId: 'b', text: 'All green.' }),
]);
const bookmarks = nativeSessionBookmarks(entries);
const landing = createLanding(entries);
/** A session scoped to events 101 to 600 of its journal, drawn two events to the pixel. */
const loaded: NativeHistoryWindowSummary = {
  scopeStart: 100,
  earliestLoadedSequence: 101,
  totalEvents: 600,
  windowed: false,
  loadingEarlier: false,
};
const rail = { scopeStart: 100, totalEvents: 600, height: 250 };
const touch = (top: number, window = loaded, previous?: Scrub) =>
  scrubTo({ id: '1', y: SCRUB_INSET + top }, rail, bookmarks, window, previous);

test('the track maps its whole height to the session, and touches past its ends stay in it', () => {
  assert.equal(touch(0).sequence, 101, 'the first event, not the place before it');
  assert.equal(touch(-500).sequence, 101);
  assert.equal(touch(250).sequence, 600);
  assert.equal(touch(9_000).sequence, 600);
  assert.equal(touch(60).sequence, 220);
});

test('a bookmark near the finger wins over the exact event', () => {
  assert.equal(touch(94).sequence, 300);
  assert.equal(touch(100).sequence, 300);
  assert.equal(touch(111).sequence, 322);
});

test('the ends of the track are the ends of the session, whatever bookmark is next to them', () => {
  const near = [
    { sequence: 110, kind: 'prompt', label: 'Early', turn: 110 },
    { sequence: 590, kind: 'prompt', label: 'Late', turn: 590 },
  ] as const;
  const at = (top: number) =>
    scrubTo({ id: '1', y: SCRUB_INSET + top }, rail, near, loaded).sequence;
  assert.deepEqual([at(0), at(1), at(249), at(250)], [101, 110, 590, 600]);
});

test('only the finger that started the scrub counts, wherever the event lists it', () => {
  const held = touch(60);
  const first = { identifier: 1, locationY: 140 };
  const second = { identifier: 2, locationY: 240 };
  assert.equal(scrubTouch(held, [second, first]), first);
  assert.equal(scrubTouch(held, [second]), undefined);
});

test('letting go of a drag jumps; a tap, or a finger that trembled, only previews', () => {
  const tap = touch(60);
  assert.equal(scrubReleased(tap), 'preview');
  assert.equal(scrubReleased(touch(64, loaded, tap)), 'preview');
  const drag = touch(140, loaded, tap);
  assert.equal(scrubReleased(drag), 'jump');
  // Back where it started is still a drag: the reader was choosing.
  assert.equal(scrubReleased(touch(60, loaded, drag)), 'jump');
});

test('the preview shows the entry the jump lands on', () => {
  const rows = nativeTimelineRows(entries);
  for (const sequence of [101, 155, 220, 300, 350, 600]) {
    const { at } = scrubPreview(sequence, loaded, bookmarks, landing);
    assert.equal(at, transcriptRowFor(rows, sequence)?.entry.event.at, `event ${sequence}`);
  }
  assert.deepEqual(scrubPreview(300, loaded, bookmarks, landing), {
    position: 'Event 200 of 500',
    kind: 'Prompt',
    label: 'Now the tests',
    at: '2026-12-01T00:05:00.000Z',
  });
  const answer = scrubPreview(450, loaded, bookmarks, landing);
  assert.deepEqual([answer.kind, answer.label], ['Answer', 'All green.']);
});

test('a landing matches the jump when the keys are out of order', () => {
  const keyed = (keys: number[]) => keys.map((key) => ({ ...entries[0]!, key }));
  for (const keys of [[], [5], [5, 3, 9], [9, 2, 4], [1, 7, 4, 4, 8, 6, 12]]) {
    const mixed = keyed(keys);
    const find = createLanding(mixed);
    const rows = mixed.map((entry) => ({ kind: 'entry' as const, key: entry.key, entry }));
    for (let sequence = 0; sequence <= 13; sequence++)
      assert.equal(
        find(sequence),
        transcriptRowFor(rows, sequence)?.entry,
        `${keys} @ ${sequence}`,
      );
  }
});

test('history that is not loaded says so, and only a gap names the message it falls back to', () => {
  const window: NativeHistoryWindowSummary = {
    ...loaded,
    windowed: true,
    earliestLoadedSequence: 150,
    gap: { after: 160, through: 290 },
  };
  const earlier = scrubPreview(120, window, bookmarks, landing);
  assert.deepEqual([earlier.kind, earlier.at], ['Not loaded yet', undefined]);
  const gap = scrubPreview(200, window, bookmarks, landing);
  assert.deepEqual([gap.kind, gap.at], ['Not loaded', '2026-12-01T00:02:40.000Z']);
  assert.deepEqual(unloadedBands(window, rail), [
    { key: 'earlier', top: 0, height: 25 },
    { key: 'gap', top: 30, height: 65 },
  ]);
  assert.deepEqual(unloadedBands(loaded, rail), []);
  // A bookmark beside the gap does not pull a finger out of it.
  assert.equal(touch(92, window).sequence, 284);
});

test('stepping goes to the mark on either side of a place', () => {
  assert.equal(neighbourStop(bookmarks, 200, 1)?.sequence, 300);
  assert.equal(neighbourStop(bookmarks, 300, -1)?.sequence, 101);
  assert.equal(neighbourStop(bookmarks, 300, 1), undefined);
});

test('the track of a long session has few marks on every tab, and previews a chapter as one', () => {
  const events = 20_000;
  const long = projectNativeTimeline(
    Array.from({ length: events }, (_, index) => {
      const sequence = index + 1;
      if (index % 29)
        return event(sequence, { type: 'text.delta', commandId: `a${index}`, text: 'Working' });
      const asked = index % 290 === 0;
      return event(sequence, {
        type: 'command.submitted',
        commandId: `p${index}`,
        text: asked ? `Change the parser, part ${index}` : `[from: lead] ping ${index}`,
      });
    }),
  );
  const model = new NativeSessionOutlineModel({
    request: () => Promise.reject(new Error('offline')),
    changed: () => undefined,
    whenIdle: () => () => undefined,
  });
  model.select({ sessionId: 'session' });
  model.update(long, false);
  assert.equal(model.bookmarks.length, 690);
  assert.ok(model.curatedBookmarks.length <= 12);
  assert.ok(model.curatedBookmarks.every(({ label }) => label.startsWith('Change the parser')));

  const track = { scopeStart: 0, totalEvents: events, height: 560 };
  const window = { ...loaded, scopeStart: 0, earliestLoadedSequence: 1, totalEvents: events };
  for (const tab of ['bookmarks', 'all', 'words', 'chapters'] as const) {
    const tops = nativeRailMarks(model.railStops(tab, []), track).map(({ top }) => top);
    assert.ok(tops.length >= 8 && tops.length <= 12, `${tab}: ${tops.length} marks`);
    assert.ok(
      tops.every((top, index) => !index || top - tops[index - 1]! >= 20),
      tab,
    );
  }
  const chapter = model.chapters[3]!;
  const stops = model.railStops('chapters', []);
  const y = SCRUB_INSET + (chapter.startSequence / events) * track.height + 4;
  const { sequence } = scrubTo({ id: '1', y }, track, stops, window);
  const preview = scrubPreview(sequence, window, stops, createLanding(long));
  assert.deepEqual([sequence, preview.kind], [chapter.startSequence, 'Chapter']);
  assert.equal(preview.label, chapter.title);
});

test('a row says what it is and when, and tells a message of another agent apart', () => {
  const [asked] = bookmarks;
  assert.match(bookmarkDetail(asked!), /^Prompt · .*\d/);
  assert.equal(bookmarkDetail({ ...asked!, at: '' }), 'Prompt');
  assert.match(bookmarkDetail({ ...asked!, signal: 'routine' }), /^Automated message · /);
});

test('positions count from the start of the session, also before anything happened', () => {
  assert.equal(eventPosition(100, loaded), 'Event 1 of 500');
  assert.equal(eventPosition(9_999, loaded), 'Event 500 of 500');
  assert.equal(eventPosition(0, { scopeStart: 0, totalEvents: 0 }), 'Event 0 of 0');
  assert.equal(eventTime('not a date'), undefined);
  assert.equal(eventTime(undefined), undefined);
  assert.match(eventTime('2026-12-01T12:05:00Z')!, /\d/);
});

test('a word used in every turn draws few marks, and the card stays beside the track', () => {
  const everywhere = Array.from({ length: 500 }, (_, index) => 101 + index);
  const tops = matchOffsets(everywhere, rail);
  assert.ok(tops.length <= 250 / 3 + 1, `${tops.length} marks`);
  assert.equal(previewCardTop(5, 100, 274), 0);
  assert.equal(previewCardTop(137, 100, 274), 87);
  assert.equal(previewCardTop(270, 100, 274), 174);
});

test('navigator text is at least 4.5:1 on the surface behind it', async () => {
  mock.module('react-native', {
    namedExports: { StyleSheet: { create: <T>(styles: T) => styles, hairlineWidth: 0.5 } },
  });
  const { outlineStyles: styles } = await import('./styles/native-outline.styles');
  const luminance = (hex: string) => {
    const [r, g, b] = [1, 3, 5].map((start) => {
      const channel = Number.parseInt(hex.slice(start, start + 2), 16) / 255;
      return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
  };
  const page = styles.page.backgroundColor;
  const card = styles.preview.backgroundColor;
  const pairs: [string, string, string][] = [
    ['title', styles.title.color, page],
    ['selected tab', styles.tabText.color, page],
    ['other tab', styles.tabTextOff.color, page],
    ['row', styles.text.color, page],
    ['row detail', styles.muted.color, page],
    ['identifier', styles.identifier.color, page],
    ['error', styles.error.color, page],
    ['shown kind', styles.chipText.color, styles.chipOn.backgroundColor],
    ['hidden kind', styles.chipTextOff.color, page],
    ['preview', styles.previewText.color, card],
    ['preview detail', styles.muted.color, card],
    ['jump button', styles.primaryText.color, styles.primary.backgroundColor],
    ['scroll pill', styles.pillText.color, styles.pill.backgroundColor],
  ];
  for (const [name, text, surface] of pairs) {
    const [light, dark] = [luminance(text), luminance(surface)].sort((a, b) => b - a);
    const ratio = (light! + 0.05) / (dark! + 0.05);
    assert.ok(ratio >= 4.5, `${name}: ${ratio.toFixed(2)}`);
  }
});
