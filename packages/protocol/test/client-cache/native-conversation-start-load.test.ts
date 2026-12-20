import assert from 'node:assert/strict';
import test from 'node:test';

import {
  buildNativeHistoryWindowSummary,
  inlineConversationEvents,
  MAX_PREPENDED_EVENTS,
  type NativeConversationState,
  nativeHistoryJumpLoad,
  nativeHistoryMissing,
  nativeHistoryProgressText,
} from '../../src/client-cache/index.js';

import {
  loadedSequences,
  makeEvent,
  openJournal,
  range,
} from './native-conversation-journal.fixtures.js';

const TOTAL = 7_248;
const TAIL = 7_048;
const summaryOf = (state: NativeConversationState) => buildNativeHistoryWindowSummary(state)!;

test('loadStartWindow reads one page and names the middle it left out', async () => {
  const journal = openJournal(TOTAL, TAIL);
  await journal.ready();
  await journal.api.loadStartWindow!(journal.target);
  assert.deepEqual(journal.reads, [{ ...journal.target, after: 0, limit: 200 }]);
  assert.deepEqual(loadedSequences(journal.state()), [...range(1, 200), ...range(7_049, TOTAL)]);
  const window = summaryOf(journal.state());
  assert.deepEqual(window.gap, { after: 200, through: TAIL });
  assert.equal(window.windowed, false);
  assert.equal(window.loadingEarlier, false);
  assert.equal(window.canLoadAll, true);
  assert.equal(nativeHistoryMissing(window, 3_000), 'earlier', 'a jump into the middle loads it');

  // The start is here, so a second request reads nothing.
  await journal.api.loadStartWindow!(journal.target);
  assert.equal(journal.reads.length, 1);
  await journal.grow(TOTAL + 1, TOTAL + 5);
  assert.deepEqual(journal.state().historyGap, { after: 200, through: TAIL });
  await journal.close();
});

test('loadStartWindow leaves no gap when one page reaches the loaded history', async () => {
  for (const before of [150, 330]) {
    const journal = openJournal(before + 100, before);
    await journal.ready();
    await journal.api.loadStartWindow!(journal.target);
    assert.equal(journal.reads.length, 1);
    assert.deepEqual(loadedSequences(journal.state()), range(1, before + 100));
    assert.equal(journal.state().historyGap, undefined);
    assert.equal(summaryOf(journal.state()).canLoadAll, undefined);
    await journal.close();
  }
});

test('loadStartWindow is one read even when the host cuts the page short', async () => {
  const journal = openJournal(1_000, 900, {
    read: (page) => ({ ...page, events: page.events.slice(0, 7), cursor: 7, hasMore: true }),
  });
  await journal.ready();
  await journal.api.loadStartWindow!(journal.target);
  assert.equal(journal.reads.length, 1);
  assert.deepEqual(journal.state().historyGap, { after: 7, through: 900 });
  await journal.close();
});

test('loadStartWindow starts at the scope of a worker view', async () => {
  const journal = openJournal(5_000, 4_900, { live: { scope: { startAfter: 1_000 } } });
  await journal.ready();
  await journal.api.loadStartWindow!(journal.target, 50);
  assert.deepEqual(journal.state().historyGap, { after: 1_050, through: 4_900 });
  assert.equal(summaryOf(journal.state()).earliestLoadedSequence, 1_001);
  await journal.close();
});

test('loadFromStart shows every page and counts up to the whole session', async () => {
  const states: NativeConversationState[] = [];
  const journal = openJournal(TOTAL, TAIL, { onState: (state) => states.push(state) });
  await journal.ready();
  states.length = 0;
  await journal.api.loadFromStart!(journal.target);
  const pages = Math.ceil(TAIL / 500);
  assert.equal(journal.reads.length, pages);
  assert.equal(states.length, pages + 1, 'one notice as it starts and one for each page');
  assert.deepEqual(
    states.map((state) => state.loadingEarlierProgress?.loadedEvents),
    [...range(0, pages - 1).map((page) => 200 + page * 500), undefined],
  );
  assert.deepEqual(
    states.slice(0, -1).map((state) => state.loadingEarlierProgress?.totalEvents),
    Array.from({ length: pages }, () => TOTAL),
  );
  const third = summaryOf(states[3]!);
  assert.equal(third.earliestLoadedSequence, 1);
  assert.deepEqual(third.gap, { after: 1_500, through: TAIL });
  assert.equal(nativeHistoryProgressText(third), 'Loading 1,700 / 7,248…');
  assert.equal(inlineConversationEvents(states[3], states[3]!.data!.events).length, 1_700);
  assert.deepEqual(loadedSequences(journal.state()), range(1, TOTAL));
  assert.equal(journal.state().historyGap, undefined);
  assert.equal(journal.state().loadingEarlier, false);
  await journal.close();
});

