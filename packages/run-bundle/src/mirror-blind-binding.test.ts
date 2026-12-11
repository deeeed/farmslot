import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';

import type { EvalTrialIsolation, Run } from '@farmslot/protocol';

import { exportRunsToBundle, importBundle } from './index.js';

const id = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';

function writeRoot(root: string): void {
  writeFileSync(path.join(root, 'CLAUDE.md'), '# farmslot\n');
  mkdirSync(path.join(root, 'scripts'));
  writeFileSync(path.join(root, 'scripts', 'dev.sh'), '#!/bin/bash\n');
  mkdirSync(path.join(root, 'services', 'gateway'), { recursive: true });
  writeFileSync(path.join(root, 'services', 'gateway', 'package.json'), '{}\n');
}

async function mirrorTrial(
  t: TestContext,
  binding: EvalTrialIsolation['recipeLibraryBinding'],
): Promise<{ imported: () => Promise<Run> }> {
  const source = mkdtempSync(path.join(tmpdir(), 'mirror-blind-src-'));
  const target = mkdtempSync(path.join(tmpdir(), 'mirror-blind-dst-'));
  t.after(() => {
    rmSync(source, { recursive: true, force: true });
    rmSync(target, { recursive: true, force: true });
  });
  const run: Run = {
    id,
    familyId: id,
    lane: 'comparison',
    variant: null,
    flowType: 'dev',
    mode: 'autonomous',
    status: 'monitoring',
    project: 'example-trial',
    ticketOrPr: 'EVAL-1',
    slotId: 'slot-1',
    branch: 'eval/candidate',
    taskFile: null,
    steps: [],
    decisions: [],
    metrics: { nudgeCount: 0, model: null, runner: null },
    createdAt: '2026-12-01T00:00:00Z',
    updatedAt: '2026-12-01T00:00:00Z',
    engineState: {
      evalExperiment: {
        experimentId: 'experiment',
        experimentKey: 'key',
        experimentManifestPath: '/synthetic/experiment.json',
        packagePath: '/synthetic/candidate.json',
        candidateStrategyFingerprint: 'fingerprint',
        trialId: 'trial',
        blind: {
          version: 1,
          baseSha: 'a'.repeat(40),
          problemDigest: 'problem',
          referenceCommits: ['b'.repeat(40)],
          referencePatchId: 'reference',
          forbiddenInputs: [],
          isolation: {
            slotId: 'slot-1',
            slotEpoch: 1,
            capsulePath: '/synthetic/capsule',
            ...(binding ? { recipeLibraryBinding: binding } : {}),
          },
        },
      },
    },
  };
  writeRoot(source);
  writeRoot(target);
  mkdirSync(path.join(source, '.runs'));
  writeFileSync(path.join(source, '.runs', `${id}.json`), JSON.stringify(run));
  const bundlePath = path.join(source, 'trial.farmrun');
  await exportRunsToBundle({
    farmslotRoot: source,
    outputPath: bundlePath,
    profile: 'full',
    runIds: [id],
  });
  return {
    imported: async () => {
      await importBundle({ farmslotRoot: target, bundlePath, mode: 'mirror' });
      const restored: Run = JSON.parse(
        readFileSync(path.join(target, '.runs', `${id}.json`), 'utf8'),
      );
      return restored;
    },
  };
}

test('a mirrored blind trial keeps its frozen recipe library binding', async (t) => {
  const binding = { recipeLibraryPath: 'arm-b=/synthetic/libraries/arm-b' };
  const restored = await (await mirrorTrial(t, binding)).imported();
  assert.equal(restored.status, 'monitoring');
  assert.deepEqual(
    restored.engineState?.evalExperiment?.blind?.isolation?.recipeLibraryBinding,
    binding,
  );
});

test('a mirror refuses an unfinished blind trial that lacks its library binding', async (t) => {
  const { imported } = await mirrorTrial(t, undefined);
  await assert.rejects(imported(), /no frozen recipe library binding/);
});
