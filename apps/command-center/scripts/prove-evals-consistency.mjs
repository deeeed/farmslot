// Every `#evals` view names runners alike and opens a trial in the same right panel: scorecard, its
// trials, one run, a comparison and back, and a case's live trial. Real clicks and keys against a
// private gateway, desktop and phone, under both color scheme preferences.
// Run: FARMSLOT_CDP_PORT=<port> node --import tsx apps/command-center/scripts/prove-evals-consistency.mjs
// EVALS_CONSISTENCY_EMPTY=1 proves the guide of a gateway without datasets or trials instead.
// WORKBENCH_PROOF_OUTPUT keeps screenshots and results.
import assert from 'node:assert/strict';
import path from 'node:path';

import { startGithubStub } from './lib/evals-proof-github.mjs';
import {
  env,
  log,
  open,
  reload,
  resize,
  runProof,
  temporary,
} from './lib/sessions-proof-stack.mjs';

const STATE = `const row=e=>e.closest('tr')??e;
  const focus=(()=>{let a=document.activeElement;while(a?.shadowRoot?.activeElement)a=a.shadowRoot.activeElement;return a?.dataset?.rowId??'';})();
  const engines=n=>ids(n).map(e=>[...e.querySelectorAll('runner-model-badge')].filter(b=>shown(b)&&b.shadowRoot?.querySelector('.badge')).map(b=>b.runner+'/'+b.model).join());
  return {guide:ids('evals-guide').length,toggle:id('evals-guide-toggle')?.getAttribute('aria-expanded'),
    scorecards:ids('eval-live-scorecard').map(text),scorecardEngines:engines('eval-live-scorecard'),
    open:ids('eval-scorecard-open').filter(e=>e.getAttribute('aria-expanded')==='true'&&row(e).classList.contains('selected')).map(e=>e.dataset.rowId),
    matrixEngines:engines('eval-live-trial'),caseEngines:engines('eval-case-live-trial'),launchEngines:engines('eval-arm-engine'),
    rollupEngines:engines('eval-bench-harness-model'),archiveEngines:engines('eval-bench-trial-harness'),
    arm:text(id('eval-scorecard-arm')),armTrials:ids('eval-arm-trial-open').map(e=>e.dataset.rowId),armEngines:engines('eval-arm-trial'),
    bar:text(id('eval-compare-bar')),shell:text(id('eval-compare-workbench')),
    detail:text(all.find(e=>e.tagName==='RUN-DETAIL'&&shown(e))),full:ids('eval-open-full').map(e=>e.getAttribute('href')),
    evals:all.some(e=>e.tagName==='EVAL-COCKPIT'&&shown(e)),focus,
    filters:ids('eval-filters').flatMap(e=>[...e.querySelectorAll('select')].map(s=>s.dataset.testid)),
    archiveFilters:ids('eval-part-filters').flatMap(e=>[...e.querySelectorAll('select')].map(s=>s.dataset.testid)),
    wide:all.filter(e=>shown(e)&&e.closest?.('.evals-page')&&!e.closest('.matrix,.table-scroll:not(.live-scorecards),pre,.diff')
      &&e.getBoundingClientRect().right>innerWidth+1).map(e=>e.tagName+'.'+e.className),
    cut:all.filter(e=>shown(e)&&e.matches?.('.table-scroll')&&getComputedStyle(e).overflowX==='visible'
      &&e.firstElementChild.getBoundingClientRect().right>e.getBoundingClientRect().right+1).map(e=>text(e).slice(0,60)),
    sideways:all.filter(e=>shown(e)&&e.matches?.('.eval-scroll,.eval-split-body,.live-scorecards')&&e.scrollWidth>e.clientWidth+1).map(e=>e.className)};`;
const SIZES = [
  ['desktop', 1440, 900],
  ['phone', 390, 844],
];
const test = (name) => `id('${name}')`;
const KNOWN = (engines) => engines.length > 0 && engines.every((engine) => /^\w+\/\S/.test(engine));

async function shot({ drive }, name) {
  await drive.shot(name);
  const { wide, sideways, cut } = await drive.state();
  assert.deepEqual([wide, sideways, cut], [[], [], []], `${name} stays inside the page`);
  log(name);
}
const press = async ({ page }, key, code) => {
  for (const type of ['keyDown', 'keyUp'])
    await page.session.call('Input.dispatchKeyEvent', {
      type,
      key,
      code: key,
      windowsVirtualKeyCode: code,
      ...(key === 'Enter' && type === 'keyDown' ? { text: '\r' } : {}),
    });
};