test('loadFromStart after loadStartWindow reads only the gap', async () => {
  const journal = openJournal(2_000, 1_900);
  await journal.ready();
  await journal.api.loadStartWindow!(journal.target);
  await journal.api.loadFromStart!(journal.target);
  assert.deepEqual(
    journal.reads.map(({ after }) => after),
    [0, 200, 700, 1_200, 1_700],
  );
  assert.deepEqual(loadedSequences(journal.state()), range(1, 2_000));
  assert.equal(journal.state().historyGap, undefined);
  await journal.close();
});

test('a cancelled load keeps its pages, drops the late one, and the next load goes on', async () => {
  const held: (() => void)[] = [];
  const journal = openJournal(3_000, 2_900, {
    read: (page) =>
      journal.reads.length === 3 ? new Promise((resolve) => held.push(() => resolve(page))) : page,
  });
  await journal.ready();
  const loading = journal.api.loadFromStart!(journal.target);
  await journal.ready();
  assert.equal(journal.state().loadingEarlier, true);
  journal.api.cancelEarlierLoad!(journal.target);
  const cancelled = journal.state();
  assert.equal(cancelled.loadingEarlier, false);
  assert.equal(cancelled.loadingEarlierProgress, undefined);
  assert.equal(cancelled.earlierError, undefined);
  assert.deepEqual(cancelled.historyGap, { after: 1_000, through: 2_900 });

  // The next load runs while the cancelled one still waits for its page.
  await journal.api.loadFromStart!(journal.target);
  const complete = journal.state();
  held[0]!();
  await loading;
  assert.equal(journal.state(), complete, 'the cancelled load changes nothing any more');
  assert.deepEqual(loadedSequences(complete), range(1, 3_000));
  assert.deepEqual(
    journal.reads.map(({ after }) => after),
    [0, 500, 1_000, 1_000, 1_500, 2_000, 2_500],
  );
  await journal.close();
});

test('a page that fails midway names the failed load and keeps the pages before it', async () => {
  let fail = true;
  const journal = openJournal(2_000, 1_900, {
    read: (page) => {
      if (fail && journal.reads.length === 2) throw new Error('node offline');
      return page;
    },
  });
  await journal.ready();
  await journal.api.loadFromStart!(journal.target);
  const failed = summaryOf(journal.state());
  assert.equal(failed.earlierError, 'node offline');
  assert.equal(failed.failedEarlierLoad, 'start');
  assert.equal(failed.loadingEarlier, false);
  assert.deepEqual(failed.gap, { after: 500, through: 1_900 });
  fail = false;
  await journal.api.loadFromStart!(journal.target);
  assert.equal(journal.state().earlierError, undefined);
  assert.equal(journal.state().failedEarlierLoad, undefined);
  assert.deepEqual(loadedSequences(journal.state()), range(1, 2_000));
  await journal.close();
});

test('a start window that fails, or reads nothing, says so', async () => {
  for (const read of [
    () => Promise.reject(new Error('node offline')),
    (page: { cursor: number }) => ({ ...page, events: [], cursor: 0, hasMore: true }),
  ]) {
    const journal = openJournal(1_000, 900, { read: read as never });
    await journal.ready();
    await journal.api.loadStartWindow!(journal.target);
    const failed = summaryOf(journal.state());
    assert.match(failed.earlierError ?? '', /node offline|stopped short/);
    assert.equal(failed.failedEarlierLoad, 'window');
    assert.equal(failed.earliestLoadedSequence, 901);
    await journal.close();
  }
});

