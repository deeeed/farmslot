import assert from 'node:assert/strict';
import test from 'node:test';

import type { Run } from '../../src/contracts/runs.js';
import {
  sanitizeRunForBundleExport,
  stripRunnerSessionArchives,
} from '../../src/runs/portable-bundle.js';

function runWithArchive(): Run {
  return {
    id: 'run-1',
    familyId: 'family-1',
    lane: 'production',
    variant: null,
    flowType: 'dev',
    mode: 'autonomous',
    status: 'done',
    project: 'demo-farm',
    ticketOrPr: 'T-1',
    steps: [],
    decisions: [],
    metrics: {
      nudgeCount: 0,
      model: 'opus',
      runner: 'claude',
      runnerSessionArchive: {
        status: 'captured',
        kind: 'jsonl',
        relativeDir: 'session-archives/run-1/dev',
      },
    },
    agentContexts: [
      {
        id: 'dev',
        role: 'dev',
        label: 'Worker',
        status: 'complete',
        slotId: 'slot-1',
        runId: 'run-1',
        runnerSessionArchive: {
          status: 'captured',
          kind: 'jsonl',
          relativeDir: 'session-archives/run-1/dev',
        },
      },
    ],
    createdAt: '2026-09-12T00:00:00.000Z',
    updatedAt: '2026-09-12T00:00:00.000Z',
  };
}

test('stripRunnerSessionArchives drops recycle snapshot pointers', () => {
  const stripped = stripRunnerSessionArchives(runWithArchive());
  assert.equal(stripped.metrics.runnerSessionArchive, undefined);
  assert.equal(stripped.agentContexts?.[0]?.runnerSessionArchive, undefined);
});

test('sanitizeRunForBundleExport never keeps archive pointers', () => {
  const run = runWithArchive();
  run.dispatchRequest = { flowType: 'dev', project: run.project, ticketOrPr: run.ticketOrPr };
  const sanitized = sanitizeRunForBundleExport(run, 'reference');
  assert.equal(sanitized.metrics.runnerSessionArchive, undefined);
  assert.equal(sanitized.agentContexts?.[0]?.runnerSessionArchive, undefined);
  assert.equal(sanitized.dispatchRequest, undefined);
  assert.ok(run.dispatchRequest);
});

test('the per-session ref lists never ship in a bundle either', () => {
  const run = runWithArchive();
  const session = {
    status: 'captured' as const,
    sessionKey: 's1',
    originalPath: '/Users/someone/.claude/projects/x/s1.jsonl',
  };
  run.metrics.runnerSessionArchives = [session];
  run.agentContexts![0]!.runnerSessionArchives = [session];
  const stripped = stripRunnerSessionArchives(run);
  assert.equal(stripped.metrics.runnerSessionArchives, undefined);
  assert.equal(stripped.agentContexts?.[0]?.runnerSessionArchives, undefined);
  assert.doesNotMatch(JSON.stringify(sanitizeRunForBundleExport(run, 'reference')), /someone/);
});

test('frozen blind project values never ship in a bundle', () => {
  const run = runWithArchive();
  run.engineState = {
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
          repoKey: 'd'.repeat(64),
          verifiedAt: 'now',
          projectEnvironment: { DATABASE_URL: 'postgres://user:FAKE_SECRET@db/app' },
        },
      },
    },
  };
  for (const profile of ['reference', 'family', 'full'] as const) {
    const exported = sanitizeRunForBundleExport(run, profile);
    const isolation = exported.engineState?.evalExperiment?.blind?.isolation;
    assert.equal(isolation?.capsulePath, '/synthetic/capsule');
    assert.equal(isolation?.projectEnvironment, undefined);
  }
  assert.ok(run.engineState.evalExperiment?.blind?.isolation?.projectEnvironment);
});
