// What a blind trial's reviewer is told about checklist rows that point outside the checkout. The
// rows come from any domain's composition: the harness checklist, a domain review skill or the pack.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import type { EvalBlindTrial, Run } from '@farmslot/protocol';

import { blindReviewRows, mentionsReference } from '../evals/worker-isolation.js';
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

const experiment: NonNullable<NonNullable<Run['engineState']>['evalExperiment']> = {
  experimentId: 'experiment',
  experimentKey: 'key',
  experimentManifestPath: '/tmp/experiment.json',
  packagePath: '/tmp/package.json',
  candidateStrategyFingerprint: 'candidate',
  trialId: 'trial-1',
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
      const evalExperiment = { ...experiment, ...(isBlind ? { blind } : {}) };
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

test('the brief gives the pinned library root, so a lane without a generated checklist finds it', async (t) => {
  const taskDir = await mkdtemp(path.join(os.tmpdir(), 'blind-brief-'));
  t.after(() => rm(taskDir, { recursive: true, force: true }));
  const brief = () =>
    blindReviewRows(
      makeRun({
        taskFile: path.join(taskDir, 'TASK.md'),
        engineState: { ...makeRun().engineState, evalExperiment: { ...experiment, blind } },
      }),
    );
  assert.match(brief(), /This trial pins no domain library/u);
  await mkdir(path.join(taskDir, 'inputs'));
  const library = (name: string) => ({ name, path: `/pins/27/${name}`, sourceFingerprint: 'f' });
  await writeFile(
    path.join(taskDir, 'inputs/recipe-binding.json'),
    JSON.stringify({
      bundledLibrary: 'metamask',
      identity: { libraries: [library('money-movement'), library('metamask')] },
    }),
  );
  assert.match(
    brief(),
    /library root of this trial: money-movement at `\/pins\/27\/money-movement`\./u,
  );
  assert.doesNotMatch(brief(), /pins\/27\/metamask/u);
});
