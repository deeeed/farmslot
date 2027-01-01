import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { Run } from '@farmslot/protocol';

import { trialComparisonEligibility } from './trial-comparison-eligibility.js';

test('a skill-only run is invalid before its trial record is read', () => {
  const run: Run = {
    id: 'run',
    familyId: 'run',
    lane: 'production',
    flowType: 'dev',
    status: 'done',
    project: 'demo-farm',
    ticketOrPr: 'DEMO-1',
    slotId: null,
    branch: null,
    taskFile: null,
    steps: [],
    decisions: [],
    metrics: { nudgeCount: 0, runner: null, model: null },
    createdAt: '',
    updatedAt: '',
    importProvenance: {
      importedFromRunId: 'source',
      importedAt: '',
      mode: 'seed',
      origin: { kind: 'skill-only', attemptId: 'a', repo: null, baseSha: null, headSha: null },
    },
  };
  assert.deepEqual(trialComparisonEligibility(run, undefined), {
    status: 'invalid',
    reason: 'Skill-only run: produced outside a blind trial.',
  });
});