/** Scorecard, its trials, one run, back, a comparison across arms, back, and closed. */
async function proveScorecard(context, name, phone) {
  const { drive, runs } = context;
  await open(context, '#evals?view=results');
  const list = await drive.reach(
    (s) => s.scorecards.length === 3 && KNOWN(s.scorecardEngines) && KNOWN(s.archiveEngines),
    'scorecards',
  );
  assert.ok(KNOWN(list.rollupEngines));
  assert.ok(list.scorecards.some((row) => /With recipes.*core.*social-ai.*1 active/.test(row)));
  assert.ok(list.scorecards.some((row) => /No recipes.*1 failed.*Unreviewed/.test(row)));
  assert.ok(list.scorecards.some((row) => /1\/1 passed \(100%\) · 1 fix round/.test(row)));
  assert.equal(list.guide, 0, 'the guide starts closed on a gateway in use');
  await shot(context, `${name}-scorecards`);
  // Where the tables stop scrolling in their own pane, and have to fit instead.
  if (!phone) {
    for (const width of [1060, 1100, 1240]) {
      await resize(context.page, width, 900, false);
      await shot(context, `${name}-scorecards-${width}`);
    }
    await resize(context.page, 1440, 900, false);
  }

  const row = "ids('eval-live-scorecard').find(e=>/1 done/.test(text(e)))";
  // By key first, then by a press on the row beside its button.
  await drive.read(`${row}.querySelector('button').focus()`);
  await press(context, 'Enter', 13);
  await drive.reach((s) => s.armTrials.join() === runs.passed, 'Enter opens the arm');
  await press(context, 'Escape', 27);
  const closed = await drive.reach((s) => !s.arm && s.scorecards.length === 3, 'Escape closes it');
  assert.match(closed.focus, /codex/, 'the row has the keyboard back');
  await drive.click(`${row}.querySelectorAll('td')[3]`);
  const arm = await drive.reach((s) => s.armTrials.length === 1 && KNOWN(s.armEngines), 'the arm');
  if (!phone) assert.equal(arm.open.length, 1, 'its row is selected');
  assert.match(arm.arm, /1 trial.*1 done.*1\/1 passed.*Unmetered/);
  await shot(context, `${name}-arm`);
  await reload(context);
  await drive.reach((s) => s.armTrials.join() === runs.passed, 'the arm survives a reload');

  await drive.click(test('eval-arm-trial-open'));
  const run = await drive.reach((s) => /cart total/.test(s.detail), 'the embedded run');
  assert.ok(run.evals && run.hash.startsWith('#evals?'), run.hash);
  assert.deepEqual(run.full, [`#run/${runs.passed}`]);
  await drive.click(test('run-artifacts-toggle'));
  await drive.reach((s) => /panels=/.test(s.hash) && s.evals && s.detail, 'a panel of the run');
  await shot(context, `${name}-arm-run`);
  await drive.click(test('eval-panel-back'));
  const back = await drive.reach((s) => s.armTrials.length === 1 && !s.detail, 'back to the arm');
  assert.equal(back.focus, runs.passed, 'the trial has the keyboard back');

  // The same case in another arm: the first pick is kept while the second arm opens.
  await drive.click(test('eval-compare-pick'));
  await drive.reach((s) => /1 of 3 selected/.test(s.bar), 'one picked');
  // A phone shows the arm in place of the list, so it goes back there for the next arm.
  if (phone) {
    await drive.click(test('eval-split-close'));
    await drive.reach((s) => !s.arm && /1 of 3 selected/.test(s.bar), 'the list keeps the pick');
    await shot(context, `${name}-list-picked`);
  }
  await drive.click(
    "ids('eval-live-scorecard').find(e=>/1 failed/.test(text(e))).querySelectorAll('td')[3]",
  );
  await drive.reach((s) => s.armTrials.join() === runs.failed, 'the other arm');
  await drive.click(test('eval-compare-pick'));
  await drive.reach((s) => /2 of 3 selected/.test(s.bar), 'two picked across arms');
  await shot(context, `${name}-arm-picked`);
  // The list compares them as well, in the arm of the first pick.
  if (phone) {
    await drive.click(test('eval-split-close'));
    await drive.reach((s) => !s.arm && /2 of 3 selected/.test(s.bar), 'both picks in the list');
  }
  await drive.click(test('eval-compare-open'));
  const compared = await drive.reach((s) => s.shell && s.full.length === 2, 'the comparison');
  assert.ok(!/evalMode=live/.test(compared.hash) && /evalScorecardCompare=/.test(compared.hash));
  await shot(context, `${name}-arm-compare`);
  await drive.click(test('eval-panel-back'));
  await drive.reach((s) => s.armTrials.length === 1 && !s.shell, 'back from the comparison');
  await drive.click(test('eval-split-close'));
  const end = await drive.reach((s) => !s.arm && s.scorecards.length === 3, 'closed');
  assert.doesNotMatch(end.hash, /evalScorecard|evalPick|[?&]run=/);
}

