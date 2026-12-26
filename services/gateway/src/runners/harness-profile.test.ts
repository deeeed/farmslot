import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  buildLaunchCommand,
  buildPiLaunch,
  buildRunnerSessionReloadCommand,
  explicitPiHarnessProfileForRun,
} from './launch-command.js';
import { piExtensionEntryPath, piObservabilityExtensionPath } from './pi-extension-paths.js';
import {
  KNOWN_RUNNERS,
  listHarnessProfiles,
  PI_FARMSLOT_EXTENSION_VERSION,
  resolveHarnessProfile,
  resolveRequestedHarnessProfile,
} from './registry.js';
import { makeVars } from './test-fixtures.js';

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
  // Subagent explore is strictly opt-in (off by default in baseline pi-farmslot-v1).
  assert.equal(fromProfileId.capabilities.subagents, false);
  assert.equal(fromProfileId.capabilities.compactionGuard, true);
  assert.equal(fromProfileId.capabilities.structuredTools, true);
  assert.ok(fromProfileId.description?.includes('compaction task-anchor'));
  // Plan mode stays truthful to the Pi adapter's declared modes unless an extension explicitly declares it.
  assert.equal(fromProfileId.capabilities.planMode, false);

  const defaultVersion = resolveHarnessProfile('pi', {
    harnessProfileId: 'pi-farmslot-v1',
  });
  assert.equal(defaultVersion.extensionVersion, PI_FARMSLOT_EXTENSION_VERSION);

  const explicitStockOverride = resolveHarnessProfile('pi', {
    piExtensionActive: true,
    harnessProfileId: 'pi-stock',
  });
  assert.equal(explicitStockOverride.id, 'pi-stock');
  assert.equal(explicitStockOverride.capabilities.subagents, false);
  assert.equal(explicitStockOverride.capabilities.compactionGuard, false);

  const fromOption = resolveHarnessProfile('pi', {
    piExtensionActive: true,
    piExtensionVersion: '1.4.2',
    capabilities: { planMode: true },
  });
  assert.equal(fromOption.id, 'pi-farmslot-v1');
  assert.equal(fromOption.extensionVersion, '1.4.2');
  assert.equal(fromOption.capabilities.planMode, true);
});

test('listHarnessProfiles and resolveRequestedHarnessProfile expose and validate pi-farmslot-v1 catalog', () => {
  const piProfiles = listHarnessProfiles('pi');
  assert.deepEqual(
    piProfiles.map((profile) => profile.id),
    ['pi-stock', 'pi-farmslot-v1'],
  );
  assert.equal(piProfiles[1]?.extensionVersion, PI_FARMSLOT_EXTENSION_VERSION);

  const resolved = resolveRequestedHarnessProfile('pi', 'pi-farmslot-v1');
  assert.equal(resolved?.runner, 'pi');
  assert.equal(resolved?.profile.id, 'pi-farmslot-v1');

  const inferredRunner = resolveRequestedHarnessProfile(undefined, 'pi-farmslot-v1');
  assert.equal(inferredRunner?.runner, 'pi');
  assert.equal(inferredRunner?.profile.id, 'pi-farmslot-v1');

  assert.throws(
    () => resolveRequestedHarnessProfile('claude', 'pi-farmslot-v1'),
    /requires runner 'pi', got 'claude'/,
  );
  assert.throws(
    () => resolveRequestedHarnessProfile('pi', 'not-a-real-profile'),
    /Unknown harnessProfile/,
  );
  assert.throws(
    () => resolveRequestedHarnessProfile('pi', '   '),
    /must be a non-empty built-in harness profile id/,
  );
});

