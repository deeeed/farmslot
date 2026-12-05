import assert from 'node:assert/strict';
import test from 'node:test';

import {
  clampWipeRatio,
  crossedWipeMidpoint,
  formatWipePercentage,
  resolveAnnotatableSide,
  resolveCompareMode,
  supportsInteractiveImageCompare,
  toggleBlinkSide,
  WIPE_DEFAULT_RATIO,
  wipeRatioFromOffset,
} from './before-after-model';

test('supportsInteractiveImageCompare enables wipe/blink only when both sides are images', () => {
  assert.equal(supportsInteractiveImageCompare('image', 'image'), true);
  assert.equal(supportsInteractiveImageCompare('image', 'video'), false);
  assert.equal(supportsInteractiveImageCompare('video', 'image'), false);
  assert.equal(supportsInteractiveImageCompare('video', 'video'), false);
  assert.equal(supportsInteractiveImageCompare('document', 'image'), false);
});

test('resolveCompareMode falls back to swipe for non-image pairs', () => {
  assert.equal(resolveCompareMode('wipe', true), 'wipe');
  assert.equal(resolveCompareMode('blink', true), 'blink');
  assert.equal(resolveCompareMode('swipe', true), 'swipe');
  assert.equal(resolveCompareMode('wipe', false), 'swipe');
  assert.equal(resolveCompareMode('blink', false), 'swipe');
});

test('clampWipeRatio clamps into [0, 1] and recovers from non-finite values', () => {
  assert.equal(clampWipeRatio(-0.2), 0);
  assert.equal(clampWipeRatio(0), 0);
  assert.equal(clampWipeRatio(0.35), 0.35);
  assert.equal(clampWipeRatio(1), 1);
  assert.equal(clampWipeRatio(1.4), 1);
  assert.equal(clampWipeRatio(Number.NaN), WIPE_DEFAULT_RATIO);
  assert.equal(clampWipeRatio(Number.POSITIVE_INFINITY), WIPE_DEFAULT_RATIO);
});

test('wipeRatioFromOffset computes clamped ratio from pixel offset and viewport width', () => {
  assert.equal(wipeRatioFromOffset(150, 300), 0.5);
  assert.equal(wipeRatioFromOffset(-20, 300), 0);
  assert.equal(wipeRatioFromOffset(450, 300), 1);
  assert.equal(wipeRatioFromOffset(100, 0), WIPE_DEFAULT_RATIO);
  assert.equal(wipeRatioFromOffset(100, -10), WIPE_DEFAULT_RATIO);
  assert.equal(wipeRatioFromOffset(Number.NaN, 300), WIPE_DEFAULT_RATIO);
});

test('crossedWipeMidpoint detects crossing 0.5 in either direction without retriggering on same side', () => {
  assert.equal(crossedWipeMidpoint(0.45, 0.52), true);
  assert.equal(crossedWipeMidpoint(0.55, 0.48), true);
  assert.equal(crossedWipeMidpoint(0.42, 0.5), true);
  assert.equal(crossedWipeMidpoint(0.58, 0.5), true);
  assert.equal(crossedWipeMidpoint(0.5, 0.52), false);
  assert.equal(crossedWipeMidpoint(0.5, 0.48), false);
  assert.equal(crossedWipeMidpoint(0.2, 0.4), false);
  assert.equal(crossedWipeMidpoint(0.6, 0.8), false);
  assert.equal(crossedWipeMidpoint(Number.NaN, 0.6), false);
});

test('toggleBlinkSide flips between before and after', () => {
  assert.equal(toggleBlinkSide('before'), 'after');
  assert.equal(toggleBlinkSide('after'), 'before');
});

test('resolveAnnotatableSide picks dominant side in wipe mode and active side in blink/swipe', () => {
  assert.equal(resolveAnnotatableSide('wipe', 'before', 0.5), 'after');
  assert.equal(resolveAnnotatableSide('wipe', 'before', 0.25), 'after');
  assert.equal(resolveAnnotatableSide('wipe', 'after', 0.72), 'before');
  assert.equal(resolveAnnotatableSide('blink', 'before', 0.2), 'before');
  assert.equal(resolveAnnotatableSide('blink', 'after', 0.8), 'after');
  assert.equal(resolveAnnotatableSide('swipe', 'before', 0.1), 'before');
  assert.equal(resolveAnnotatableSide('swipe', 'after', 0.9), 'after');
});

test('formatWipePercentage formats rounded percentage labels', () => {
  assert.equal(formatWipePercentage(0), '0%');
  assert.equal(formatWipePercentage(0.5), '50%');
  assert.equal(formatWipePercentage(0.736), '74%');
  assert.equal(formatWipePercentage(1.2), '100%');
});
