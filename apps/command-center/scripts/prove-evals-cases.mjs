// The Cases list of `#evals` and the skipped LLM judge: a case stored in two datasets shows once
// with both, counts the trials of both and opens them in place; empty and superseded datasets hide
// and come back; and a suite without a judge reaches the queue as `review: false`. Real clicks and
// keys against a private gateway, desktop and phone, under both color scheme preferences.
// Run: FARMSLOT_CDP_PORT=<port> node --import tsx apps/command-center/scripts/prove-evals-cases.mjs
// EVALS_CASES_SCHEME=light|dark runs one scheme. WORKBENCH_PROOF_OUTPUT keeps screenshots.
import assert from 'node:assert/strict';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import {
  env,
  log,
  open,
  reload,
  resize,
  runProof,
  temporary,
  until,
} from './lib/sessions-proof-stack.mjs';

const STATE = `return {
    cards:ids('eval-dataset-card').map(text),profiles:ids('eval-dataset-profiles').map(text),
    counts:ids('eval-live-count').map(text),
    unique:ids('eval-unique-case').map(text),chips:ids('eval-unique-case').map(e=>[...e.querySelectorAll('[data-testid=eval-case-dataset]')].map(text)),
    selected:ids('eval-unique-case').filter(e=>e.classList.contains('selected')).length,
    hidden:text(id('eval-hidden-count')),hiding:id('eval-hide-stale')?.getAttribute('aria-pressed'),
    detail:text(id('eval-case-live-trials')),trials:ids('eval-case-live-trial').map(e=>e.dataset.rowId),
    recipes:ids('eval-recipe-arm').length,engines:ids('eval-run-engine').length,
    run:all.some(e=>e.tagName==='RUN-DETAIL'&&shown(e)),
    skip:id('eval-skip-judge')?.checked,help:text(id('eval-review-help')),
    rounds:[...(id('eval-review-rounds')?.querySelectorAll('.choice-button')??[])].map(e=>e.disabled),
    summary:text(id('eval-matrix-summary')),matrix:text(id('eval-plan-matrix')),
    launchable:id('eval-launch')?.disabled===false,
    wide:all.filter(e=>shown(e)&&e.closest?.('.evals-page')&&!e.closest('.matrix,.table-scroll,.plan-scroll,pre,.diff')
      &&e.getBoundingClientRect().right>innerWidth+1).map(e=>e.tagName+'.'+e.className),
    sideways:all.filter(e=>shown(e)&&e.matches?.('.eval-scroll,.eval-split-body')&&e.scrollWidth>e.clientWidth+1).map(e=>e.className)};`;
const SIZES = [
  ['desktop', 1440, 900],
  ['phone', 390, 844],
];
const test = (name) => `id('${name}')`;
const choice = (name) => `named('BUTTON','${name}')`;

async function shot({ drive }, name) {
  await drive.shot(name);
  const { wide, sideways } = await drive.state();
  assert.deepEqual([wide, sideways], [[], []], `${name} stays inside the page`);
  log(name);
}

/** Picks an option of a closed list by typing its name. */
async function pick({ drive, page }, name, letters) {
  // A closed list joins keys typed within a second of each other into one name.
  await delay(1100);
  await drive.read(`id('${name}').focus()`);
  for (const text of letters)
    await page.session.call('Input.dispatchKeyEvent', { type: 'char', text, key: text });
}

async function proveDatasets(context, name) {
  const { drive } = context;
  await open(context, '#evals?view=datasets');
  const all = await drive.reach(
    (s) =>
      s.cards.length === 5 && s.counts.filter((count) => /^1 live trial/.test(count)).length === 2,
    'every dataset',
  );
  assert.equal(all.counts.filter((count) => count === '0 trials').length, 3);
  assert.ok(all.profiles.includes('dev fix-bug') || all.profiles.includes('devfix-bug'));
  assert.equal(all.cards.filter((card) => /superseded/.test(card)).length, 1);
  await shot(context, `${name}-datasets`);
  await pick(context, 'eval-filter-evalCoverage', 'U');
  await drive.reach((s) => s.cards.length === 3 && /evalCoverage=none/.test(s.hash), 'unrun');
  await pick(context, 'eval-filter-evalCoverage', 'H');
  await drive.reach((s) => s.cards.length === 2 && /evalCoverage=with/.test(s.hash), 'run');
  await drive.click(test('eval-clear-filters'));
  await drive.reach((s) => s.cards.length === 5, 'filters cleared');
  await drive.click(test('eval-hide-stale'));
  await drive.reach((s) => s.cards.length === 2 && /^3 hidden/.test(s.hidden), 'hidden');
  await reload(context);
  await drive.reach((s) => s.cards.length === 2 && s.hiding === 'true', 'the link keeps it');
  await shot(context, `${name}-datasets-hidden`);
  await drive.click(test('eval-hidden-count'));
  await drive.reach((s) => s.cards.length === 5 && !s.hidden, 'one press shows them');
}

