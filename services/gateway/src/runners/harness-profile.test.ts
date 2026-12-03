import assert from 'node:assert/strict';
import { test } from 'node:test';

import { KNOWN_RUNNERS, resolveHarnessProfile } from './registry.js';

test('resolveHarnessProfile returns truthful capabilities for every built-in runner', () => {
  const claude = resolveHarnessProfile('claude');
  assert.equal(claude.id, 'claude-official');
  assert.equal(claude.runner, 'claude');
  assert.deepEqual(claude.capabilities, {
    subagents: true,
    planMode: true,
    compactionGuard: true,
    structuredTools: true,
    mcp: true,
    nativeChat: true,
  });

  const piStock = resolveHarnessProfile('pi');
  assert.equal(piStock.id, 'pi-stock');
  assert.equal(piStock.runner, 'pi');
  assert.equal(piStock.extensionVersion, undefined);
  assert.deepEqual(piStock.capabilities, {
    subagents: false,
    planMode: false,
    compactionGuard: false,
    structuredTools: true,
    mcp: false,
    nativeChat: true,
  });

  const codex = resolveHarnessProfile('codex');
  assert.equal(codex.id, 'codex-official');
  assert.equal(codex.capabilities.planMode, true);
  assert.equal(codex.capabilities.mcp, true);

  const antigravity = resolveHarnessProfile('agy');
  assert.equal(antigravity.id, 'antigravity-official');
  assert.equal(antigravity.runner, 'antigravity');

  const cursor = resolveHarnessProfile('cursor');
  assert.equal(cursor.id, 'cursor-official');
  assert.equal(cursor.capabilities.compactionGuard, false);

  const opencode = resolveHarnessProfile('opencode');
  assert.equal(opencode.id, 'opencode-official');
  assert.equal(opencode.capabilities.planMode, false);
  assert.equal(opencode.capabilities.compactionGuard, true);

  const grok = resolveHarnessProfile('grok');
  assert.equal(grok.id, 'grok-official');
  assert.equal(grok.capabilities.subagents, false);
  assert.equal(grok.capabilities.mcp, true);

  // Every registered runner declares a harnessProfile directly in KNOWN_RUNNERS
  // and derives nativeChat truthfully from nativeTransport.
  for (const [runnerId, def] of Object.entries(KNOWN_RUNNERS)) {
    const profile = resolveHarnessProfile(runnerId);
    assert.equal(profile.runner, runnerId);
    assert.ok(profile.id.length > 0);
    assert.equal(profile.capabilities.nativeChat, Boolean(def.nativeTransport));
  }
});

test('resolveHarnessProfile resolves explicit @farmslot/pi-extension / pi-farmslot-v1 overrides truthfully', () => {
  const fromProfileId = resolveHarnessProfile('pi', {
    harnessProfileId: 'pi-farmslot-v1',
    piExtensionVersion: '1.3.0',
  });
  assert.equal(fromProfileId.id, 'pi-farmslot-v1');
  assert.equal(fromProfileId.extensionVersion, '1.3.0');
  assert.equal(fromProfileId.capabilities.subagents, true);
  assert.equal(fromProfileId.capabilities.compactionGuard, true);
  // Plan mode stays truthful to the Pi adapter's declared modes unless an extension explicitly declares it.
  assert.equal(fromProfileId.capabilities.planMode, false);

  const explicitStockOverride = resolveHarnessProfile('pi', {
    piExtensionActive: true,
    harnessProfileId: 'pi-stock',
  });
  assert.equal(explicitStockOverride.id, 'pi-stock');
  assert.equal(explicitStockOverride.capabilities.subagents, false);

  const fromOption = resolveHarnessProfile('pi', {
    piExtensionActive: true,
    piExtensionVersion: '1.4.2',
    capabilities: { planMode: true },
  });
  assert.equal(fromOption.id, 'pi-farmslot-v1');
  assert.equal(fromOption.extensionVersion, '1.4.2');
  assert.equal(fromOption.capabilities.planMode, true);
});

test('resolveHarnessProfile fails closed for unknown runners and returns fresh clones', () => {
  const first = resolveHarnessProfile('claude-code');
  const second = resolveHarnessProfile('claude');
  assert.notEqual(first, second);
  assert.notEqual(first.capabilities, second.capabilities);

  const unknown = resolveHarnessProfile('mystery-runner');
  assert.equal(unknown.id, 'mystery-runner-custom');
  assert.equal(unknown.runner, 'mystery-runner');
  assert.deepEqual(unknown.capabilities, {
    subagents: false,
    planMode: false,
    compactionGuard: false,
    structuredTools: false,
    mcp: false,
    nativeChat: false,
  });
});
