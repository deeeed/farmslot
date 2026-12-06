import assert from 'node:assert/strict';
import test from 'node:test';

import {
  applyPendingFeatureFlagMutation,
  computeEffectiveFeatureFlags,
  hasLocalFeatureFlagOverrides,
  parseFeatureFlagsStorage,
} from './feature-flags-model';

test('parseFeatureFlagsStorage handles empty, valid, sanitized, and corrupt payloads', () => {
  assert.deepEqual(parseFeatureFlagsStorage(null), { overrides: {}, corrupt: false });
  assert.deepEqual(parseFeatureFlagsStorage('  '), { overrides: {}, corrupt: false });
  assert.deepEqual(
    parseFeatureFlagsStorage(
      JSON.stringify({ copilot: false, drops: true, bogus: true, devices: 'yes' }),
    ),
    { overrides: { copilot: false, drops: true }, corrupt: false },
  );
  assert.deepEqual(parseFeatureFlagsStorage('[1,2]'), { overrides: {}, corrupt: true });
  assert.deepEqual(parseFeatureFlagsStorage('"hello"'), { overrides: {}, corrupt: true });

  const originalWarn = console.warn;
  let warned = false;
  console.warn = () => {
    warned = true;
  };
  try {
    assert.deepEqual(parseFeatureFlagsStorage('{broken'), { overrides: {}, corrupt: true });
    assert.equal(warned, true);
  } finally {
    console.warn = originalWarn;
  }
});

test('applyPendingFeatureFlagMutation replays set and reset cleanly', () => {
  const afterSet = applyPendingFeatureFlagMutation(
    {},
    { kind: 'set', id: 'copilotOverlay', enabled: false },
  );
  assert.deepEqual(afterSet, { copilotOverlay: false });
  assert.equal(hasLocalFeatureFlagOverrides(afterSet), true);

  const afterReset = applyPendingFeatureFlagMutation(afterSet, { kind: 'reset' });
  assert.deepEqual(afterReset, {});
  assert.equal(hasLocalFeatureFlagOverrides(afterReset), false);
});

test('computeEffectiveFeatureFlags enforces local > remote precedence and dependsOn', () => {
  const flags = computeEffectiveFeatureFlags({ copilotOverlay: true }, { copilot: false });
  assert.equal(flags.copilot, false);
  assert.equal(flags.copilotOverlay, false);
  assert.equal(flags.drops, true);
});
