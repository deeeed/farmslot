// What preparation can leave in a checkout, and the removal dispatch runs before the worker starts.
import { mkdirSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { makeVars } from '../runners/test-fixtures.js';

import { removeUnselectedRecipeHarness } from './no-recipe-checkout.js';

/** Returns the files' paths in the checkout, written and then removed if the trial has no recipes. */
export async function prepareRecipeFiles(repo: string, requested: string[]): Promise<string[]> {
  const files = [
    'temp/recipe/overlay/manifest.json',
    // Where the Chart trial's worker read the evidence schema.
    'temp/recipe/harness/mobile/verify/1/runner-live-smoke/evidence-manifest.json',
    'temp/recipe/runs/smoke/evidence-manifest.json',
  ];
  for (const file of files) {
    mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
    writeFileSync(path.join(repo, file), '{"schema":"PREPARED"}\n');
  }
  const run = {
    slotId: 'slot',
    engineState: {
      evalExperiment: {
        experimentId: 'e',
        experimentKey: 'k',
        experimentManifestPath: '/experiment.json',
        packagePath: '/package.json',
        candidateStrategyFingerprint: 'f',
        trialId: 't',
        recipeLibraries: { requested, resolved: [], harnessLibraries: requested.join() },
      },
    },
  };
  const vars = { ...makeVars(), host: 'localhost', machine: os.hostname(), remoteRepo: repo };
  await removeUnselectedRecipeHarness(run, vars);
  return files;
}