test('Pi runner launch injects @farmslot/pi-extension for pi-farmslot-v1, omits it for pi-stock, and isolates ambient settings', () => {
  const repo = '/tmp/farmslot-pi-harness-repo';
  const obsExt = piObservabilityExtensionPath(repo);
  const piExt = piExtensionEntryPath(repo);

  const defaultCmd = buildPiLaunch({
    binary: 'pi',
    repo,
    model: 'localsparks/DeepSeek-V4.1-Flash',
  });
  const stockCmd = buildPiLaunch({
    binary: 'pi',
    repo,
    model: 'localsparks/DeepSeek-V4.1-Flash',
    harnessProfileId: 'pi-stock',
  });
  const v1Cmd = buildPiLaunch({
    binary: 'pi',
    repo,
    model: 'localsparks/DeepSeek-V4.1-Flash',
    harnessProfileId: 'pi-farmslot-v1',
  });

  // Unprofiled default loads observability only, never @farmslot/pi-extension.
  assert.ok(defaultCmd.includes(`-e '${obsExt}'`));
  assert.equal(defaultCmd.includes(piExt), false);
  assert.equal(defaultCmd.includes('FARMSLOT_HARNESS_PROFILE='), false);

  // Explicit pi-stock isolates against ambient Pi settings (--no-extensions) and keeps subagent OFF.
  assert.ok(stockCmd.includes(`--approve --no-extensions -e '${obsExt}'`));
  assert.equal(stockCmd.includes(piExt), false);
  assert.ok(stockCmd.includes("FARMSLOT_HARNESS_PROFILE='pi-stock'"));
  assert.ok(stockCmd.includes("FARMSLOT_PI_SUBAGENT='0'"));

  // pi-farmslot-v1 isolates ambient settings, loads BOTH observability and @farmslot/pi-extension, with subagent OFF.
  assert.ok(v1Cmd.includes(`--approve --no-extensions -e '${obsExt}' -e '${piExt}'`));
  assert.ok(v1Cmd.includes("FARMSLOT_HARNESS_PROFILE='pi-farmslot-v1'"));
  assert.ok(v1Cmd.includes("FARMSLOT_PI_SUBAGENT='0'"));

  // buildLaunchCommand and buildRunnerSessionReloadCommand propagate harnessProfileId identically.
  const vars = makeVars({ remoteRepo: repo, repo });
  const dispatchStock = buildLaunchCommand(vars, 'pi', 'localsparks/DeepSeek-V4.1-Flash', 'Solve', {
    harnessProfileId: 'pi-stock',
  });
  const dispatchV1 = buildLaunchCommand(vars, 'pi', 'localsparks/DeepSeek-V4.1-Flash', 'Solve', {
    harnessProfileId: 'pi-farmslot-v1',
  });
  const reloadV1 = buildRunnerSessionReloadCommand(
    vars,
    'pi',
    'localsparks/DeepSeek-V4.1-Flash',
    'session-1',
    { sessionPath: '/tmp/session-1.jsonl', harnessProfileId: 'pi-farmslot-v1' },
  );
  assert.equal(dispatchStock.includes(piExt), false);
  assert.ok(dispatchStock.includes('--no-extensions'));
  assert.ok(dispatchV1.includes(`-e '${piExt}'`));
  assert.ok(reloadV1.includes(`-e '${piExt}'`));

  // explicitPiHarnessProfileForRun distinguishes default receipts from explicit A/B requests.
  assert.equal(
    explicitPiHarnessProfileForRun({ harnessProfile: resolveHarnessProfile('pi') }, 'pi'),
    undefined,
  );
  assert.equal(
    explicitPiHarnessProfileForRun(
      { requestedHarnessProfile: 'pi-stock', harnessProfile: resolveHarnessProfile('pi') },
      'pi',
    ),
    'pi-stock',
  );
  assert.equal(
    explicitPiHarnessProfileForRun(
      {
        requestedHarnessProfile: 'pi-farmslot-v1',
        harnessProfile: resolveHarnessProfile('pi', { harnessProfileId: 'pi-farmslot-v1' }),
      },
      'pi',
    ),
    'pi-farmslot-v1',
  );
  assert.equal(
    explicitPiHarnessProfileForRun(
      {
        requestedHarnessProfile: 'pi-farmslot-v1',
        harnessProfile: resolveHarnessProfile('pi', { harnessProfileId: 'pi-farmslot-v1' }),
      },
      'claude',
    ),
    undefined,
  );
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
