import assert from 'node:assert/strict';
import { test } from 'node:test';

import { resourceQuery } from '../src/client-cache/registry.js';
import {
  type NativeSessionObservableWork,
  normalizeNativeSessionObservableWork,
} from '../src/index.js';
import {
  holdWork,
  pickedWork,
  workHeaderChip,
  workHistoryItems,
  workReadParams,
} from '../src/native-session-models/index.js';
import { Methods } from '../src/rpc/registry.js';

const at = (minute: number) => new Date(Date.UTC(2026, 0, 1, 0, minute)).toISOString();
const unit = (digit: string, extra: Partial<NativeSessionObservableWork> = {}) => ({
  id: digit.repeat(32),
  title: `Unit ${digit}`,
  state: 'done' as const,
  verifiedPass: false,
  updatedAt: Date.parse(at(10)),
  ...extra,
});

test('the full bar stays while a unit is open or ended in the latest turn', () => {
  const later = { state: 'running' as const, turnStartedAt: at(11), lastTurnStartedAt: at(11) };
  for (const state of ['queued', 'running', 'blocked'] as const)
    assert.equal(workHeaderChip(unit('a', { state }), later), undefined, state);
  for (const state of ['done', 'failed', 'cancelled'] as const) {
    const ended = unit('a', { state });
    assert.equal(workHeaderChip(ended, { state: 'idle', lastTurnStartedAt: at(9) }), undefined);
    // The turn that finished it is still writing its answer.
    assert.equal(workHeaderChip(ended, { state: 'running', turnStartedAt: at(9) }), undefined);
    assert.ok(workHeaderChip(ended, later), `${state} during a newer turn`);
    assert.ok(workHeaderChip(ended, { state: 'idle', lastTurnStartedAt: at(11) }), state);
  }
});

test('the chip says how the last unit ended, and how many are done', () => {
  const later = { state: 'idle' as const, lastTurnStartedAt: at(11) };
  const label = (extra: Partial<NativeSessionObservableWork>) =>
    workHeaderChip(unit('a', extra), later)?.label;
  assert.equal(label({}), 'Work · Done');
  assert.equal(label({ unitCount: 1 }), 'Work · Done');
  assert.equal(label({ unitCount: 3 }), 'Work · 3 done');
  assert.equal(label({ state: 'failed', unitCount: 3 }), 'Work · Failed');
  assert.equal(label({ state: 'cancelled', unitCount: 3 }), 'Work · Cancelled');
});

test('a host that cannot say when turns start collapses only while one runs', () => {
  assert.equal(workHeaderChip(unit('a'), { state: 'idle' }), undefined);
  assert.ok(workHeaderChip(unit('a'), { state: 'running' }));
});

test('the switcher lists the current unit first, and nothing for a single one', () => {
  const current = unit('a', { state: 'running', done: 1, total: 2 });
  assert.deepEqual(workHistoryItems(current), []);
  assert.deepEqual(workHistoryItems(current, [current]), []);
  const items = workHistoryItems(current, [unit('c'), unit('b'), current], 'b'.repeat(32));
  assert.deepEqual(
    items.map(({ title, current: isCurrent, selected }) => [title, isCurrent, selected]),
    [
      ['Unit a', true, false],
      ['Unit c', false, false],
      ['Unit b', false, true],
    ],
  );
  assert.deepEqual([items[0]?.stateLabel, items[0]?.counts], ['Running', '1/2']);
});

test('a picked unit is shown from its own read, then the list, else the current one', () => {
  const current = unit('a', { state: 'running' });
  const past = unit('b', { verifiedPass: true, freshness: 'verified' });
  const read = { ...past, freshness: 'stale' as const };
  const answer = { work: { summary: read, steps: [], asks: [] }, history: [current, past] };
  assert.equal(pickedWork(current, undefined, holdWork(answer)), current);
  assert.equal(pickedWork(current, past.id, holdWork(answer)), read);
  const listed = pickedWork(current, past.id, holdWork({ ...answer, work: null }));
  assert.deepEqual(
    [listed.id, listed.verifiedPass, listed.freshness],
    [past.id, false, undefined],
    'the list does not vouch for its proof',
  );
  assert.equal(pickedWork(current, past.id, holdWork({ work: null })), current);
});

test('a read names its unit, and a new count is a new read', () => {
  const session = { id: 's', executionNodeId: 'n', state: 'idle' as const, turnCount: 1 };
  const query = (work: NativeSessionObservableWork, id?: string, at = 1) =>
    resourceQuery(
      Methods.NATIVE_SESSION_WORK_READ,
      workReadParams(session, work, { pick: id ? { id, at } : undefined }),
    ).id;
  assert.notEqual(query(unit('a')), query(unit('a'), 'b'.repeat(32)));
  assert.notEqual(query(unit('a')), query(unit('a', { unitCount: 2 })));
  const past = 'b'.repeat(32);
  assert.equal(query(unit('a'), past), query(unit('a'), past), 'one pick is read once');
  assert.notEqual(query(unit('a'), past), query(unit('a'), past, 2), 'and each pick anew');
  assert.throws(() => query(unit('a'), '../b'), /named by its id/);
});

test('the count of finished units crosses the wire only as a whole number', () => {
  const counted = unit('a', { unitCount: 3 });
  assert.deepEqual(normalizeNativeSessionObservableWork(counted), counted);
  for (const unitCount of [-1, 1.5, '3'])
    assert.equal(normalizeNativeSessionObservableWork({ ...counted, unitCount }), undefined);
});
