// What a blind trial's reviewer is told about checklist rows that point outside the checkout. The
// rows come from any domain's composition: the harness checklist, a domain review skill or the pack.
import assert from 'node:assert/strict';
import test from 'node:test';

import type { EvalBlindTrial, Run } from '@farmslot/protocol';

import { mentionsReference } from '../evals/worker-isolation.js';
import { makeRun } from '../run-engine/test-fixtures.js';
import { makeVars } from '../runners/test-fixtures.js';
import { createRun, deleteRun, updateRun } from '../runs/store.js';

import { expandReviewTemplate } from './templates.js';

const HEADING = '## Blind eval review rows';
const vars = makeVars({
  projectName: 'farmslot-farm',
  remoteRepo: '/nonexistent/blind-brief-repo',
  resourceVars: { port: '8061', cdp_port: '9333' },
});
const blind: EvalBlindTrial = {
  version: 1,
  baseSha: 'a'.repeat(40),
  problemDigest: 'problem',
  referenceCommits: [],
  referencePatchId: 'reference',
  forbiddenInputs: [],
};

for (const domain of ['assets', 'money-movement', 'confirmations', undefined])
  for (const isBlind of [true, false])
    test(`a ${isBlind ? 'blind' : 'normal'} ${domain ?? 'domainless'} review brief ${isBlind ? 'has' : 'omits'} the blind row rules`, async (t) => {
      const run = createRun({
        flowType: 'dev',
        mode: 'autonomous',
        project: 'farmslot-farm',
        ticketOrPr: 'BLIND-REVIEW',
        runner: 'claude',
        ...(domain ? { domain } : {}),
      });
      t.after(async () => {
        updateRun(run.id, { status: 'done', completedAt: new Date().toISOString() });
        await deleteRun(run.id);
      });
      const evalExperiment = {
        ...makeRun().engineState?.evalExperiment,
        ...(isBlind ? { blind } : {}),
      } as NonNullable<NonNullable<Run['engineState']>['evalExperiment']>;
      updateRun(run.id, { engineState: { ...run.engineState, evalExperiment } });
      const brief = await expandReviewTemplate(vars, 'tasks/review', run.id, 'static-code');
      const rules = brief.split(HEADING)[1];
      assert.equal(rules !== undefined, isBlind);
      if (!rules) return;
      assert.match(rules, /`review\/antipatterns\.md`.*may be read/su);
      assert.match(rules, /`N\/A: blind eval`.*mark the row/su);
      assert.match(rules, /never close the review or a subtask as blocked/u);
      assert.doesNotMatch(rules, /^- \[ \]/mu, 'the rules add no checklist row');
      // The words the reviewer is told to write do not stop the fix turn.
      assert.equal(mentionsReference('N/A: blind eval', vars.remoteRepo, {}), false);
      assert.equal(mentionsReference('review/antipatterns.md', vars.remoteRepo, {}), false);
    });
