import assert from 'node:assert/strict';
import test from 'node:test';

import {
  buildLocalSparksPresetParams,
  buildSafetyTierParams,
  buildToggleAutostartParams,
  buildUnavailablePolicyParams,
  buildUpdatedPrimaryFallbackParams,
  copilotAlwaysOnState,
  DEFAULT_COPILOT_FALLBACK_TARGET,
  LOCAL_SPARKS_DEEPSEEK_PRESET,
} from './copilot-always-on';

test('always-on state derives preset, safety tier, fallback target, and lock state', () => {
  const stoppedDefault = copilotAlwaysOnState({
    status: 'stopped',
    runner: 'codex',
    model: 'gpt-6.2-sol',
    effort: 'low',
    autostart: false,
    autostartSafetyTier: 'sandboxed',
    unavailablePolicy: 'skip',
  });
  assert.deepEqual(stoppedDefault, {
    autostart: false,
    safetyTier: 'sandboxed',
    unavailablePolicy: 'skip',
    fallbackTarget: DEFAULT_COPILOT_FALLBACK_TARGET,
    localSparksActive: false,
    presetLocked: false,
  });

  const runningOther = copilotAlwaysOnState({
    status: 'running',
    runner: 'codex',
    model: 'gpt-6.2-sol',
    effort: 'low',
    autostart: true,
    autostartSafetyTier: 'dangerous',
    unavailablePolicy: 'fallback',
    fallbacks: [{ runner: 'claude', model: 'sonnet' }],
  });
  assert.equal(runningOther.localSparksActive, false);
  assert.equal(runningOther.presetLocked, true);
  assert.deepEqual(runningOther.fallbackTarget, { runner: 'claude', model: 'sonnet' });

  const runningPreset = copilotAlwaysOnState({
    status: 'running',
    runner: LOCAL_SPARKS_DEEPSEEK_PRESET.runner,
    model: LOCAL_SPARKS_DEEPSEEK_PRESET.model,
    effort: LOCAL_SPARKS_DEEPSEEK_PRESET.effort,
    autostart: true,
    autostartSafetyTier: 'dangerous',
  });
  assert.equal(runningPreset.localSparksActive, true);
  assert.equal(runningPreset.presetLocked, false);
});

test('toggling autostart defaults to dangerous only when no safety tier is saved, and preserves saved sandboxed', () => {
  // No saved tier yet -> defaults to dangerous when opting in.
  assert.deepEqual(
    buildToggleAutostartParams({ autostart: false, autostartSafetyTier: undefined }, true),
    { autostart: true, safetyTier: 'dangerous' },
  );
  // Explicitly saved sandboxed tier (even while autostart is off) is preserved when toggled on.
  assert.deepEqual(
    buildToggleAutostartParams({ autostart: false, autostartSafetyTier: 'sandboxed' }, true),
    { autostart: true, safetyTier: 'sandboxed' },
  );
  assert.deepEqual(
    buildToggleAutostartParams({ autostart: true, autostartSafetyTier: 'sandboxed' }, true),
    { autostart: true, safetyTier: 'sandboxed' },
  );
  assert.deepEqual(
    buildToggleAutostartParams({ autostart: true, autostartSafetyTier: 'dangerous' }, false),
    { autostart: false },
  );
});

test('always-on configure builders produce explicit protocol params and preserve fallback chains', () => {
  assert.deepEqual(buildLocalSparksPresetParams(), {
    preset: 'local-sparks-deepseek',
    autostart: true,
    safetyTier: 'dangerous',
  });

  assert.deepEqual(buildSafetyTierParams('sandboxed'), { safetyTier: 'sandboxed' });
  assert.deepEqual(buildSafetyTierParams('dangerous'), { safetyTier: 'dangerous' });

  // First-time fallback seeds the default fallback target.
  assert.deepEqual(buildUnavailablePolicyParams(null, 'fallback'), {
    unavailablePolicy: 'fallback',
    fallbacks: [DEFAULT_COPILOT_FALLBACK_TARGET],
  });

  // Switching to fallback when a chain is already configured omits `fallbacks` so the gateway
  // preserves effort and secondary targets.
  const chain = [
    { runner: 'codex', model: 'gpt-6-astra', effort: 'high' },
    { runner: 'claude', model: 'sonnet', effort: 'medium' },
  ];
  assert.deepEqual(buildUnavailablePolicyParams({ fallbacks: chain }, 'fallback'), {
    unavailablePolicy: 'fallback',
  });
  assert.deepEqual(buildUnavailablePolicyParams(null, 'skip'), {
    unavailablePolicy: 'skip',
  });

  // Unchanged primary fallback omits `fallbacks`; editing keeps effort (if runner unchanged) and tail.
  assert.deepEqual(
    buildUpdatedPrimaryFallbackParams({ fallbacks: chain }, 'codex', 'gpt-6-astra'),
    { unavailablePolicy: 'fallback' },
  );
  assert.deepEqual(
    buildUpdatedPrimaryFallbackParams({ fallbacks: chain }, 'codex', 'gpt-6.2-sol'),
    {
      unavailablePolicy: 'fallback',
      fallbacks: [
        { runner: 'codex', model: 'gpt-6.2-sol', effort: 'high' },
        { runner: 'claude', model: 'sonnet', effort: 'medium' },
      ],
    },
  );
  assert.deepEqual(buildUpdatedPrimaryFallbackParams({ fallbacks: chain }, 'grok', 'grok-4.7'), {
    unavailablePolicy: 'fallback',
    fallbacks: [
      { runner: 'grok', model: 'grok-4.7' },
      { runner: 'claude', model: 'sonnet', effort: 'medium' },
    ],
  });
});
