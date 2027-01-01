import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { Run } from '@farmslot/protocol';

import {
  packageComparisonEligibility,
  trialComparisonEligibility,
} from './trial-comparison-eligibility.js';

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

test('a skill-only run is invalid before its trial record is read', () => {
  assert.deepEqual(trialComparisonEligibility(run, undefined), {
    status: 'invalid',
    reason: 'Skill-only run: produced outside a blind trial.',
  });
});

test('a stored package made from a skill-only run is invalid, whatever it claims', async () => {
  const find = async (id: string) => (id === run.id ? run : undefined);
  const claimed = {
    role: 'reference' as const,
    comparisonEligibility: { status: 'eligible' as const },
  };
  const gitRef = { kind: 'git-ref' as const, ref: 'main' };
  const prior = { kind: 'prior-run' as const, runId: run.id, taskFile: null };
  const status = async (pkg: Parameters<typeof packageComparisonEligibility>[0], linked?: string) =>
    (await packageComparisonEligibility(pkg, find, linked)).status;
  assert.equal(await status({ ...claimed, source: prior }), 'invalid');
  assert.equal(await status({ role: 'reference', source: prior }), 'invalid');
  assert.equal(await status({ ...claimed, source: gitRef, runId: run.id }), 'invalid');
  assert.equal(await status({ ...claimed, source: gitRef }, run.id), 'invalid');
  assert.equal(await status({ ...claimed, source: gitRef, runId: 'other' }), 'eligible');
});
