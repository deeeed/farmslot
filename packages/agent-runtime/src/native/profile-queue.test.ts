import assert from 'node:assert/strict';
import test from 'node:test';

import { exclusiveProfileOperation, sharedProfileOperation } from './profile-queue.js';

/** An operation the test finishes by hand, recording when it started. */
function held(started: string[], name: string) {
  let finish!: () => void;
  const finished = new Promise<void>((resolve) => {
    finish = resolve;
  });
  return {
    finish,
    operation: async () => {
      started.push(name);
      await finished;
      return name;
    },
  };
}
const settle = () => new Promise((resolve) => setImmediate(resolve));

test('inspections of one home run together', async () => {
  const started: string[] = [];
  const probes = ['a', 'b', 'c'].map((name) => held(started, name));
  const results = probes.map((probe) => sharedProfileOperation('/home-shared', probe.operation));
  await settle();

  assert.deepEqual(started, ['a', 'b', 'c']);
  for (const probe of probes) probe.finish();
  assert.deepEqual(await Promise.all(results), ['a', 'b', 'c']);
});

test('at most four inspections run at once, and each that finishes lets the next start', async () => {
  const started: string[] = [];
  const probes = ['a', 'b', 'c', 'd', 'e', 'f'].map((name) => held(started, name));
  const results = probes.map((probe) => sharedProfileOperation('/home-bounded', probe.operation));
  await settle();
  assert.deepEqual(started, ['a', 'b', 'c', 'd']);

  probes[1]!.finish();
  await settle();
  assert.deepEqual(started, ['a', 'b', 'c', 'd', 'e']);
  for (const probe of probes) probe.finish();
  assert.deepEqual(await Promise.all(results), ['a', 'b', 'c', 'd', 'e', 'f']);
});

test('a mutation waits for inspections in flight, and a later inspection waits for it', async () => {
  const started: string[] = [];
  const first = held(started, 'inspect-1');
  const retire = held(started, 'retire');
  const second = held(started, 'inspect-2');
  const running = [
    sharedProfileOperation('/home-mixed', first.operation),
    exclusiveProfileOperation('/home-mixed', retire.operation),
    sharedProfileOperation('/home-mixed', second.operation),
  ];
  await settle();
  assert.deepEqual(started, ['inspect-1']);

  first.finish();
  await settle();
  assert.deepEqual(started, ['inspect-1', 'retire']);

  retire.finish();
  await settle();
  assert.deepEqual(started, ['inspect-1', 'retire', 'inspect-2']);
  second.finish();
  await Promise.all(running);
});

test('mutations of one home run one at a time, and other homes do not wait', async () => {
  const started: string[] = [];
  const add = held(started, 'add');
  const remove = held(started, 'remove');
  const elsewhere = held(started, 'elsewhere');
  const running = [
    exclusiveProfileOperation('/home-a', add.operation),
    exclusiveProfileOperation('/home-a', remove.operation),
    exclusiveProfileOperation('/home-b', elsewhere.operation),
  ];
  await settle();
  assert.deepEqual(started, ['add', 'elsewhere']);

  add.finish();
  await settle();
  assert.deepEqual(started, ['add', 'elsewhere', 'remove']);
  remove.finish();
  elsewhere.finish();
  await Promise.all(running);
});

test('a failed operation releases the queue', async () => {
  await assert.rejects(
    exclusiveProfileOperation('/home-fail', () => Promise.reject(new Error('boom'))),
    /boom/,
  );
  await assert.rejects(
    sharedProfileOperation('/home-fail', () => Promise.reject(new Error('probe'))),
    /probe/,
  );
  assert.equal(await exclusiveProfileOperation('/home-fail', () => 'after'), 'after');
});