async function proveBadges(context, name) {
  const { drive, call, runs } = context;
  await open(context, '#evals?view=results&evalMode=live');
  await drive.reach((s) => s.matrixEngines.length === 3 && KNOWN(s.matrixEngines), 'the matrix');
  await shot(context, `${name}-matrix`);
  await open(context, `#evals?view=plan&dataset=${runs.pinned}&evalStep=arms`);
  await drive.reach((s) => KNOWN(s.launchEngines), 'Launch arms');
  await shot(context, `${name}-launch`);
  const { cases } = await call('eval.dataset.get', { datasetId: runs.dataset });
  const { caseId } = cases.find(({ source }) => source.prNumber === 40348);
  await open(context, `#evals?view=datasets&dataset=${runs.dataset}&evalCase=${caseId}`);
  await drive.reach((s) => s.caseEngines.length === 3 && KNOWN(s.caseEngines), 'the case');
  await drive.click(`all.find(e=>e.dataset?.opensRun==='${runs.passed}')`);
  const run = await drive.reach((s) => /cart total/.test(s.detail), 'its trial in place');
  assert.ok(run.hash.startsWith('#evals?') && run.evals);
  assert.deepEqual(run.full, [`#run/${runs.passed}`]);
  await shot(context, `${name}-case-run`);
  await drive.click(test('eval-panel-back'));
  await drive.reach((s) => s.caseEngines.length === 3 && !s.detail, 'back to the case');
}

/** Archive-only filters stand with the archive, and the bar above still clears them. */
async function proveFilters(context, name) {
  const { drive } = context;
  await open(context, '#evals?view=results&size=small&area=Nowhere');
  const seen = await drive.reach((s) => s.archiveFilters.length === 2, 'archive filters');
  assert.deepEqual(seen.archiveFilters, ['eval-filter-area', 'eval-filter-size']);
  assert.ok(!seen.filters.some((id) => /area|size/.test(id)), seen.filters.join());
  assert.equal(seen.scorecards.length, 3, 'live trials record neither');
  await drive.click(test('eval-clear-filters'));
  await drive.reach((s) => !/[?&](area|size)=/.test(s.hash) && s.archiveEngines.length, 'cleared');
  log(`${name}-filters`);
}

async function prove(context) {
  for (const [size, width, height] of SIZES)
    for (const scheme of ['dark', 'light']) {
      const name = `${size}-${scheme}`;
      await resize(context.page, width, height, size === 'phone');
      await context.page.session.call('Emulation.setEmulatedMedia', {
        features: [{ name: 'prefers-color-scheme', value: scheme }],
      });
      await proveScorecard(context, name, size === 'phone');
      await proveBadges(context, name);
      await proveFilters(context, name);
    }
  return { checked: ['scorecards', 'arm', 'run', 'compare', 'case', 'badges', 'filters'] };
}

async function proveEmpty(context) {
  const { drive, call } = context;
  for (const [size, width, height] of SIZES) {
    await resize(context.page, width, height, size === 'phone');
    await drive.read("localStorage.removeItem('farmslot:evals-guide-dismissed')");
    await open(context, '#evals');
    await drive.reach((s) => s.guide === 1 && s.toggle === 'true', 'the guide of a first run');
    await shot(context, `${size}-empty-guide`);
    await drive.click(test('evals-guide-dismiss'));
    await drive.reach((s) => !s.guide, 'dismissed');
    await reload(context);
    await drive.reach((s) => !s.guide && s.toggle === 'false', 'still dismissed');
    await drive.click(test('evals-guide-toggle'));
    await drive.reach((s) => s.guide === 1, 'open again');
  }
  await drive.read("localStorage.removeItem('farmslot:evals-guide-dismissed')");
  await call('eval.dataset.create', { project: 'demo', label: 'First' });
  await open(context, '#evals?view=datasets');
  await drive.reach((s) => s.evals && !s.guide && s.toggle === 'false', 'closed once one is saved');
  return { checked: ['empty-guide'] };
}

const empty = Boolean(process.env.EVALS_CONSISTENCY_EMPTY);
env.FARMSLOT_GITHUB_API_URL = await startGithubStub();
env.FARMSLOT_PROJECTS_DIR = path.join(temporary, 'projects');
env.FARMSLOT_EVAL_DATASET_ROOT = path.join(temporary, 'bench');
await runProof(
  `apps/command-center/scripts/evals-${empty ? 'empty' : 'page'}-proof-fixture.mts`,
  STATE,
  empty ? proveEmpty : prove,
);
