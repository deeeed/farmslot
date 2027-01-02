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
  const ask = (text: string) => unit('blocked', { ask: { text } });
  const { told } = end({ work: ask('Which port?'), reported: true });
  assert.equal(end({ work: ask('Which port?'), told }).parent, 'quiet');
  assert.equal(end({ work: ask('Which host?'), told }).parent, 'wake');
  assert.equal(end({ work: ask('Which port?'), told, asked: true }).parent, 'wake');
  // Going on in between forgets the block: the same one again is another.
  assert.equal(end({ work: unit('running'), told }).told, undefined);
  const done = end({ work: unit('done') });
  assert.equal(end({ work: unit('done'), told: done.told }).parent, 'quiet');
  assert.equal(end({ work: unit('done', { id: 'b'.repeat(32) }), told: done.told }).parent, 'wake');
});
