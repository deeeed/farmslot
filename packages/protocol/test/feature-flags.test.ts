import assert from 'node:assert/strict';
import test from 'node:test';

import {
  defaultFeatureFlags,
  FEATURE_FLAG_DEFINITIONS,
  FEATURE_FLAG_IDS,
  getFeatureFlagDefinition,
  isFeatureFlagBlockedByDependency,
  isFeatureFlagId,
  listFeatureFlagsForSurface,
  resolveFeatureFlags,
  sanitizeFeatureFlagOverrides,
} from '../src/feature-flags.js';

test('defaultFeatureFlags resolves canonical defaults across all declared flags', () => {
  assert.deepEqual(defaultFeatureFlags(), {
    copilot: true,
    copilotOverlay: true,
    devices: true,
    drops: true,
    alphaFeatures: false,
  });
  assert.deepEqual(FEATURE_FLAG_IDS, [
    'copilot',
    'copilotOverlay',
    'devices',
    'drops',
    'alphaFeatures',
  ]);
});

test('resolveFeatureFlags applies local > remote > default precedence', () => {
  const remoteOnly = resolveFeatureFlags({
    remoteOverrides: {
      devices: false,
      alphaFeatures: true,
    },
  });
  assert.equal(remoteOnly.devices, false);
  assert.equal(remoteOnly.alphaFeatures, true);
  assert.equal(remoteOnly.drops, true);

  const localWins = resolveFeatureFlags({
    defaultOverrides: {
      devices: false,
      alphaFeatures: true,
    },
    remoteOverrides: {
      devices: false,
      drops: false,
      alphaFeatures: true,
    },
    localOverrides: {
      devices: true,
      alphaFeatures: false,
    },
  });
  assert.equal(localWins.devices, true);
  assert.equal(localWins.drops, false);
  assert.equal(localWins.alphaFeatures, false);

  const defaultOverrideAppliesBelowRemote = resolveFeatureFlags({
    defaultOverrides: { alphaFeatures: true, devices: false },
    remoteOverrides: { devices: true },
  });
  assert.equal(defaultOverrideAppliesBelowRemote.alphaFeatures, true);
  assert.equal(defaultOverrideAppliesBelowRemote.devices, true);
});

test('resolveFeatureFlags enforces dependsOn relationships even when dependent override is true', () => {
  const localDisabled = resolveFeatureFlags({
    localOverrides: {
      copilot: false,
      copilotOverlay: true,
    },
  });
  assert.equal(localDisabled.copilot, false);
  assert.equal(localDisabled.copilotOverlay, false);

  const remoteDisabled = resolveFeatureFlags({
    remoteOverrides: { copilot: false },
    localOverrides: { copilotOverlay: true },
  });
  assert.equal(remoteDisabled.copilot, false);
  assert.equal(remoteDisabled.copilotOverlay, false);

  const localReEnabled = resolveFeatureFlags({
    remoteOverrides: { copilot: false },
    localOverrides: { copilot: true },
  });
  assert.equal(localReEnabled.copilot, true);
  assert.equal(localReEnabled.copilotOverlay, true);
});

test('sanitizeFeatureFlagOverrides strips unknown keys, non-booleans, and non-object inputs', () => {
  assert.deepEqual(sanitizeFeatureFlagOverrides(null), {});
  assert.deepEqual(sanitizeFeatureFlagOverrides(undefined), {});
  assert.deepEqual(sanitizeFeatureFlagOverrides('copilot'), {});
  assert.deepEqual(sanitizeFeatureFlagOverrides(['copilot']), {});
  assert.deepEqual(
    sanitizeFeatureFlagOverrides({
      copilot: false,
      drops: true,
      devices: 'false',
      alphaFeatures: 1,
      copilotOverlay: null,
      unknownFlag: true,
      __proto__: { polluted: true },
    }),
    {
      copilot: false,
      drops: true,
    },
  );
});

test('isFeatureFlagBlockedByDependency identifies unmet parent dependencies with label', () => {
  const defaults = defaultFeatureFlags();
  assert.equal(isFeatureFlagBlockedByDependency(defaults, 'copilot'), null);
  assert.equal(isFeatureFlagBlockedByDependency(defaults, 'copilotOverlay'), null);

  const withoutCopilot = resolveFeatureFlags({ localOverrides: { copilot: false } });
  assert.deepEqual(isFeatureFlagBlockedByDependency(withoutCopilot, 'copilotOverlay'), {
    id: 'copilot',
    label: 'Co-Pilot',
  });
  assert.equal(isFeatureFlagBlockedByDependency(withoutCopilot, 'drops'), null);
});

test('listFeatureFlagsForSurface filters definitions cleanly for each surface', () => {
  assert.deepEqual(
    listFeatureFlagsForSurface('command-center').map((def) => def.id),
    ['copilot', 'copilotOverlay', 'devices', 'drops', 'alphaFeatures'],
  );
  assert.deepEqual(
    listFeatureFlagsForSurface('companion').map((def) => def.id),
    ['copilot', 'copilotOverlay', 'drops'],
  );
});

test('isFeatureFlagId and getFeatureFlagDefinition expose typed metadata', () => {
  assert.equal(isFeatureFlagId('copilotOverlay'), true);
  assert.equal(isFeatureFlagId('notAFlag'), false);
  assert.equal(isFeatureFlagId(42), false);
  assert.equal(getFeatureFlagDefinition('drops'), FEATURE_FLAG_DEFINITIONS.drops);
});
