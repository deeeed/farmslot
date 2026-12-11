import assert from 'node:assert/strict';
import test from 'node:test';

import {
  formatLiveActivityElapsed,
  resolveLiveActivityPillModel,
} from './native-live-activity-model';

test('formatLiveActivityElapsed formats seconds, zero-padded minutes, and hours', () => {
  assert.equal(formatLiveActivityElapsed(-500), '0s');
  assert.equal(formatLiveActivityElapsed(0), '0s');
  assert.equal(formatLiveActivityElapsed(Number.NaN), '0s');
  assert.equal(formatLiveActivityElapsed(14_400), '14s');
  assert.equal(formatLiveActivityElapsed(68_000), '1m 08s');
  assert.equal(formatLiveActivityElapsed(600_000), '10m 00s');
  assert.equal(formatLiveActivityElapsed(3_780_000), '1h 03m');
});

test('resolveLiveActivityPillModel hides when idle', () => {
  assert.equal(
    resolveLiveActivityPillModel({
      streaming: false,
      connected: true,
      nowMs: 10_000,
    }).visible,
    false,
  );
});

test('resolveLiveActivityPillModel keeps its line through a dropped connection', () => {
  const model = resolveLiveActivityPillModel({
    streaming: true,
    connected: false,
    work: { since: 5_000, tool: 'Run tests' },
    nowMs: 10_000,
  });
  assert.equal(model.visible, true);
  assert.equal(model.statusLabel, 'Offline');
  // A turn can end while offline: the pill never claims the agent is still active.
  assert.doesNotMatch(model.accessibilityLabel, /Agent active/);
  assert.match(model.accessibilityLabel, /last known elapsed 5s/);
  assert.equal(model.detailLabel, null);
  assert.equal(model.elapsedLabel, '5s');
});

test('resolveLiveActivityPillModel prefers active tool label and computes elapsed from work.since', () => {
  const model = resolveLiveActivityPillModel({
    streaming: true,
    connected: true,
    work: { since: 1_000, tool: 'Run yarn test' },
    activeStepLabel: 'Step 4/6: verify',
    nowMs: 69_200,
  });

  assert.equal(model.visible, true);
  assert.equal(model.statusLabel, 'Run yarn test');
  assert.equal(model.detailLabel, 'Step 4/6: verify');
  assert.equal(model.elapsedLabel, '1m 08s');
  assert.match(model.accessibilityLabel, /Run yarn test/);
  assert.match(model.accessibilityLabel, /1m 08s/);
});

test('resolveLiveActivityPillModel falls back to Working and fallbackStartedAtMs when work is absent', () => {
  const model = resolveLiveActivityPillModel({
    streaming: true,
    connected: true,
    nowMs: 24_500,
    fallbackStartedAtMs: 10_000,
  });

  assert.equal(model.visible, true);
  assert.equal(model.statusLabel, 'Working');
  assert.equal(model.detailLabel, null);
  assert.equal(model.elapsedLabel, '14s');
});

test('resolveLiveActivityPillModel truncates long tool labels and preserves full text in detailLabel', () => {
  const longTool = 'Run yarn workspace @farmslot/mobile test:lib --reporter=spec';
  const model = resolveLiveActivityPillModel({
    streaming: true,
    connected: true,
    work: { since: 10_000, tool: longTool },
    nowMs: 15_000,
  });

  assert.equal(model.visible, true);
  assert.ok(model.statusLabel.endsWith('…'));
  assert.ok(model.statusLabel.length <= 44);
  assert.equal(model.detailLabel, longTool);
});
