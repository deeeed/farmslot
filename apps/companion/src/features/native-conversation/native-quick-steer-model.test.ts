import assert from 'node:assert/strict';
import test from 'node:test';

import { resolveQuickAsksForContext } from '@farmslot/protocol';

import {
  buildQuickSteerChips,
  MAX_QUICK_STEER_CHIPS,
  QUICK_STEER_COMPACT_THRESHOLD_PERCENT,
  type QuickSteerInput,
} from './native-quick-steer-model';

const BASE_IDLE: QuickSteerInput = {
  streaming: false,
  hasDraft: false,
  contextFillPercent: null,
  hasActiveRun: false,
  canStop: false,
  voiceActive: false,
  disabled: false,
};

test('buildQuickSteerChips hides bar when disabled, voiceActive, or hasDraft', () => {
  assert.deepEqual(buildQuickSteerChips({ ...BASE_IDLE, disabled: true }), []);
  assert.deepEqual(buildQuickSteerChips({ ...BASE_IDLE, voiceActive: true }), []);
  assert.deepEqual(buildQuickSteerChips({ ...BASE_IDLE, hasDraft: true }), []);
  assert.deepEqual(
    buildQuickSteerChips({
      ...BASE_IDLE,
      streaming: true,
      canStop: true,
      contextFillPercent: 90,
      hasDraft: true,
    }),
    [],
  );
});

test('buildQuickSteerChips returns idle chips without compact below threshold', () => {
  const chips = buildQuickSteerChips({
    ...BASE_IDLE,
    contextFillPercent: QUICK_STEER_COMPACT_THRESHOLD_PERCENT - 1,
  });
  assert.deepEqual(
    chips.map((c) => c.label),
    ['Summarize diff', 'Run checks', 'Next step?'],
  );
  assert.equal(
    chips.every((c) => c.action.kind === 'prefill' && c.action.focus === true),
    true,
  );
  assert.equal(
    chips.some((c) => c.id === 'compact'),
    false,
  );
});

test('buildQuickSteerChips tailors Next step? prompt when hasActiveRun is true', () => {
  const withoutRun = buildQuickSteerChips(BASE_IDLE).find((c) => c.id === 'next-step');
  const withRun = buildQuickSteerChips({ ...BASE_IDLE, hasActiveRun: true }).find(
    (c) => c.id === 'next-step',
  );
  assert.ok(withoutRun && withoutRun.action.kind === 'prefill');
  assert.ok(withRun && withRun.action.kind === 'prefill');
  assert.match(withRun.action.text, /active run/i);
  assert.notEqual(withRun.action.text, withoutRun.action.text);
});

test('buildQuickSteerChips surfaces amber Compact / Handoff at >= 75% fill and caps at 4 chips', () => {
  const idleHigh = buildQuickSteerChips({
    ...BASE_IDLE,
    contextFillPercent: QUICK_STEER_COMPACT_THRESHOLD_PERCENT,
  });
  assert.equal(idleHigh.length, MAX_QUICK_STEER_CHIPS);
  assert.equal(idleHigh[0]?.id, 'compact');
  assert.equal(idleHigh[0]?.label, 'Compact / Handoff');
  assert.equal(idleHigh[0]?.tone, 'warn');
  assert.deepEqual(idleHigh[0]?.action, { kind: 'prefill', text: '/compact ', focus: true });

  const nonFinite = buildQuickSteerChips({
    ...BASE_IDLE,
    contextFillPercent: Number.NaN,
  });
  assert.equal(
    nonFinite.some((c) => c.id === 'compact'),
    false,
  );
});

test('buildQuickSteerChips returns streaming chips with conditional Stop and Compact', () => {
  const streamingNoStop = buildQuickSteerChips({
    ...BASE_IDLE,
    streaming: true,
    canStop: false,
  });
  assert.deepEqual(
    streamingNoStop.map((c) => c.label),
    ['Status?', 'Steer…'],
  );
  assert.deepEqual(streamingNoStop[1]?.action, {
    kind: 'prefill',
    text: 'Quick steer: ',
    focus: true,
  });

  const streamingWithStopAndCompact = buildQuickSteerChips({
    ...BASE_IDLE,
    streaming: true,
    canStop: true,
    contextFillPercent: 84,
  });
  assert.equal(streamingWithStopAndCompact.length, MAX_QUICK_STEER_CHIPS);
  assert.deepEqual(
    streamingWithStopAndCompact.map((c) => ({ id: c.id, label: c.label, tone: c.tone })),
    [
      { id: 'status', label: 'Status?', tone: 'default' },
      { id: 'steer', label: 'Steer…', tone: 'accent' },
      { id: 'compact', label: 'Compact / Handoff', tone: 'warn' },
      { id: 'stop', label: 'Stop', tone: 'warn' },
    ],
  );
  assert.deepEqual(streamingWithStopAndCompact[3]?.action, { kind: 'stop' });
});

test('buildQuickSteerChips renders resolved user Quick Asks alongside Compact / Handoff', () => {
  const sessionAsks = resolveQuickAsksForContext('session');
  const chips = buildQuickSteerChips({
    ...BASE_IDLE,
    contextFillPercent: 82,
    quickAsks: sessionAsks,
  });
  assert.equal(chips[0]?.id, 'compact');
  assert.equal(chips[1]?.id, sessionAsks[0]?.id);
  assert.equal(chips[1]?.quickAsk, true);
  assert.deepEqual(chips[1]?.action, { kind: 'send', text: sessionAsks[0]?.prompt });
  assert.equal(chips.length, sessionAsks.length + 1);
});
