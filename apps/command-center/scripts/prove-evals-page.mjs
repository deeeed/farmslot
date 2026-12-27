// The Evals page end to end on a private gateway: menu entry, Dispatch entry, datasets, the 3-step
// launch and the live matrix, by real clicks and typing on desktop and phone.
// Run: FARMSLOT_CDP_PORT=<port> node --import tsx apps/command-center/scripts/prove-evals-page.mjs
// WORKBENCH_PROOF_OUTPUT keeps screenshots and results.
import assert from 'node:assert/strict';
import path from 'node:path';

import { env, log, open, resize, runProof, temporary } from './lib/sessions-proof-stack.mjs';

const STATE = `const testText=n=>text(id(n));
  return {tab:text(all.find(e=>e.closest?.('.evals-bar')&&e.getAttribute('aria-current')==='page')),
    bars:all.filter(e=>e.classList?.contains('evals-bar')&&shown(e)).length,
    step:text(all.find(e=>e.classList?.contains('step')&&e.getAttribute('aria-current')==='step')),
    matrix:testText('eval-matrix-summary'),cards:ids('eval-dataset-card').length,
    badges:ids('eval-case-badges').map(text),coverage:ids('eval-coverage-status').map(text),
    picked:all.filter(e=>e.type==='checkbox'&&e.checked&&e.closest?.('.pick-list')).length,
    problems:testText('eval-launch-problems'),plan:testText('eval-plan-matrix'),
    status:testText('eval-operation-status'),launch:testText('eval-launch'),
    launchable:id('eval-launch')?.disabled===false,
    trials:ids('eval-live-trial').map(text),rounds:ids('eval-fix-rounds').map(text),
    blind:ids('eval-run-blind').length,scores:all.filter(e=>e.tagName!=='STYLE'&&e.children.length===0&&shown(e)).map(e=>e.textContent).join(' '),
    nav:all.filter(e=>e.tagName==='A'&&(e.getAttribute('href')||'')==='#evals'&&shown(e)).map(text),
    wide:all.filter(e=>shown(e)&&e.closest?.('.evals-page')&&!e.closest('.matrix,.plan-scroll,.table-scroll,.package-table,.launch-table')
      &&e.getBoundingClientRect().right>innerWidth+1).map(e=>e.tagName+'.'+e.className)};`;
const test = (name) => `id('${name}')`;

async function checked({ drive }, name) {
  await drive.shot(name);
  const { wide, bars } = await drive.state();
  assert.deepEqual(wide, [], `${name} stays inside the page`);
  if (!name.includes('dispatch')) assert.equal(bars, 1, `${name} has one header`);
  log(name);
}

async function proveDatasets(context, size) {
  const { drive, runs } = context;
  await open(context, '#evals?view=datasets');
  await drive.reach((s) => s.tab === 'Datasets' && s.cards === 2, 'dataset cards');
  await checked(context, `${size}-datasets`);
  await open(context, `#evals?view=datasets&dataset=${runs.dataset}`);
  const seen = await drive.reach((s) => s.badges.length === 3, 'case rows');
  assert.ok(seen.badges[0].includes('fix-bug') && seen.badges[0].includes('dev'));
  assert.ok(seen.badges[2].includes('holdout') && seen.badges[2].includes('Checked at launch'));
  await checked(context, `${size}-dataset`);
}

/** Launch dataset fills the wizard, a pick survives a reload, and each step says what is planned. */
async function proveLaunch(context, size) {
  const { drive } = context;
  await drive.click(test('eval-launch-dataset'));
  const all = await drive.reach((s) => s.tab === 'Launch' && s.picked === 3, 'every case picked');
  assert.match(all.matrix, /^3 cases × 1 arm = 3 trials/);
  await checked(context, `${size}-launch-1-cases`);
  await drive.click(`all.filter(e=>e.type==='checkbox'&&e.closest?.('.pick-list'))[2]`);
  await drive.reach((s) => s.matrix.startsWith('2 cases × 1 arm = 2 trials'), 'one case dropped');
  const { hash } = await drive.state();
  await open(context, hash);
  await drive.reach((s) => s.picked === 2, 'the pick survives a reload');
  await drive.click(test('eval-step-next'));
  await drive.reach((s) => s.step.includes('Arms'), 'arms');
  await drive.click(test('eval-review-retries-2'));
  await drive.click(test('eval-add-arm'));
  await drive.reach(
    (s) => s.matrix.startsWith('2 cases × 2 arms = 4 trials') && s.matrix.includes('2 fix rounds'),
    'two arms with two fix rounds',
  );
  await drive.click(test('eval-step-launch'));
  await drive.reach((s) => /Two arms are identical/.test(s.problems), 'identical arms are refused');
  await drive.click(test('eval-step-arms'));
  await drive.type("ids('eval-arm-libraries')[1]", 'core, social-ai');
  await drive.read("id('eval-review-rounds').scrollIntoView({block:'center'})");
  await checked(context, `${size}-launch-2-arms`);
  await drive.click(test('eval-step-launch'));
  const plan = await drive.reach((s) => s.launchable, 'launchable plan');
  assert.equal(plan.launch, 'Launch 4 trials');
  assert.match(plan.plan, /up to 2 fix rounds/);
  await checked(context, `${size}-launch-3-budget`);
}

