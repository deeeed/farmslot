import assert from 'node:assert/strict';
import test from 'node:test';

import {
  NATIVE_SESSION_OBSERVABLE_WORK_CAPS as CAPS,
  type NativeSessionObservableWork,
  nativeSessionObservableWorkView,
  normalizeNativeSessionObservableWork,
} from '../src/index.js';

const blocked: NativeSessionObservableWork = {
  id: 'a'.repeat(32),
  title: 'Ship it',
  state: 'blocked',
  done: 3,
  total: 7,
  currentStep: 'Write tests',
  ask: { text: 'Keep the old rows?' },
  verifiedPass: false,
  updatedAt: 1_797_900_000_000,
};
const { done: _done, total: _total, currentStep: _step, ask: _ask, ...bare } = blocked;
const work = blocked;

test('a well-formed summary survives, rebuilt from its known fields only', () => {
  assert.deepEqual(normalizeNativeSessionObservableWork(work), work);
  assert.deepEqual(normalizeNativeSessionObservableWork(bare), bare);
  const noisy = {
    ...work,
    note: 'private',
    proof: { digest: 'x' },
    ask: { ...work.ask, choices: { keep: '/private/path' } },
  };
  assert.deepEqual(normalizeNativeSessionObservableWork(noisy), work);
});

test('an older host omits the field, and any malformed or oversized one reads as absent', () => {
  const malformed: [string, unknown][] = [
    ['absent', undefined],
    ['null', null],
    ['a list', [work]],
    ['an unknown state', { ...work, state: 'verified' }],
    ['a foreign id', { ...work, id: '../../etc' }],
    ['a truthy pass', { ...work, verifiedPass: 'true' }],
    ['no pass', { ...work, verifiedPass: undefined }],
    ['an empty title', { ...work, title: ' ' }],
    ['a two-line title', { ...work, title: 'a\nb' }],
    ['a long title', { ...work, title: 'x'.repeat(CAPS.title + 1) }],
    ['a long step', { ...work, currentStep: 'x'.repeat(CAPS.currentStep + 1) }],
    ['a long ask', { ...work, ask: { text: 'x'.repeat(CAPS.ask + 1) } }],
    ['an ask without text', { ...work, ask: {} }],
    ['an ask outside blocked', { ...work, state: 'running' }],
    ['done without total', { ...work, total: undefined }],
    ['a zero total', { ...work, total: 0 }],
    ['a huge total', { ...work, total: CAPS.steps + 1 }],
    ['a fractional count', { ...work, done: 1.5 }],
    ['a date string', { ...work, updatedAt: '2026-12-22' }],
  ];
  for (const [name, value] of malformed)
    assert.equal(normalizeNativeSessionObservableWork(value), undefined, name);
  // Bounds count characters, not UTF-16 units.
  const title = '😀'.repeat(CAPS.title);
  assert.equal(normalizeNativeSessionObservableWork({ ...work, title })?.title, title);
});

test('named steps survive within their bounds, and one bad step drops the summary', () => {
  const steps = Array.from({ length: 7 }, (_, index) => ({
    id: `s${index}`,
    title: `Step ${index}`,
    status: index < 3 ? 'done' : 'pending',
  }));
  const [first, ...rest] = steps;
  const { currentStep: _none, ...work } = blocked;
  const noisy = { ...work, steps: [{ ...first, note: 'private' }, ...rest] };
  assert.deepEqual(normalizeNativeSessionObservableWork(noisy)?.steps, steps);
  const many = (count: number) => ({
    ...work,
    done: count,
    total: count,
    steps: Array.from({ length: count }, (_, index) => ({ ...first, id: `s${index}` })),
  });
  assert.equal(normalizeNativeSessionObservableWork(many(20))?.steps?.length, CAPS.namedSteps);
  const malformed: [string, unknown][] = [
    ['21 steps', many(21)],
    ['no step', { ...work, steps: [] }],
    ['a duplicate id', { ...work, steps: [first, first, ...rest.slice(1)] }],
    // Seven entries that would pass for six if the repeated one were merged away.
    ['a repeated id', { ...work, done: 2, total: 6, steps: [first, first, ...rest.slice(1)] }],
    ['an unknown status', { ...work, steps: [{ ...first, status: 'running' }, ...rest] }],
    ['a long title', { ...work, steps: [{ ...first, title: 'x'.repeat(121) }, ...rest] }],
    ['a foreign id', { ...work, steps: [{ ...first, id: '../x' }, ...rest] }],
    ['a step that is no object', { ...work, steps: ['first', ...rest] }],
    ['another total', { ...work, total: 8, steps }],
    ['no total', { ...bare, steps }],
    ['another done', { ...work, done: 4, steps }],
    ['a current step none is in', { ...work, currentStep: 'Old', steps }],
    [
      'no current step though one is in progress',
      { ...work, steps: [...steps.slice(0, 6), { ...steps[6], status: 'in_progress' }] },
    ],
  ];
  for (const [name, value] of malformed)
    assert.equal(normalizeNativeSessionObservableWork(value), undefined, name);
});

test('the view words each named step, and has no list for a unit that only counts', () => {
  const steps = (['done', 'skipped', 'failed', 'in_progress', 'pending'] as const).map(
    (status) => ({ id: status, title: status, status }),
  );
  assert.deepEqual(
    nativeSessionObservableWorkView({ ...work, steps }).steps?.map((step) => step.statusLabel),
    ['Done', 'Skipped', 'Failed', 'In progress', 'Pending'],
  );
  assert.equal('steps' in nativeSessionObservableWorkView(work), false);
});

test('the view words progress, decision and proof once for every client', () => {
  assert.deepEqual(nativeSessionObservableWorkView(work), {
    counts: '3/7',
    progress: { completed: 3, total: 7, percent: 43 },
    segments: ['done', 'done', 'done', 'pending', 'pending', 'pending', 'pending'],
    label: 'Write tests',
    stateLabel: 'Blocked',
    needsDecision: true,
    verified: false,
    stale: false,
    accessibleLabel:
      'Ship it · Blocked · 3 of 7 steps done · Write tests · Needs decision: Keep the old rows?',
  });
  const plain = nativeSessionObservableWorkView(bare);
  assert.equal(plain.counts, '');
  assert.equal(plain.progress, undefined);
  assert.equal(plain.needsDecision, false);
  // A finished unit is named by its title, and only a real pass is called verified.
  const finished = { ...work, state: 'done' as const, ask: undefined, done: 9 };
  const view = nativeSessionObservableWorkView(finished);
  assert.equal(view.label, 'Ship it');
  assert.equal(view.progress?.percent, 100);
  assert.equal(view.verified, false);
  assert.equal(nativeSessionObservableWorkView({ ...finished, verifiedPass: true }).verified, true);
});
