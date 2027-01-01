import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { Run, RunImportProvenance } from '@farmslot/protocol';

import { referenceFamily } from './reference-family.js';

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

test('a skill-only sibling supplies no reference, and a skill-only source is refused', () => {
  const origin = {
    kind: 'skill-only' as const,
    attemptId: 'a',
    repo: null,
    baseSha: null,
    headSha: null,
  };
  const source = run('source', 'family');
  const sibling = run('sibling', 'family');
  const skillOnly = run('skill-only', 'family', origin);
  const runs = [source, sibling, skillOnly, run('other', 'other-family')];
  assert.deepEqual(referenceFamily(source, runs), [source, sibling]);
  assert.deepEqual(referenceFamily(source, []), [source]);
  assert.throws(() => referenceFamily(skillOnly, runs), /cannot be an eval reference/);
});
