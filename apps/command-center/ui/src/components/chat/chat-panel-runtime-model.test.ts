import assert from 'node:assert/strict';
import test from 'node:test';

import type { CopilotDangerousLaunchBinding } from '@farmslot/protocol';

import {
  buildCopilotConfigureParams,
  copilotAlwaysOnDraftFromSession,
  copilotRuntimeStatusBadge,
  copilotRuntimeStatusLabel,
  copilotStatusQuery,
  dangerousLaunchSummary,
  dangerousStartParams,
  DEFAULT_COPILOT_FALLBACK_TARGET,
  LOCAL_SPARKS_DEEPSEEK_PRESET,
  matchesLocalSparksPreset,
  nextSafetyTierOnAutostartToggle,
} from './chat-panel-runtime-model.js';

const binding: CopilotDangerousLaunchBinding = {
  fingerprint: 'bound-fingerprint',
  typedPhrase: 'ENABLE DANGEROUS CO-PILOT',
  warning:
    'Dangerous same-user OS access is not hard containment. Execution permission does not authorize gate approval, publication, merge, release, deletion, cancellation, backlog dispatch, or dispatch expansion.',
  checkout: '/operator/farmslot',
  branch: 'feat/copilot',
  head: 'abc123',
  dirtyFileCount: 7,
  runner: 'cursor',
  model: 'test-model',
  safetyTier: 'dangerous',
};

test('only an open panel holds the copilot status read', () => {
  assert.equal(copilotStatusQuery(false), undefined);
  assert.equal(copilotStatusQuery(true)?.method, 'copilot.status');
});

test('runtime display includes status and all launch-binding metadata', () => {
  assert.equal(copilotRuntimeStatusLabel('running'), 'Running');
  assert.equal(
    dangerousLaunchSummary(binding),
    '/operator/farmslot · feat/copilot · 7 dirty · cursor/test-model',
  );
});

test('dangerous start requires the exact phrase and carries the displayed binding', () => {
  assert.equal(dangerousStartParams(binding, 'wrong'), null);
  assert.deepEqual(dangerousStartParams(binding, binding.typedPhrase), {
    safetyTier: 'dangerous',
    runner: binding.runner,
    model: binding.model,
    confirmation: {
      fingerprint: binding.fingerprint,
      typedPhrase: binding.typedPhrase,
      warningAcknowledged: true,
    },
  });
  for (const boundary of [
    'gate approval',
    'publication',
    'merge',
    'release',
    'deletion',
    'cancellation',
    'backlog dispatch',
    'dispatch expansion',
  ]) {
    assert.match(binding.warning, new RegExp(boundary));
  }
});

