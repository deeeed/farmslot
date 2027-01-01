import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { Run, RunImportProvenance } from '@farmslot/protocol';

import { referenceFamily, refuseSkillOnlyPackage } from './reference-family.js';

function run(id: string, familyId: string, origin?: RunImportProvenance['origin']): Run {
  return {
    id,
    familyId,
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
    importProvenance: { importedFromRunId: 'source', importedAt: '', mode: 'seed', origin },
  };
}

const origin = {
  kind: 'skill-only' as const,
  attemptId: 'a',
  repo: null,
  baseSha: null,
  headSha: null,
};

test('a skill-only sibling supplies no reference, and a skill-only source is refused', () => {
  const source = run('source', 'family');
  const sibling = run('sibling', 'family');
  const skillOnly = run('skill-only', 'family', origin);
  const runs = [source, sibling, skillOnly, run('other', 'other-family')];
  assert.deepEqual(referenceFamily(source, runs), [source, sibling]);
  assert.deepEqual(referenceFamily(source, []), [source]);
  assert.throws(() => referenceFamily(skillOnly, runs), /cannot be an eval reference/);
});

test('a result package made from a skill-only run is refused', async () => {
  const runs = [run('source', 'family'), run('skill-only', 'family', origin)];
  const find = async (id: string) => runs.find((entry) => entry.id === id);
  const gitRef = { kind: 'git-ref' as const, ref: 'main' };
  await refuseSkillOnlyPackage({ runId: 'source', source: gitRef }, find);
  await refuseSkillOnlyPackage({ runId: 'unknown', source: gitRef }, find);
  await assert.rejects(refuseSkillOnlyPackage({ runId: 'skill-only', source: gitRef }, find));
  const prior = { kind: 'prior-run' as const, runId: 'skill-only', taskFile: null };
  await assert.rejects(refuseSkillOnlyPackage({ source: prior }, find));
});
