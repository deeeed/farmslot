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

test('status badge reports activeFallback and skipped offline provider reasons', () => {
  assert.equal(copilotRuntimeStatusBadge(undefined), null);
  assert.equal(copilotRuntimeStatusBadge({ status: 'running' }), null);
  assert.deepEqual(
    copilotRuntimeStatusBadge({
      status: 'running',
      activeFallback: { runner: 'codex', model: 'gpt-6-astra', effort: 'low' },
      providerStatus: {
        reachable: false,
        reason: 'localsparks unreachable',
        checkedAt: '2026-12-01T00:00:00Z',
      },
    }),
    { kind: 'fallback', text: 'Fallback: codex/gpt-6-astra' },
  );
  assert.deepEqual(
    copilotRuntimeStatusBadge({
      status: 'stopped',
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
      providerStatus: {
        reachable: false,
        reason: 'stale probe',
        checkedAt: '2026-12-01T00:00:00Z',
      },
    }),
    null,
  );
});

test('always-on draft and configure params support Local Sparks preset, safety tier, and fallback target', () => {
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
    fallbackRunner: DEFAULT_COPILOT_FALLBACK_TARGET.runner,
    fallbackModel: DEFAULT_COPILOT_FALLBACK_TARGET.model,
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

  const fallbackParams = buildCopilotConfigureParams({
    preset: LOCAL_SPARKS_DEEPSEEK_PRESET.id,
    runner: 'codex',
    model: 'gpt-6.2-sol',
    effort: null,
    autostart: true,
    safetyTier: 'sandboxed',
    unavailablePolicy: 'fallback',
    fallbackRunner: 'codex',
    fallbackModel: 'gpt-6-astra',
  });
  assert.deepEqual(fallbackParams, {
    runner: 'codex',
    model: 'gpt-6.2-sol',
    effort: 'auto',
    autostart: true,
    safetyTier: 'sandboxed',
    unavailablePolicy: 'fallback',
    fallbacks: [{ runner: 'codex', model: 'gpt-6-astra' }],
  });

  const draft = copilotAlwaysOnDraftFromSession({
    runner: LOCAL_SPARKS_DEEPSEEK_PRESET.runner,
    model: LOCAL_SPARKS_DEEPSEEK_PRESET.model,
    effort: LOCAL_SPARKS_DEEPSEEK_PRESET.effort,
    autostart: true,
    autostartSafetyTier: 'sandboxed',
    unavailablePolicy: 'fallback',
    fallbacks: [{ runner: 'claude', model: 'sonnet' }],
  });
  assert.deepEqual(draft, {
    autostart: true,
    safetyTier: 'sandboxed',
    unavailablePolicy: 'fallback',
    fallbackRunner: 'claude',
    fallbackModel: 'sonnet',
    preset: 'local-sparks-deepseek',
  });
});

test('opting into autostart defaults safety tier to dangerous unless operator already picked one', () => {
  assert.equal(nextSafetyTierOnAutostartToggle(false, true, 'sandboxed', false), 'dangerous');
  assert.equal(nextSafetyTierOnAutostartToggle(false, true, 'sandboxed', true), 'sandboxed');
  assert.equal(nextSafetyTierOnAutostartToggle(true, false, 'dangerous', false), 'dangerous');
});