test('status badge gates Fallback on active states and Skipped on actual autostart-skip outcomes', () => {
  assert.equal(copilotRuntimeStatusBadge(undefined), null);
  assert.equal(copilotRuntimeStatusBadge({ status: 'running', autostart: false }), null);

  // Active running/starting fallback shows the Fallback badge.
  for (const status of ['running', 'starting'] as const) {
    assert.deepEqual(
      copilotRuntimeStatusBadge({
        status,
        autostart: true,
        activeFallback: { runner: 'codex', model: 'gpt-6-astra', effort: 'low' },
        providerStatus: {
          reachable: false,
          reason: 'localsparks unreachable',
          checkedAt: '2026-12-01T00:00:00Z',
        },
      }),
      { kind: 'fallback', text: 'Fallback: codex/gpt-6-astra' },
    );
  }

  // A stopped session with stale activeFallback must NOT show a live Fallback badge,
  // nor Skipped when stopped manually (operator-requested).
  assert.equal(
    copilotRuntimeStatusBadge({
      status: 'stopped',
      autostart: true,
      unavailablePolicy: 'fallback',
      terminalReason: 'operator-requested',
      activeFallback: { runner: 'codex', model: 'gpt-6-astra', effort: 'low' },
      providerStatus: {
        reachable: false,
        reason: 'localsparks unreachable',
        checkedAt: '2026-12-01T00:00:00Z',
      },
    }),
    null,
  );

  // A manual stopped session (autostart: false) with a failed provider probe must NOT show Skipped.
  assert.equal(
    copilotRuntimeStatusBadge({
      status: 'stopped',
      autostart: false,
      unavailablePolicy: 'skip',
      terminalReason: 'not-started',
      providerStatus: {
        reachable: false,
        reason: 'localsparks unreachable',
        checkedAt: '2026-12-01T00:00:00Z',
      },
    }),
    null,
  );

  // Autostart skip outcome (provider-unavailable terminalReason) shows Skipped.
  assert.deepEqual(
    copilotRuntimeStatusBadge({
      status: 'stopped',
      autostart: true,
      unavailablePolicy: 'skip',
      terminalReason: 'provider-unavailable: Sparks switched to Studio mode',
      providerStatus: {
        reachable: false,
        reason: 'Sparks switched to Studio mode',
        checkedAt: '2026-12-01T00:00:00Z',
      },
    }),
    { kind: 'skipped', text: 'Skipped · Sparks switched to Studio mode' },
  );
  assert.deepEqual(
    copilotRuntimeStatusBadge({
      status: 'stopped',
      autostart: true,
      unavailablePolicy: 'skip',
      providerStatus: {
        reachable: false,
        checkedAt: '2026-12-01T00:00:00Z',
      },
    }),
    { kind: 'skipped', text: 'Skipped · provider offline' },
  );
  // Only stopped sessions show the Skipped badge.
  assert.equal(
    copilotRuntimeStatusBadge({
      status: 'running',
      autostart: true,
      unavailablePolicy: 'skip',
      providerStatus: {
        reachable: false,
        reason: 'stale probe',
        checkedAt: '2026-12-01T00:00:00Z',
      },
    }),
    null,
  );
});

