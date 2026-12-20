import assert from 'node:assert/strict';
import test from 'node:test';

import {
  MAX_PREPENDED_EVENTS,
  type NativeConversationState,
  nativeTimeline,
} from '../../src/client-cache/index.js';

import {
  loadedSequences,
  makeEvent,
  openJournal,
  range,
} from './native-conversation-journal.fixtures.js';

/** Every journal event is either loaded or inside the one gap the reader is told about. */
function assertNoSilentHole(state: NativeConversationState, total: number) {
  const { historyGap: gap } = state;
  const missing = gap ? range(gap.after + 1, gap.through) : [];
  assert.deepEqual(
    [...loadedSequences(state), ...missing].sort((a, b) => a - b),
    range(1, total),
  );
}

/** 400 live events, 600 loaded by scrolling up, and more in front than the view keeps. */
async function openPastTheCap(read?: Parameters<typeof openJournal>[2]) {
  const total = MAX_PREPENDED_EVENTS + 600;
  const journal = openJournal(total, total - 400, read);
  await journal.ready();
  for (let page = 0; page < 3; page += 1) await journal.api.loadEarlier!(journal.target);
  return { journal, total };
}

test('a full load past the cap never clears its gap over events it dropped', async () => {
  const { journal, total } = await openPastTheCap();
  await journal.api.loadFromStart!(journal.target);
  assertNoSilentHole(journal.state(), total);
  assert.ok(journal.state().historyGap);
  assert.ok(journal.state().prependedEvents!.length <= MAX_PREPENDED_EVENTS);
  await journal.close();
});

test('a load cancelled past the cap keeps every page it read', async () => {
  let cancelAt = Infinity;
  const { journal, total } = await openPastTheCap({
    read: (page) => {
      if (page.cursor >= cancelAt) journal.api.cancelEarlierLoad!(journal.target);
      return page;
    },
  });
  cancelAt = 20_000;
  await journal.api.loadFromStart!(journal.target);
  assertNoSilentHole(journal.state(), total);
  assert.deepEqual(journal.state().historyGap, { after: 19_500, through: total - 400 });
  await journal.close();
});

test('events missed while away widen the gap behind a loaded start', async () => {
  const journal = openJournal(7_248, 7_048);
  await journal.ready();
  await journal.api.loadStartWindow!(journal.target);
  await journal.reopen({ total: 8_248, before: 7_848 });
  assertNoSilentHole(journal.state(), 8_248);
  assert.deepEqual(journal.state().historyGap, { after: 200, through: 7_848 });
  await journal.api.loadFromStart!(journal.target);
  assert.deepEqual(loadedSequences(journal.state()), range(1, 8_248));
  await journal.close();
});

test('events missed while away leave a gap in a session that was all here', async () => {
  const journal = openJournal(600, 400);
  await journal.ready();
  await journal.api.loadFromStart!(journal.target);
  await journal.reopen({ total: 1_600, before: 1_200 });
  assert.deepEqual(journal.state().historyGap, { after: 600, through: 1_200 });
  assertNoSilentHole(journal.state(), 1_600);
  await journal.close();
});

test('older pages without the start do not stay behind a hole nothing names', async () => {
  const journal = openJournal(2_000, 1_900);
  await journal.ready();
  await journal.api.loadEarlier!(journal.target);
  await journal.reopen({ total: 3_000, before: 2_900 });
  assert.deepEqual(loadedSequences(journal.state()), range(2_901, 3_000));
  await journal.api.loadEarlier!(journal.target);
  assert.deepEqual(loadedSequences(journal.state()), range(2_701, 3_000));
  await journal.close();
});

test('a return without missed events keeps what was loaded', async () => {
  const journal = openJournal(2_000, 1_900);
  await journal.ready();
  await journal.api.loadStartWindow!(journal.target);
  await journal.reopen({ total: 2_050, before: 1_950 });
  assert.deepEqual(journal.state().historyGap, { after: 200, through: 1_900 });
  assertNoSilentHole(journal.state(), 2_050);
  await journal.close();
});

test('one answer on both sides of a gap is not shown as running text', () => {
  const events = [1, 2, 900, 901].map((sequence) => makeEvent(sequence, { commandId: 'long' }));
  const texts = (gapAfter?: number) =>
    nativeTimeline(events, { gapAfter }).map(({ key, text }) => ({ key, text }));
  assert.deepEqual(texts(2), [
    { key: 1, text: 'event-1event-2' },
    { key: 900, text: 'event-900event-901' },
  ]);
  assert.equal(texts().length, 1);
});
