import assert from 'node:assert/strict';
import test from 'node:test';

import { type NativeLaunchChoice, nativeLaunchContextKey } from '@farmslot/review-dispatch';

import { resolveNativeSessionPrefill } from './native-session-prefill';

const catalog = {
  runners: [
    {
      runner: 'claude',
      models: ['sonnet', 'opus'],
      defaultModel: 'sonnet',
      modes: ['default' as const],
    },
    {
      runner: 'codex',
      models: ['gpt-6.2-astra'],
      defaultModel: 'gpt-6.2-astra',
      modes: ['default' as const],
    },
  ],
};

const farmslotKey = nativeLaunchContextKey({ cwd: '/dev/farmslot', executionNodeId: 'local' });

const choices: NativeLaunchChoice[] = [
  {
    key: farmslotKey,
    kind: 'workspace',
    label: 'farmslot',
    cwd: '/dev/farmslot',
    executionNodeId: 'local',
    project: 'farmslot',
    slotId: null,
    supportsProfiles: false,
    unavailableReason: null,
  },
  {
    key: 'custom:local',
    kind: 'custom',
    label: 'Custom directory',
    cwd: '/Users/arthur',
    executionNodeId: 'local',
    project: null,
    slotId: null,
    supportsProfiles: false,
    unavailableReason: null,
  },
  {
    key: 'custom:mini',
    kind: 'custom',
    label: 'Custom directory (mini)',
    cwd: '/Users/arthur',
    executionNodeId: 'mini',
    project: null,
    slotId: null,
    supportsProfiles: false,
    unavailableReason: null,
  },
];

test('resolveNativeSessionPrefill matches exact workspace choice, runner, and model', () => {
  const result = resolveNativeSessionPrefill({
    prefill: {
      executionNodeId: 'local',
      cwd: '/dev/farmslot',
      runner: 'codex',
      model: 'gpt-6.2-astra',
    },
    catalog,
    choices,
  });
  assert.deepEqual(result, {
    runnerId: 'codex',
    modelId: 'gpt-6.2-astra',
    contextKey: farmslotKey,
  });
});

test('resolveNativeSessionPrefill falls back to custom choice on matching execution node for non-listed cwd', () => {
  const result = resolveNativeSessionPrefill({
    prefill: {
      executionNodeId: 'mini',
      cwd: '/Users/arthur/dev/other-repo',
      runner: 'claude',
      model: 'opus',
    },
    catalog,
    choices,
  });
  assert.deepEqual(result, {
    runnerId: 'claude',
    modelId: 'opus',
    contextKey: 'custom:mini',
    customCwd: '/Users/arthur/dev/other-repo',
  });
});

test('resolveNativeSessionPrefill falls back cleanly when prefill is absent or runner unavailable', () => {
  const result = resolveNativeSessionPrefill({
    prefill: {
      runner: 'removed-runner',
      model: 'some-model',
    },
    catalog,
    choices,
  });
  assert.deepEqual(result, {
    runnerId: 'claude',
    modelId: '',
    contextKey: farmslotKey,
  });
});

test('resolveNativeSessionPrefill never falls back to an unrelated workspace when requested node is unavailable', () => {
  const result = resolveNativeSessionPrefill({
    prefill: {
      executionNodeId: 'offline-node',
      cwd: '/Users/arthur/dev/secret-repo',
      runner: 'claude',
      model: 'sonnet',
    },
    catalog,
    choices,
  });
  assert.deepEqual(result, {
    runnerId: 'claude',
    modelId: 'sonnet',
    contextKey: '',
    unavailableTarget: 'offline-node · /Users/arthur/dev/secret-repo',
  });
});