test('events that leave the live tail during a full load stay in sight', async () => {
  let grown = false;
  const journal = openJournal(2_000, 1_600, {
    read: async (page) => {
      if (!grown) {
        grown = true;
        await journal.grow(2_001, 2_050);
      }
      return page;
    },
  });
  await journal.ready();
  await journal.api.loadFromStart!(journal.target);
  assert.deepEqual(journal.state().historyGap, undefined);
  const sequences = loadedSequences(journal.state());
  assert.equal(sequences[0], 1);
  assert.equal(new Set(sequences).size, sequences.length);
  assert.deepEqual(
    sequences.filter((sequence) => sequence <= 1_600),
    range(1, 1_600),
  );
  await journal.close();
});

test('a full view offers no load that its cap would drop', async () => {
  const total = MAX_PREPENDED_EVENTS + 2_000;
  const journal = openJournal(total, total - 100);
  await journal.ready();
  await journal.api.loadStartWindow!(journal.target);
  await journal.api.loadFromStart!(journal.target);
  const window = summaryOf(journal.state());
  assert.deepEqual(window.gap, { after: MAX_PREPENDED_EVENTS, through: total - 100 });
  assert.equal(window.canLoadAll, undefined);
  assert.equal(nativeHistoryJumpLoad(window, MAX_PREPENDED_EVENTS + 5), undefined);
  const reads = journal.reads.length;
  await journal.api.loadFromStart!(journal.target);
  assert.equal(journal.reads.length, reads);
  await journal.close();
});

test('a jump loads one page for the start and everything for a place further in', () => {
  const window = {
    scopeStart: 0,
    earliestLoadedSequence: 7_049,
    totalEvents: TOTAL,
    windowed: true,
    loadingEarlier: false,
    canLoadAll: true,
  };
  assert.equal(nativeHistoryJumpLoad(window, 0, 2), 'window');
  assert.equal(nativeHistoryJumpLoad(window, 1), 'window');
  assert.equal(nativeHistoryJumpLoad(window, 2, 2), 'window');
  assert.equal(nativeHistoryJumpLoad(window, 3, 2), 'start');
  assert.equal(nativeHistoryJumpLoad(window, 7_100, 2), undefined);
  assert.equal(nativeHistoryJumpLoad(undefined, 0), undefined);
  const gapped = {
    ...window,
    earliestLoadedSequence: 1,
    windowed: false,
    gap: { after: 200, through: TAIL },
  };
  assert.equal(nativeHistoryJumpLoad(gapped, 0, 2), undefined);
  assert.equal(nativeHistoryJumpLoad(gapped, 300, 2), 'start');
});

test('a load the reader asks for takes over from the page that scrolling started', async () => {
  const held: (() => void)[] = [];
  const journal = openJournal(2_000, 1_900, {
    read: (page) =>
      journal.reads.length === 1 ? new Promise((resolve) => held.push(() => resolve(page))) : page,
  });
  await journal.ready();
  const scrolling = journal.api.loadEarlier!(journal.target);
  await journal.api.loadStartWindow!(journal.target);
  assert.deepEqual(journal.state().historyGap, { after: 200, through: 1_900 });
  const started = journal.state();
  held[0]!();
  await scrolling;
  assert.equal(journal.state(), started);
  await journal.close();
});

test('an opening-prompt read that leaving cut off runs again on return, and then only once', async () => {
  const held: (() => void)[] = [];
  const journal = openJournal(1_000, 900, {
    event: (sequence) =>
      makeEvent(sequence, sequence === 2 ? { type: 'command.submitted', text: 'Begin' } : {}),
    read: (page) =>
      journal.reads.length === 1 ? new Promise((resolve) => held.push(() => resolve(page))) : page,
  });
  await journal.ready();
  const cut = journal.api.resolveOpeningPrompt!(journal.target);
  await journal.reopen();
  assert.equal((await journal.api.resolveOpeningPrompt!(journal.target))?.text, 'Begin');
  held[0]!();
  assert.equal(await cut, undefined);
  assert.equal(journal.state().data?.openingPrompt?.text, 'Begin');
  assert.equal(journal.reads.length, 2);
  await journal.close();
});
