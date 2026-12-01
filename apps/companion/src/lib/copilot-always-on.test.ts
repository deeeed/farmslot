import assert from 'node:assert/strict';
import test from 'node:test';

import {
  buildLocalSparksPresetParams,
  buildSafetyTierParams,
  buildToggleAutostartParams,
  buildUnavailablePolicyParams,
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

test('always-on configure builders produce explicit protocol params', () => {
  assert.deepEqual(
    buildToggleAutostartParams({ autostart: false, autostartSafetyTier: 'sandboxed' }, true),
    { autostart: true, safetyTier: 'dangerous' },
  );
  assert.deepEqual(
    buildToggleAutostartParams({ autostart: true, autostartSafetyTier: 'sandboxed' }, true),
    { autostart: true, safetyTier: 'sandboxed' },
  );
  assert.deepEqual(
    buildToggleAutostartParams({ autostart: true, autostartSafetyTier: 'dangerous' }, false),
    { autostart: false },
  );

  assert.deepEqual(buildLocalSparksPresetParams(), {
    preset: 'local-sparks-deepseek',
    autostart: true,
    safetyTier: 'dangerous',
  });

  assert.deepEqual(buildSafetyTierParams('sandboxed'), { safetyTier: 'sandboxed' });
  assert.deepEqual(buildSafetyTierParams('dangerous'), { safetyTier: 'dangerous' });

  assert.deepEqual(buildUnavailablePolicyParams(null, 'fallback'), {
    unavailablePolicy: 'fallback',
    fallbacks: [DEFAULT_COPILOT_FALLBACK_TARGET],
  });
  assert.deepEqual(
    buildUnavailablePolicyParams(
      { fallbacks: [{ runner: 'claude', model: 'sonnet' }] },
      'fallback',
    ),
    {
      unavailablePolicy: 'fallback',
      fallbacks: [{ runner: 'claude', model: 'sonnet' }],
    },
  );
  assert.deepEqual(buildUnavailablePolicyParams(null, 'skip'), {
    unavailablePolicy: 'skip',
  });
});
