import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  BUILT_IN_HARNESS_PROFILES,
  builtInHarnessProfilesForRunner,
  findBuiltInHarnessProfile,
  formatHarnessModelLabel,
  harnessCapabilityChips,
  type HarnessProfile,
  isHarnessCapabilities,
  isHarnessProfile,
  isPiFarmslotHarnessProfileId,
  normalizeHarnessProfileId,
  PI_FARMSLOT_V1_HARNESS_PROFILE_ID,
  PI_STOCK_HARNESS_PROFILE_ID,
  resolveEvalHarnessIdentity,
} from '../src/contracts/harness-profile.js';
import {
  runnerModelCatalogStoredData,
  runnerVisibleModelsStoredData,
} from '../src/rpc/runner-models.js';

const CLAUDE_PROFILE: HarnessProfile = {
  id: 'claude-official',
  runner: 'claude',
  label: 'Claude Code',
  capabilities: {
    subagents: true,
    planMode: true,
    compactionGuard: true,
    structuredTools: true,
    mcp: true,
    nativeChat: true,
  },
};

const PI_STOCK_PROFILE: HarnessProfile = {
  id: 'pi-stock',
  runner: 'pi',
  label: 'Pi (Stock)',
  capabilities: {
    subagents: false,
    planMode: false,
    compactionGuard: false,
    structuredTools: true,
    mcp: false,
    nativeChat: true,
  },
};

const PI_EXT_PROFILE: HarnessProfile = {
  id: 'pi-farmslot-v1',
  runner: 'pi',
  label: 'Pi (Farmslot v1)',
  extensionVersion: '1.2.0',
  capabilities: {
    subagents: true,
    planMode: true,
    compactionGuard: true,
    structuredTools: true,
    mcp: false,
    nativeChat: true,
  },
};

test('isHarnessCapabilities and isHarnessProfile validate shape and reject malformed payloads', () => {
  assert.equal(isHarnessCapabilities(CLAUDE_PROFILE.capabilities), true);
  assert.equal(isHarnessProfile(CLAUDE_PROFILE), true);
  assert.equal(isHarnessProfile(PI_EXT_PROFILE), true);
  assert.equal(isHarnessProfile({ ...CLAUDE_PROFILE, id: '   ' }), false);
  assert.equal(isHarnessProfile({ ...PI_EXT_PROFILE, extensionVersion: '' }), false);
  assert.equal(isHarnessCapabilities({ ...CLAUDE_PROFILE.capabilities, subagents: 'yes' }), false);
  assert.equal(isHarnessProfile(null), false);
});

test('harnessCapabilityChips surfaces truthful capabilities for pi-stock, pi-farmslot-v1, and claude-official', () => {
  assert.deepEqual(
    harnessCapabilityChips(CLAUDE_PROFILE).map((chip) => [chip.label, chip.supported]),
    [
      ['Subagents', true],
      ['Plan mode', true],
      ['Compaction', true],
      ['MCP', true],
    ],
  );
  assert.deepEqual(
    harnessCapabilityChips(PI_STOCK_PROFILE).map((chip) => [chip.label, chip.supported]),
    [
      ['Single-threaded', false],
      ['No subagents', false],
      ['No plan mode', false],
      ['No compaction guard', false],
    ],
  );
  assert.deepEqual(
    harnessCapabilityChips(PI_EXT_PROFILE).map((chip) => [chip.label, chip.supported]),
    [
      ['Subagents', true],
      ['Plan mode', true],
      ['Compaction', true],
    ],
  );
});

