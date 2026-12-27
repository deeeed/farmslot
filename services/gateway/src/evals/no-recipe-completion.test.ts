// A no-recipe trial (`recipeLibraries: []`) completes and takes its fix turn like any other arm:
// real task init, the task's own `mark`, and the gateway's own signal check, on a project that
// requires acceptance verdicts. Every other arm keeps that requirement.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

import type { WorkerTerminalContractDocument } from '@farmslot/protocol';

const root = mkdtempSync(path.join(tmpdir(), 'no-recipe-completion-'));
const previousRoot = process.env.FARMSLOT_ROOT;
const previousDemoPool = process.env.FARMSLOT_DEMO_POOL;
process.env.FARMSLOT_ROOT = root;
process.env.FARMSLOT_DEMO_POOL = '1';
after(() => {
  if (previousRoot === undefined) delete process.env.FARMSLOT_ROOT;
  else process.env.FARMSLOT_ROOT = previousRoot;
  if (previousDemoPool === undefined) delete process.env.FARMSLOT_DEMO_POOL;
  else process.env.FARMSLOT_DEMO_POOL = previousDemoPool;
  rmSync(root, { recursive: true, force: true });
});

const project = 'no-recipe-farm';
const pack = path.join(root, 'projects', project);
const put = (file: string, text: string) => {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, text);
};
const repository = path.resolve(import.meta.dirname, '../../../..');
cpSync(
  path.join(repository, 'pool/farmslot-demo.json'),
  path.join(root, 'pool/farmslot-demo.json'),
  {
    recursive: true,
  },
);
// What marks a directory as a farm root.
put(path.join(root, 'CLAUDE.md'), '# Isolated fixture farm\n');
put(path.join(root, 'scripts/dev.sh'), 'exit 1\n');
put(path.join(root, 'services/gateway/package.json'), '{}');
const pool = JSON.parse(readFileSync(path.join(root, 'pool/farmslot-demo.json'), 'utf8'));
put(path.join(root, 'pool/farmslot-demo.json'), JSON.stringify({ ...pool, project }));
put(
  path.join(pack, 'project.json'),
  JSON.stringify({
    name: project,
    execution_templates: { sources: [] },
    ci: { local_check: 'test -f checked' },
    worker_terminal: {
      flows: {
        'fix-bug': {
          acceptance: { require: true },
          complete: {
            report: 'artifacts/pr-description.md',
            artifacts: ['artifacts/pr-description.md', 'artifacts/learnings.md'],
          },
        },
      },
    },
  }),
);
const templates = path.join(pack, 'templates/worker');
const checklist = '- [ ] 1. Check [DETERMINISTIC: ci.local_check]\n- [ ] 2. Finish\n';
put(path.join(templates, 'fix-bug.md'), `# Fix\n\n## Checklist\n\n${checklist}`);
put(path.join(templates, 'review-fix.md'), 'STANDARD FIX\n{{ISSUES}}\n');
put(path.join(templates, 'review-fix-no-recipes.md'), 'NO-RECIPE FIX\n{{ISSUES}}\n');
put(path.join(templates, 'review.md'), 'REVIEW\n');

const { createRun, updateRun } = await import('../runs/store.js');
const { makeRun } = await import('../methods/run/test-fixtures.js');
const { loadSlotVars } = await import('../core/config.js');
const { writeTaskFixture } = await import('../tasks/writer.test-support.js');
const { syncTerminalContractForFlowOnSlot } = await import('../tasks/worker-terminal-contract.js');
const { readGateAcceptance } = await import('../run-engine/gate-prerequisites.js');
const { acceptanceSections } = await import('../review/acceptance-sections.js');
const { expandReviewFixTemplate } = await import('../review/templates.js');

const ISSUES = [{ file: 'module.ts', line: 7, description: 'Wrong value' }];