async function proveCases(context, name, phone) {
  const { drive, page, runs } = context;
  // The cases come with the dataset list, so neither they nor a detail read anything else.
  const sent = [];
  await page.session.call('Network.enable');
  const stop = page.session.on('Network.webSocketFrameSent', ({ response }) => {
    if (!response.payloadData.startsWith('{')) return;
    const { method } = JSON.parse(response.payloadData);
    if (/^eval\./.test(method)) sent.push(method);
  });
  await drive.click(choice('Cases'));
  const all = await drive.reach(
    (s) => s.unique.length === 3 && /evalList=cases/.test(s.hash) && /2 live/.test(s.unique[0]),
    'five stored entries as three cases, the most run first',
  );
  assert.match(all.unique[0], /Cart total.*example\/shop#101.*fix-bug.*demo.*2 live trials/);
  assert.deepEqual(all.chips[0].sort(), ['Checkout regressions', 'Team library']);
  const badge = all.unique.findIndex((card) => /Badge count/.test(card));
  assert.match(all.unique[badge], /0 trials/);
  assert.deepEqual(all.chips[badge], ['Smoke set v2', 'Smoke set'], 'the newer version first');
  await shot(context, `${name}-cases`);
  await pick(context, 'eval-filter-evalCoverage', 'U');
  await drive.reach((s) => s.unique.length === 2, 'unrun cases');
  await shot(context, `${name}-cases-unrun`);
  await pick(context, 'eval-filter-evalCoverage', 'H');
  await drive.reach((s) => s.unique.length === 1, 'cases with trials');
  await reload(context);
  await drive.reach((s) => s.unique.length === 1 && s.chips[0].length === 2, 'after a reload');

  await drive.click("id('eval-unique-case').querySelector('.case')");
  const detail = await drive.reach(
    (s) => s.trials.length === 2 && s.recipes === 2 && s.engines === 2,
    'trials of both datasets with their badges',
  );
  assert.deepEqual([...detail.trials].sort(), [runs.first, runs.second].sort());
  if (!phone) assert.equal(detail.selected, 1);
  await shot(context, `${name}-case`);
  stop();
  assert.deepEqual([...new Set(sent)], ['eval.dataset.list'], 'one read, at the reload');
  await drive.click(test('eval-live-open'));
  const run = await drive.reach((s) => s.run && s.hash.startsWith('#evals?'), 'the run in place');
  if (!phone) assert.equal(run.unique.length, 1, 'beside the list');
  await shot(context, `${name}-case-run`);
  await drive.click(test('eval-panel-back'));
  await drive.reach((s) => s.trials.length === 2 && !s.run, 'back to the case');
  await drive.click(test('eval-case-back'));
  await drive.reach(
    (s) => s.unique.length === 1 && !s.trials.length && /evalCoverage=with/.test(s.hash),
    'back to the filtered list',
  );
  await drive.click("ids('eval-case-dataset').find(e=>e.dataset.datasetId==='" + runs.team + "')");
  await drive.reach(
    (s) => s.hash.includes(`dataset=${runs.team}`) && !/evalList|evalCoverage/.test(s.hash),
    'a chip opens its dataset',
  );
}

async function proveJudge(context, name, phone) {
  const { drive, call } = context;
  await open(context, '#evals?view=datasets&evalList=cases');
  await drive.reach((s) => s.unique.length === 3, 'the cases');
  await drive.click(
    "ids('eval-unique-case').find(e=>/Badge count/.test(text(e))).querySelector('[data-testid=eval-launch-unique-case]')",
  );
  await drive.reach((s) => /^1 case/.test(s.summary), 'one case to launch');
  await drive.click(test('eval-step-arms'));
  await drive.reach((s) => s.skip === false && s.rounds.length === 6, 'the review choice');
  await drive.click("id('eval-review-rounds').querySelectorAll('.choice-button')[2]");
  await drive.reach((s) => /evalRetries=2/.test(s.hash), 'two rounds');
  await drive.click(test('eval-skip-judge'));
  const off = await drive.reach((s) => s.skip && s.rounds.every(Boolean), 'no judge, no rounds');
  assert.ok(/evalJudge=off/.test(off.hash) && !/evalRetries/.test(off.hash), off.hash);
  assert.match(off.help, /need a judge/);
  assert.match(off.summary, /Unjudged \(no LLM judge\)/);
  await shot(context, `${name}-skip-judge`);
  await reload(context);
  await drive.reach((s) => s.skip && /Unjudged/.test(s.summary), 'after a reload');
  await drive.click(test('eval-step-launch'));
  const plan = await drive.reach((s) => s.launchable, 'a launchable plan');
  assert.match(plan.matrix, /Unjudged \(no LLM judge\).*1 trial · Unjudged \(no LLM judge\)/);
  await shot(context, `${name}-skip-judge-plan`);
  if (phone) return;
  await drive.click(test('eval-launch'));
  const [item] = await until(async () => {
    const { items } = await call('dispatch.queue.list', {});
    return items.length ? items : null;
  }, 'the queued trial');
  const { review, reviewMaxRetries, axes, ...sent } = item.evalCell.trialStartParams;
  assert.deepEqual([review, reviewMaxRetries], [false, 0]);
  assert.deepEqual(axes.review, { name: 'unjudged', version: 'no-llm-judge' });
  assert.ok(!('reviewRunner' in sent) && !('reviewModel' in sent));
  await call('dispatch.queue.remove', { itemId: item.id });
}

const only = process.env.EVALS_CASES_SCHEME;
async function prove(context) {
  for (const [size, width, height] of SIZES)
    for (const scheme of ['dark', 'light'].filter((it) => !only || it === only)) {
      const name = `${size}-${scheme}`;
      const phone = size === 'phone';
      await resize(context.page, width, height, phone);
      await context.page.session.call('Emulation.setEmulatedMedia', {
        features: [{ name: 'prefers-color-scheme', value: scheme }],
      });
      await proveDatasets(context, name);
      await proveCases(context, name, phone);
      await proveJudge(context, name, phone);
    }
  return { checked: ['datasets', 'cases', 'judge'] };
}

env.FARMSLOT_PROJECTS_DIR = path.join(temporary, 'projects');
env.FARMSLOT_EVAL_DATASET_ROOT = path.join(temporary, 'bench');
await runProof('apps/command-center/scripts/evals-cases-proof-fixture.mts', STATE, prove);
