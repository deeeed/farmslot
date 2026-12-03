import assert from 'node:assert/strict';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';

await import('../runtime/mock-pty.test-support.js');
const { buildRunRecord, getRun, loadAllRuns, runsDirectory } = await import('./store.js');

test('the gateway stamps new runs and ignores a caller-supplied evidence contract', () => {
  const params = {
    flowType: 'dev',
    project: 'fixture',
    ticketOrPr: 'TEST-EVIDENCE',
    recordedEvidenceContractVersion: 0,
  } as const;
  const run = buildRunRecord(params);
  assert.equal(run.recordedEvidenceContractVersion, 1);
  assert.equal(params.recordedEvidenceContractVersion, 0);
});

test('loading a historical run does not stamp an evidence contract version', async (t) => {
  const historical = buildRunRecord({
    flowType: 'dev',
    project: 'fixture',
    ticketOrPr: 'RETAINED-EVIDENCE',
  });
  historical.status = 'done';
  delete historical.recordedEvidenceContractVersion;
  const filename = path.join(runsDirectory(), `${historical.id}.json`);
  await mkdir(runsDirectory(), { recursive: true });
  t.after(() => rm(filename, { force: true }));
  await writeFile(filename, JSON.stringify(historical));
  await loadAllRuns();
  const loaded = getRun(historical.id);
  assert(loaded);
  assert.equal(loaded.recordedEvidenceContractVersion, undefined);
});

test('run.create requiredCapabilities become the capability requirements FIND_SLOT reads', () => {
  const params = { flowType: 'dev', project: 'fixture', ticketOrPr: 'TEST-CAPABILITIES' } as const;
  const run = buildRunRecord({
    ...params,
    requiredCapabilities: ['android-device', ' audio-capture', 'android-device '],
  });
  assert.deepEqual(run.engineState?.slotCapabilityRequirements, {
    capabilityIds: ['android-device', 'audio-capture'],
  });
  assert.equal(buildRunRecord({ ...params, requiredCapabilities: [] }).engineState, undefined);
  assert.throws(
    () => buildRunRecord({ ...params, requiredCapabilities: ['android-device', ' '] }),
    /requiredCapabilities must be an array of non-empty capability ids/,
  );
});

test('a native run is refused at creation, before a slot is found, when its runner has no native mode', () => {
  assert.throws(
    () =>
      buildRunRecord({
        flowType: 'dev',
        project: 'fixture',
        ticketOrPr: 'NATIVE-SCRIPTED',
        transport: 'native',
        runner: 'scripted',
      }),
    /Runner has no native transport: scripted/,
  );
});

test('buildRunRecord stamps deterministic harnessProfile when runner is known and defers otherwise', () => {
  const piRun = buildRunRecord({
    flowType: 'dev',
    project: 'fixture',
    ticketOrPr: 'HARNESS-PI',
    runner: 'pi',
  });
  assert.equal(piRun.harnessProfile?.runner, 'pi');
  assert.ok(
    piRun.harnessProfile?.id === 'pi-stock' || piRun.harnessProfile?.id === 'pi-farmslot-v1',
  );

  const claudeRun = buildRunRecord({
    flowType: 'dev',
    project: 'fixture',
    ticketOrPr: 'HARNESS-CLAUDE',
    runner: 'claude',
  });
  assert.equal(claudeRun.harnessProfile?.id, 'claude-official');
  assert.equal(claudeRun.harnessProfile?.capabilities.subagents, true);
  assert.equal(claudeRun.harnessProfile?.capabilities.mcp, true);

  const deferredRun = buildRunRecord({
    flowType: 'dev',
    project: 'fixture',
    ticketOrPr: 'HARNESS-DEFERRED',
  });
  assert.equal(deferredRun.harnessProfile, undefined);
});

test('buildRunRecord resolves explicit pi-farmslot-v1 and pi-stock harnessProfile and rejects mismatches', () => {
  const stockRun = buildRunRecord({
    flowType: 'fix-bug',
    project: 'fixture',
    ticketOrPr: 'HARNESS-AB-1',
    runner: 'pi',
    model: 'localsparks/DeepSeek-V4.1-Flash',
    harnessProfile: 'pi-stock',
  });
  assert.equal(stockRun.metrics.runner, 'pi');
  assert.equal(stockRun.requestedHarnessProfile, 'pi-stock');
  assert.equal(stockRun.harnessProfile?.id, 'pi-stock');
  assert.equal(stockRun.harnessProfile?.capabilities.compactionGuard, false);
  assert.equal(stockRun.harnessProfile?.extensionVersion, undefined);

  const defaultPiRun = buildRunRecord({
    flowType: 'fix-bug',
    project: 'fixture',
    ticketOrPr: 'HARNESS-AB-DEFAULT',
    runner: 'pi',
    model: 'localsparks/DeepSeek-V4.1-Flash',
  });
  assert.equal(defaultPiRun.requestedHarnessProfile, undefined);
  assert.equal(defaultPiRun.harnessProfile?.id, 'pi-stock');

  const v1Run = buildRunRecord({
    flowType: 'fix-bug',
    project: 'fixture',
    ticketOrPr: 'HARNESS-AB-2',
    runner: 'pi',
    model: 'localsparks/DeepSeek-V4.1-Flash',
    harnessProfile: 'pi-farmslot-v1',
  });
  assert.equal(v1Run.metrics.runner, 'pi');
  assert.equal(v1Run.requestedHarnessProfile, 'pi-farmslot-v1');
  assert.equal(v1Run.harnessProfile?.id, 'pi-farmslot-v1');
  assert.equal(v1Run.harnessProfile?.capabilities.compactionGuard, true);
  assert.equal(v1Run.harnessProfile?.capabilities.subagents, false);
  assert.ok(v1Run.harnessProfile?.extensionVersion);

  const inferredRunnerRun = buildRunRecord({
    flowType: 'fix-bug',
    project: 'fixture',
    ticketOrPr: 'HARNESS-AB-3',
    harnessProfile: 'pi-farmslot-v1',
  });
  assert.equal(inferredRunnerRun.metrics.runner, 'pi');
  assert.equal(inferredRunnerRun.harnessProfile?.id, 'pi-farmslot-v1');

  assert.throws(
    () =>
      buildRunRecord({
        flowType: 'fix-bug',
        project: 'fixture',
        ticketOrPr: 'HARNESS-MISMATCH',
        runner: 'claude',
        harnessProfile: 'pi-farmslot-v1',
      }),
    /requires runner 'pi', got 'claude'/,
  );

  assert.throws(
    () =>
      buildRunRecord({
        flowType: 'fix-bug',
        project: 'fixture',
        ticketOrPr: 'HARNESS-UNKNOWN',
        runner: 'pi',
        harnessProfile: 'pi-unknown-v9',
      }),
    /Unknown harnessProfile/,
  );
});