async function proveResults(context, size) {
  const { drive } = context;
  await drive.click(test('evals-tab-results'));
  await drive.reach((s) => s.tab === 'Live & Scorecards', 'results');
  await drive.click(test('evals-results-live'));
  const live = await drive.reach((s) => s.trials.length === 3, 'live trials');
  assert.deepEqual([...live.rounds].sort(), [
    '0/3 fix rounds',
    'Fix round 2/3',
    'Passed after 1/3 fix rounds',
  ]);
  assert.equal(live.blind, 1);
  assert.match(live.scores, /recompute the cart total/);
  await checked(context, `${size}-live`);
  await drive.click(test('evals-results-eval'));
  await drive.reach((s) => /shop-bench/.test(s.scores) && /GPT-5\.5/.test(s.scores), 'scorecards');
  await checked(context, `${size}-scorecards`);
  await open(context, '#evals?view=datasets&evalMode=live');
  await drive.reach((s) => s.trials.length === 3 && s.bars === 1, 'an old live link');
}

async function proveEntries(context, size) {
  const { drive } = context;
  await open(context, '#dispatch');
  await drive.reach(() => true, 'dispatch');
  await drive.click(test('dispatch-open-evals'));
  await drive.reach((s) => s.tab === 'Launch' && s.hash.includes('view=plan'), 'Dispatch opens it');
  await open(context, '#dispatch');
  await drive.click(
    `${test('dispatch-open-evals')}&&all.find(e=>e.classList?.contains('header-title'))`,
  );
  await checked(context, `${size}-dispatch`);
}

async function proveCreate(context) {
  const { drive } = context;
  await open(context, '#evals?view=datasets');
  await drive.click(test('eval-create-dataset'));
  await drive.type(test('eval-dataset-name'), 'Proof set');
  await drive.click(test('eval-dataset-save'));
  await drive.reach((s) => /dataset=/.test(s.hash) && s.scores.includes('Proof set'), 'created');
  await drive.click(test('eval-add-case'));
  await drive.type(test('eval-case-ref'), 'https://github.com/example/shop/pull/77');
  await drive.type(test('eval-case-problem'), 'The badge count is stale');
  await checked(context, 'desktop-add-case');
  await drive.click(test('eval-dataset-save'));
  await drive.reach((s) => s.badges.length === 1 && s.scores.includes('example/shop#77'), 'case');
  log('create');
}

async function prove(context) {
  const { page, call, runs, drive } = context;
  const { runs: rows } = await call('run.list', { view: 'summary' });
  const row = rows.find((run) => run.id === runs.running);
  assert.deepEqual(Object.keys(row.engineState.evalExperiment).sort(), ['display', 'fixRounds']);
  for (const [size, width, height] of [
    ['desktop', 1440, 900],
    ['phone', 390, 844],
  ]) {
    await resize(page, width, height, size === 'phone');
    await proveDatasets(context, size);
    if (size === 'desktop') assert.ok((await drive.state()).nav.length, 'Evals is in the menu');
    await proveLaunch(context, size);
    await proveResults(context, size);
    await proveEntries(context, size);
  }
  await resize(page, 1440, 900, false);
  await proveCreate(context);
  return { checked: ['menu', 'dispatch', 'datasets', 'launch', 'live', 'scorecards', 'create'] };
}

env.FARMSLOT_EVAL_DATASET_ROOT = path.join(temporary, 'bench');
await runProof('apps/command-center/scripts/evals-page-proof-fixture.mts', STATE, prove);