test('resolveEvalHarnessIdentity prefers recorded harnessProfile and gracefully infers legacy defaults', () => {
  assert.deepEqual(resolveEvalHarnessIdentity({ harnessProfile: PI_EXT_PROFILE, runner: 'pi' }), {
    id: 'pi-farmslot-v1',
    label: 'Pi (Farmslot v1)',
    inferred: false,
  });
  assert.deepEqual(resolveEvalHarnessIdentity({ runner: 'pi' }), {
    id: 'pi-stock',
    label: 'Pi (Stock)',
    inferred: true,
  });
  assert.deepEqual(resolveEvalHarnessIdentity({ runner: 'claude-code' }), {
    id: 'claude-official',
    label: 'Claude Code',
    inferred: true,
  });
  assert.deepEqual(resolveEvalHarnessIdentity({ route: 'codex-local' }), {
    id: 'codex-official',
    label: 'Codex CLI',
    inferred: true,
  });
  assert.deepEqual(resolveEvalHarnessIdentity({ route: 'claude-acp/local' }), {
    id: 'claude-acp',
    label: 'Claude ACP',
    inferred: true,
  });
  assert.deepEqual(resolveEvalHarnessIdentity({ route: 'hosted' }), {
    id: 'legacy',
    label: 'legacy',
    inferred: true,
  });
  assert.equal(
    formatHarnessModelLabel('pi-farmslot-v1', 'DeepSeek-V4.1-Flash'),
    'pi-farmslot-v1 × DeepSeek-V4.1-Flash',
  );
});

test('stored runner catalog and visible-model serializers clone and preserve harnessProfile', () => {
  const storedVisible = runnerVisibleModelsStoredData({
    runners: [
      {
        runner: 'pi',
        defaultModel: 'localsparks/deepseek-v4.1-flash',
        defaultConfigured: false,
        configured: false,
        models: [],
        pickerModels: [],
        harnessProfile: PI_EXT_PROFILE,
      },
    ],
  });
  assert.deepEqual(storedVisible.runners[0]?.harnessProfile, PI_EXT_PROFILE);
  assert.notEqual(storedVisible.runners[0]?.harnessProfile, PI_EXT_PROFILE);

  const storedCatalog = runnerModelCatalogStoredData({
    runner: 'claude',
    status: 'ready',
    source: 'structured-file',
    models: [],
    harnessProfile: CLAUDE_PROFILE,
  });
  assert.deepEqual(storedCatalog.harnessProfile, CLAUDE_PROFILE);
  assert.notEqual(storedCatalog.harnessProfile, CLAUDE_PROFILE);

  const piProfiles = builtInHarnessProfilesForRunner('pi');
  const storedWithList = runnerModelCatalogStoredData({
    runner: 'pi',
    status: 'ready',
    source: 'structured-file',
    models: [],
    harnessProfile: piProfiles[0],
    harnessProfiles: piProfiles,
  });
  assert.deepEqual(
    storedWithList.harnessProfiles?.map((p) => p.id),
    [PI_STOCK_HARNESS_PROFILE_ID, PI_FARMSLOT_V1_HARNESS_PROFILE_ID],
  );
  assert.ok(storedWithList.harnessProfiles?.[1]?.description?.includes('compaction task-anchor'));
});

test('BUILT_IN_HARNESS_PROFILES registers pi-farmslot-v1 alongside pi-stock with truthful metadata', () => {
  assert.ok(BUILT_IN_HARNESS_PROFILES.length >= 10);
  const piStock = findBuiltInHarnessProfile('pi-stock');
  const piFarmslot = findBuiltInHarnessProfile('pi-farmslot-v1');
  const piFarmslotAlias = findBuiltInHarnessProfile('@farmslot/pi-extension');

  assert.equal(piStock?.id, 'pi-stock');
  assert.equal(piStock?.capabilities.compactionGuard, false);
  assert.equal(piStock?.capabilities.subagents, false);

  assert.equal(piFarmslot?.id, 'pi-farmslot-v1');
  assert.equal(piFarmslot?.runner, 'pi');
  assert.equal(piFarmslot?.capabilities.compactionGuard, true);
  assert.equal(piFarmslot?.capabilities.structuredTools, true);
  assert.equal(piFarmslot?.capabilities.subagents, false);
  assert.ok(piFarmslot?.description?.includes('farmslot_mark'));
  assert.ok(piFarmslot?.description?.includes('explore-guard'));
  assert.deepEqual(piFarmslotAlias, piFarmslot);

  assert.equal(normalizeHarnessProfileId('  @farmslot/pi-extension '), 'pi-farmslot-v1');
  assert.equal(isPiFarmslotHarnessProfileId('pi-stock'), false);
  assert.equal(isPiFarmslotHarnessProfileId('pi-farmslot-v1'), true);
  assert.equal(isHarnessProfile({ ...PI_EXT_PROFILE, description: '   ' }), false);
  assert.equal(isHarnessProfile({ ...PI_EXT_PROFILE, description: 'Valid description' }), true);
});
