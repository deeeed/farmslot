import assert from 'node:assert/strict';
import test from 'node:test';

import type { NativeSessionObservableWork } from '@farmslot/protocol';

import { type TurnEnd, turnRollup } from './child-rollup.js';

const unit = (
  state: NativeSessionObservableWork['state'],
  extra: Partial<NativeSessionObservableWork> = {},
): NativeSessionObservableWork => ({
  ...{ id: 'a'.repeat(32), title: 'Unit', state, verifiedPass: false, updatedAt: 1 },
  ...extra,
});
const end = (change: Partial<TurnEnd>) =>
  turnRollup({ outcome: 'idle', reported: false, asked: false, leadDriven: false, ...change });

test('work that goes on is quiet, and everything else the parent must know wakes it', () => {
  const work = unit('running');
  const cases: [Partial<TurnEnd>, string][] = [
    [{ work }, 'quiet'],
    [{ work: unit('queued') }, 'quiet'],
    [{}, 'wake'],
    [{ work, reported: true }, 'reported'],
    [{ work, asked: true }, 'wake'],
    [{ work, leadDriven: true }, 'wake'],
    [{ work, outcome: 'failed' }, 'wake'],
    [{ work, outcome: 'closed' }, 'wake'],
    [{ work: unit('blocked') }, 'wake'],
    [{ work: unit('done') }, 'wake'],
    [{ work: unit('failed') }, 'wake'],
    [{ work: unit('cancelled') }, 'wake'],
  ];
  for (const [change, expected] of cases)
    assert.equal(end(change).parent, expected, JSON.stringify(change));
});

test('an ending and a block are told once, a report counts, and a new one is news', () => {
  const ask = (text: string, question?: string) =>
    unit('blocked', { ask: { text }, ...(question ? { question } : {}) });
  const { told } = end({ work: ask('Which port?'), reported: true });
  assert.equal(end({ work: ask('Which port?'), told }).parent, 'quiet');
  // A question is known by its id: with a reply it is the same, and with the same words it is not.
  const first = end({ work: ask('Which port?', 'q3') }).told;
  assert.equal(end({ work: unit('blocked', { question: 'q3' }), told: first }).parent, 'quiet');
  assert.equal(end({ work: ask('Which port?', 'q9'), told: first }).parent, 'wake');
  assert.equal(end({ work: ask('Which host?'), told }).parent, 'wake');
  assert.equal(end({ work: ask('Which port?'), told, asked: true }).parent, 'wake');
  // Going on in between forgets the block: the same one again is another.
  assert.deepEqual(end({ work: unit('running'), told }).told, []);
  const done = end({ work: unit('done') });
  assert.equal(end({ work: unit('done'), told: done.told }).parent, 'quiet');
  assert.equal(end({ work: unit('done', { id: 'b'.repeat(32) }), told: done.told }).parent, 'wake');
});

test('a unit that ended is told although the next one already runs', () => {
  const ended = { id: 'c'.repeat(32), title: 'Before', state: 'done' as const, updatedAt: 50 };
  const work = unit('running', { ended });
  const { parent, told } = end({ work, told: [] });
  assert.equal(parent, 'wake');
  assert.equal(end({ work, told }).parent, 'quiet');
  // It was told as the current one.
  assert.equal(end({ work, told: [`${ended.id} done`] }).parent, 'quiet');
  // At the first turn followed, only what ended in that turn is news.
  assert.equal(end({ work, startedAt: 60 }).parent, 'quiet');
  assert.equal(end({ work, startedAt: 40 }).parent, 'wake');
  // So is the unit still shown: its lane was heard before this gateway kept what it told.
  assert.equal(end({ work: { ...ended, verifiedPass: false }, startedAt: 60 }).parent, 'quiet');
});

test('a turn after the report of a finished unit is quiet, however it ended up there', () => {
  for (const state of ['done', 'failed', 'cancelled'] as const) {
    const work = unit(state);
    for (const first of [end({ work, reported: true }), end({ work })]) {
      const echo = end({ work, told: first.told });
      assert.equal(echo.parent, 'quiet', state);
      assert.equal(end({ work, told: echo.told }).parent, 'quiet', `${state}, again`);
    }
  }
});
