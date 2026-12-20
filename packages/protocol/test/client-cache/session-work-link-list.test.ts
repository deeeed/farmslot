import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  type DropItem,
  resolveSessionWorkLinkDrops,
  type SessionWorkLinkFilter,
  sessionWorkLinkItems,
  sessionWorkLinkList,
} from '../../src/index.js';

const AT = '2026-12-18T00:00:00.000Z';
const drop = (id: string, hour: number, extra: Partial<DropItem> = {}): DropItem => ({
  id,
  kind: 'text',
  text: '',
  label: `Report ${id}`,
  principalId: 'p',
  createdAt: `2026-12-18T${String(hour).padStart(2, '0')}:00:00.000Z`,
  ...extra,
});
const pr = (number: number) => ({
  host: 'github.com',
  repo: 'acme/app',
  number,
  url: `https://github.com/acme/app/pull/${number}`,
  source: 'manual' as const,
  attachedAt: AT,
});
const items = sessionWorkLinkItems({
  prs: [pr(1), pr(2)],
  tickets: [{ tracker: 'jira', key: 'ABC-1', source: 'auto', attachedAt: AT }],
  runIds: ['run-old', 'run-new'],
  // Attached out of order: neither attach order nor its reverse is newest first.
  dropIds: ['d-late', 'live-board', 'd-gone', 'd-early'],
});
const drops = [
  drop('d-early', 1),
  drop('d-late', 9),
  // Linked by slug; created first but revised last, like a live board.
  drop('d-board', 0, { slug: 'live-board', updatedAt: '2026-12-18T12:00:00.000Z' }),
];
const list = (filter?: SessionWorkLinkFilter, query?: string) =>
  sessionWorkLinkList(resolveSessionWorkLinkDrops(items, drops), { drops, filter, query });
const ids = (rows: readonly { id: string }[]) => rows.map((row) => row.id);

test('each kind lists newest first, drops by the revision their age shows', () => {
  assert.deepEqual(ids(list().rows), [
    'live-board',
    // Not in the drop list: stays second, its place in reverse attach order.
    'd-gone',
    'd-late',
    'd-early',
    'github.com/acme/app#2',
    'github.com/acme/app#1',
    'jira:ABC-1',
    'run-new',
    'run-old',
  ]);
  // Before the drop list loads, reverse attach order stands in.
  assert.deepEqual(ids(sessionWorkLinkList(items).rows).slice(0, 4), [
    'd-early',
    'd-gone',
    'live-board',
    'd-late',
  ]);
});

test('chips count the linked kinds and narrow the rows', () => {
  assert.deepEqual(
    list().filters.map(({ label, count }) => `${label} ${count}`),
    ['All 9', 'Drops 4', 'PRs 2', 'Tickets 1', 'Runs 2'],
  );
  assert.deepEqual(ids(list('run').rows), ['run-new', 'run-old']);
  const onlyRuns = items.filter((item) => item.kind === 'run');
  assert.deepEqual(
    sessionWorkLinkList(onlyRuns).filters.map((chip) => chip.value),
    ['all', 'run'],
  );
  // Removing the last link of the chosen kind shows everything again, not an empty list.
  const fallback = sessionWorkLinkList(onlyRuns, { filter: 'drop' });
  assert.equal(fallback.filter, 'all');
  assert.equal(fallback.rows.length, 2);
  assert.deepEqual(sessionWorkLinkList([]).filters, [{ value: 'all', label: 'All', count: 0 }]);
});

test('search matches every word in label, id or badge, and updates the counts', () => {
  assert.deepEqual(ids(list('all', '  REPORT late ').rows), ['d-late']);
  assert.deepEqual(ids(list('all', 'app#2').rows), ['github.com/acme/app#2']);
  assert.deepEqual(ids(list('all', 'text').rows), ['live-board', 'd-late', 'd-early']);
  // A resolved drop is still found by its id, but a short word never matches inside one.
  const uuid = '7c9e6679-7425-40de-944b-e07fc1f90ae7';
  const named = [
    { ...items[0]!, kind: 'drop' as const, id: uuid, label: 'Report 1' },
    { ...items[0]!, kind: 'drop' as const, id: 'daily', label: 'Morning snapshot' },
  ];
  const search = (query: string) => ids(sessionWorkLinkList(named, { query }).rows);
  assert.deepEqual(search('7c9e6679'), [uuid]);
  assert.deepEqual(search('report 7'), []);
  assert.deepEqual(search('daily'), ['daily']);
  const searched = list('drop', 'acme');
  assert.equal(searched.filter, 'drop');
  assert.deepEqual(searched.rows, []);
  assert.deepEqual(
    searched.filters.map(({ label, count }) => `${label} ${count}`),
    ['All 2', 'Drops 0', 'PRs 2', 'Tickets 0', 'Runs 0'],
  );
});
