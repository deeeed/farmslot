import assert from 'node:assert/strict';
import test from 'node:test';

import type { RawProjectJson } from '../../core/config.js';
import {
  assertTrialLibrariesDeclaredForSlot,
  declaredRecipeLibraries,
} from '../../evals/trial-recipe-libraries.js';
import { makeRun } from '../../run-engine/test-fixtures.js';

function projectWithLibrary(revision: string, domains?: string[]): RawProjectJson {
  return {
    name: 'example-mobile-farm',
    default_domain: 'perps',
    recipe: {
      provider: { module: '@example/mm-harness', revision: 'provider-v1' },
      libraries: [
        {
          name: 'perps',
          source: 'example/perps-recipes',
          owner: 'team/perps',
          repo: 'git@github.com:example/perps.git',
          revision,
          ...(domains ? { domains } : {}),
        },
      ],
    },
  };
}

function evalExperimentWith(
  resolved: ReturnType<typeof declaredRecipeLibraries>,
): NonNullable<NonNullable<ReturnType<typeof makeRun>['engineState']>['evalExperiment']> {
  return {
    experimentId: 'exp-1',
    experimentKey: 'exp-key-1',
    experimentManifestPath: '/tmp/exp.json',
    packagePath: '/tmp/pkg',
    candidateStrategyFingerprint: 'fp-1',
    trialId: 'trial-1',
    recipeLibraries: {
      requested: ['perps'],
      resolved,
      harnessLibraries: 'perps',
    },
  };
}

test('assertTrialLibrariesDeclaredForSlot passes in readiness when declarations match', () => {
  const projectJson = projectWithLibrary('rev-1');
  const resolved = declaredRecipeLibraries(projectJson, 'perps');
  const run = makeRun({
    domain: 'perps',
    engineState: {
      generation: 0,
      evalExperiment: evalExperimentWith(resolved),
    },
  });

  assert.equal(assertTrialLibrariesDeclaredForSlot(run, { domain: 'perps' }, projectJson), true);
});

test('assertTrialLibrariesDeclaredForSlot fails fast when library declaration drifts on the slot', () => {
  const atStart = projectWithLibrary('rev-1');
  const atPrepare = projectWithLibrary('rev-2');
  const resolved = declaredRecipeLibraries(atStart, 'perps');
  const run = makeRun({
    domain: 'perps',
    engineState: {
      generation: 0,
      evalExperiment: evalExperimentWith(resolved),
    },
  });

  assert.throws(
    () => assertTrialLibrariesDeclaredForSlot(run, { domain: 'perps' }, atPrepare),
    /declares recipe library perps differently from the trial's start/,
  );
});

test('assertTrialLibrariesDeclaredForSlot fails fast when a required library is absent for the slot domain', () => {
  const atStart = projectWithLibrary('rev-1', ['perps']);
  const resolved = declaredRecipeLibraries(atStart, 'perps');
  const run = makeRun({
    domain: undefined,
    engineState: {
      generation: 0,
      evalExperiment: evalExperimentWith(resolved),
    },
  });

  assert.throws(
    () => assertTrialLibrariesDeclaredForSlot(run, { domain: 'wallet' }, atStart),
    /missing recipe library perps required by the trial's selection/,
  );
});

test('assertTrialLibrariesDeclaredForSlot catches bundled provider revision drift as well as library drift', () => {
  const baseProject = (providerRevision: string): RawProjectJson => ({
    name: 'example-mobile-farm',
    default_domain: 'perps',
    command_env: { set: { MM_HARNESS_LIBRARIES: 'core,perps' } },
    recipe: {
      provider: { module: '@example/mm-harness', revision: providerRevision },
      libraries: [
        {
          name: 'perps',
          source: 'example/perps-recipes',
          owner: 'team/perps',
          revision: 'rev-1',
        },
      ],
    },
  });
  const atStart = baseProject('provider-v1');
  const atPrepare = baseProject('provider-v2');
  const resolved = declaredRecipeLibraries(atStart, 'perps');
  const run = makeRun({
    domain: 'perps',
    engineState: {
      generation: 0,
      evalExperiment: {
        ...evalExperimentWith(resolved),
        recipeLibraries: {
          requested: ['core', 'perps'],
          resolved,
          harnessLibraries: 'core,perps',
        },
      },
    },
  });

  assert.throws(
    () => assertTrialLibrariesDeclaredForSlot(run, { domain: 'perps' }, atPrepare),
    /declares recipe library core differently from the trial's start/,
  );
});