for (const requested of [[], ['core'], undefined]) {
  const noRecipes = requested?.length === 0;
  const name = requested ? JSON.stringify(requested) : 'omitted';
  test(`recipeLibraries ${name}: ${noRecipes ? 'completes without' : 'still requires'} acceptance verdicts`, async () => {
    const { id } = createRun({
      project,
      flowType: 'fix-bug',
      mode: 'autonomous',
      ticketOrPr: `NO-RECIPE-${name}`,
    });
    const run = updateRun(id, {
      slotId: 'demo-ff-1',
      ticketData: {
        source: 'manual',
        title: 'Wrong value',
        description: 'The value is wrong.',
        acceptanceCriteria: ['The value is right.'],
        affectedArea: '',
        stepsToReproduce: [],
        screenshots: [],
        labels: [],
      },
      engineState: {
        evalExperiment: {
          experimentId: 'e',
          experimentKey: 'k',
          experimentManifestPath: '/gateway/experiment.json',
          packagePath: '/gateway/package.json',
          candidateStrategyFingerprint: 'f',
          trialId: 't',
          reviewMaxRetries: 2,
          ...(requested
            ? { recipeLibraries: { requested, resolved: [], harnessLibraries: requested.join() } }
            : {}),
        },
      },
    });
    run.taskFile = await writeTaskFixture(run, { skipCollisionCheck: true });
    const taskDir = path.dirname(run.taskFile);
    const read = (file: string) => readFileSync(path.join(taskDir, file), 'utf8');
    const contract = (file = 'inputs/worker-terminal-contract.json') =>
      JSON.parse(read(file)) as WorkerTerminalContractDocument;
    const git = (...args: string[]) => execFileSync('git', ['-C', taskDir, ...args]);
    git('init', '-q');
    git(
      ...['-c', 'user.name=F', '-c', 'user.email=f@example.invalid', '-c', 'commit.gpgsign=false'],
      ...['commit', '-q', '--allow-empty', '-m', 'test: base'],
    );
    const mark = (...args: string[]) =>
      spawnSync(path.join(taskDir, 'mark'), args, { cwd: taskDir, encoding: 'utf8' });

    assert.equal(contract().requireSignal, true);
    assert.equal(contract().acceptance?.require, !noRecipes);
    assert.equal(contract().deterministicChecks?.[0]?.reference, 'ci.local_check');
    assert.equal(read('TASK.md').includes('## Recipe proof + acceptance review'), !noRecipes);

    // The local check and the report artifacts bind every arm.
    assert.notEqual(mark('1').status, 0, 'ci.local_check still runs');
    put(path.join(taskDir, 'checked'), '');
    const checked = mark('1');
    assert.equal(checked.status, 0, checked.stderr);
    const unreported = mark('complete', '--mark-last');
    assert.match(unreported.stderr, /missing required artifact: artifacts\/pr-description\.md/);
    put(path.join(taskDir, 'artifacts/pr-description.md'), '# Fix\n');
    put(path.join(taskDir, 'artifacts/learnings.md'), '- Learned.\n');

    const completed = mark('complete', '--mark-last');
    assert.equal(existsSync(path.join(taskDir, 'artifacts/acceptance-status.json')), false);
    if (noRecipes) {
      assert.equal(completed.status, 0, completed.stderr);
      assert.equal(JSON.parse(read('SIGNAL.json')).status, 'complete');
    } else {
      assert.notEqual(completed.status, 0);
      assert.match(completed.stderr, /acceptance-status\.json is missing/);
    }
    const gate = await readGateAcceptance(run);
    assert.equal(Boolean(gate.error || gate.issues.length), !noRecipes, gate.error);

    // The reviewer is told why no recipe proof exists instead of being asked to cite it.
    const reviewer = await acceptanceSections(async () => null, run);
    assert.equal(/intentionally runs without `mm-harness`/.test(reviewer), noRecipes);
    assert.equal(/cite the entry that proves it/.test(reviewer), !noRecipes);

    // A warm fix turn: its brief, then its own checklist under the inherited contract.
    const vars = { ...(await loadSlotVars('demo-ff-1')), remoteRepo: path.dirname(taskDir) };
    const relative = path.basename(taskDir);
    const brief = await expandReviewFixTemplate(vars, relative, run, ISSUES);
    assert.match(brief, noRecipes ? /NO-RECIPE FIX/ : /STANDARD FIX/);
    assert.match(brief, /Wrong value/);
    put(path.join(taskDir, 'REVIEW-FIX.md'), '- [ ] 1. Fix\n');
    await syncTerminalContractForFlowOnSlot(
      vars,
      relative,
      'review-fix',
      undefined,
      undefined,
      'REVIEW-FIX.md',
      [],
      null,
      { templateJustWritten: true },
    );
    const role = contract('inputs/worker-terminal-contract.REVIEW-FIX.json');
    assert.equal(role.acceptance?.require, noRecipes ? false : undefined);
    for (const artifact of role.commands.complete.artifacts)
      put(path.join(taskDir, artifact), '# Fixed\n');
    const fixed = mark('--checklist', 'REVIEW-FIX.md', 'complete', '--mark-last');
    assert.equal(fixed.status === 0, noRecipes, fixed.stderr);
    if (!noRecipes) assert.match(fixed.stderr, /acceptance-status\.json is missing/);
  });
}

test('a pack without the no-recipe fix template uses its standard one', async () => {
  rmSync(path.join(templates, 'review-fix-no-recipes.md'));
  const run = makeRun({ project, slotId: 'demo-ff-1' });
  run.engineState = {
    evalExperiment: {
      experimentId: 'e',
      experimentKey: 'k',
      experimentManifestPath: '/gateway/experiment.json',
      packagePath: '/gateway/package.json',
      candidateStrategyFingerprint: 'f',
      trialId: 't',
      recipeLibraries: { requested: [], resolved: [], harnessLibraries: '' },
    },
  };
  const vars = await loadSlotVars('demo-ff-1');
  assert.match(await expandReviewFixTemplate(vars, 'tasks/x', run, ISSUES), /STANDARD FIX/);
});