test('always-on draft and configure params support Local Sparks preset, safety tier, and fallback chain preservation', () => {
  assert.equal(
    matchesLocalSparksPreset({
      runner: LOCAL_SPARKS_DEEPSEEK_PRESET.runner,
      model: LOCAL_SPARKS_DEEPSEEK_PRESET.model,
      effort: LOCAL_SPARKS_DEEPSEEK_PRESET.effort,
    }),
    true,
  );
  assert.equal(matchesLocalSparksPreset({ runner: 'codex', model: 'gpt-6-astra' }), false);

  const presetParams = buildCopilotConfigureParams({
    preset: LOCAL_SPARKS_DEEPSEEK_PRESET.id,
    runner: LOCAL_SPARKS_DEEPSEEK_PRESET.runner,
    model: LOCAL_SPARKS_DEEPSEEK_PRESET.model,
    effort: LOCAL_SPARKS_DEEPSEEK_PRESET.effort,
    autostart: true,
    safetyTier: 'dangerous',
    unavailablePolicy: 'skip',
    fallback: {
      runner: DEFAULT_COPILOT_FALLBACK_TARGET.runner,
      model: DEFAULT_COPILOT_FALLBACK_TARGET.model,
      effort: null,
    },
  });
  assert.deepEqual(presetParams, {
    preset: 'local-sparks-deepseek',
    runner: 'pi',
    model: 'localsparks/DeepSeek-V4.1-Flash-1017-s1234',
    effort: 'medium',
    autostart: true,
    safetyTier: 'dangerous',
    unavailablePolicy: 'skip',
  });

  // First-time fallback seeds the configured fallback target.
  const seededFallbackParams = buildCopilotConfigureParams({
    preset: LOCAL_SPARKS_DEEPSEEK_PRESET.id,
    runner: 'codex',
    model: 'gpt-6.2-sol',
    effort: null,
    autostart: true,
    safetyTier: 'sandboxed',
    unavailablePolicy: 'fallback',
    fallback: { runner: 'codex', model: 'gpt-6-astra', effort: null },
  });
  assert.deepEqual(seededFallbackParams, {
    runner: 'codex',
    model: 'gpt-6.2-sol',
    effort: 'auto',
    autostart: true,
    safetyTier: 'sandboxed',
    unavailablePolicy: 'fallback',
    fallbacks: [{ runner: 'codex', model: 'gpt-6-astra' }],
  });

  // Saving unrelated fields with an unchanged primary fallback omits `fallbacks` so the gateway
  // keeps effort and secondary entries intact.
  const existingChain = [
    { runner: 'codex', model: 'gpt-6-astra', effort: 'high' },
    { runner: 'claude', model: 'sonnet', effort: 'medium' },
  ];
  const unchangedFallbackParams = buildCopilotConfigureParams({
    runner: 'pi',
    model: LOCAL_SPARKS_DEEPSEEK_PRESET.model,
    effort: 'medium',
    autostart: true,
    safetyTier: 'sandboxed',
    unavailablePolicy: 'fallback',
    fallback: { runner: 'codex', model: 'gpt-6-astra', effort: 'high' },
    existingFallbacks: existingChain,
  });
  assert.equal('fallbacks' in unchangedFallbackParams, false);

  // Editing the primary fallback model uses the shared picker's validated effort (never copying
  // a stale incompatible effort from the previous model) and preserves secondary entries.
  const editedModelNewEffort = buildCopilotConfigureParams({
    runner: 'pi',
    model: LOCAL_SPARKS_DEEPSEEK_PRESET.model,
    effort: 'medium',
    autostart: true,
    safetyTier: 'dangerous',
    unavailablePolicy: 'fallback',
    fallback: { runner: 'codex', model: 'gpt-6-luna', effort: null },
    existingFallbacks: existingChain,
  });
  assert.deepEqual(editedModelNewEffort.fallbacks, [
    { runner: 'codex', model: 'gpt-6-luna' },
    { runner: 'claude', model: 'sonnet', effort: 'medium' },
  ]);

  // Editing the primary fallback to a different runner with an explicit effort persists it and
  // keeps remaining fallback targets.
  const editedNewRunner = buildCopilotConfigureParams({
    runner: 'pi',
    model: LOCAL_SPARKS_DEEPSEEK_PRESET.model,
    effort: 'medium',
    autostart: true,
    safetyTier: 'dangerous',
    unavailablePolicy: 'fallback',
    fallback: { runner: 'opencode', model: 'custom-model', effort: 'low' },
    existingFallbacks: existingChain,
  });
  assert.deepEqual(editedNewRunner.fallbacks, [
    { runner: 'opencode', model: 'custom-model', effort: 'low' },
    { runner: 'claude', model: 'sonnet', effort: 'medium' },
  ]);

  const draft = copilotAlwaysOnDraftFromSession({
    runner: LOCAL_SPARKS_DEEPSEEK_PRESET.runner,
    model: LOCAL_SPARKS_DEEPSEEK_PRESET.model,
    effort: LOCAL_SPARKS_DEEPSEEK_PRESET.effort,
    autostart: true,
    autostartSafetyTier: 'sandboxed',
    unavailablePolicy: 'fallback',
    fallbacks: [{ runner: 'claude', model: 'sonnet', effort: 'high' }],
  });
  assert.deepEqual(draft, {
    autostart: true,
    safetyTier: 'sandboxed',
    savedSafetyTier: 'sandboxed',
    unavailablePolicy: 'fallback',
    fallback: { runner: 'claude', model: 'sonnet', effort: 'high' },
    preset: 'local-sparks-deepseek',
  });
});

test('opting into autostart defaults to dangerous only when no safety tier was saved or chosen', () => {
  // Unset saved tier -> toggling false -> true defaults to dangerous.
  assert.equal(
    nextSafetyTierOnAutostartToggle(false, true, 'sandboxed', undefined, false),
    'dangerous',
  );
  // Explicitly saved sandboxed tier (even while autostart is false) is preserved on toggle.
  assert.equal(
    nextSafetyTierOnAutostartToggle(false, true, 'sandboxed', 'sandboxed', false),
    'sandboxed',
  );
  // Locally chosen sandboxed tier before toggling is preserved.
  assert.equal(
    nextSafetyTierOnAutostartToggle(false, true, 'sandboxed', undefined, true),
    'sandboxed',
  );
  // Disabling autostart keeps current tier.
  assert.equal(
    nextSafetyTierOnAutostartToggle(true, false, 'dangerous', 'dangerous', false),
    'dangerous',
  );
});
