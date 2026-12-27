// The Evals page end to end on a private gateway: menu entry, Dispatch entry, datasets, the 3-step
// launch and the live matrix, by real clicks and typing on desktop and phone.
// Run: FARMSLOT_CDP_PORT=<port> node --import tsx apps/command-center/scripts/prove-evals-page.mjs
// EVALS_PROOF_ONLY=filters runs only the search, filter and unavailable-archive part.
// WORKBENCH_PROOF_OUTPUT keeps screenshots and results.
import assert from 'node:assert/strict';
import { readFileSync, renameSync } from 'node:fs';
import { createServer } from 'node:http';
import path from 'node:path';

import { env, log, open, resize, runProof, temporary, until } from './lib/sessions-proof-stack.mjs';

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
    baseline:ids('eval-arm-no-recipes').map(e=>[e.getAttribute('aria-pressed'),e.disabled].join()),
    baselineHelp:ids('eval-arm-no-recipes-help').map(text),
    libraries:ids('eval-arm-libraries').map(e=>e.disabled),
    cells:ids('eval-suite-cell').map(text),error:text(all.find(e=>e.classList?.contains('eval-error')&&shown(e))),
    trials:ids('eval-live-trial').map(text),rounds:ids('eval-fix-rounds').map(text),
    match:testText('eval-match-count'),liveScores:ids('eval-live-scorecard').map(text),
    archive:testText('eval-bench-notice'),rollup:ids('eval-bench-rollup').length,
    blind:ids('eval-run-blind').length,scores:all.filter(e=>e.tagName!=='STYLE'&&e.children.length===0&&shown(e)).map(e=>e.textContent).join(' '),
    nav:all.filter(e=>e.tagName==='A'&&(e.getAttribute('href')||'')==='#evals'&&shown(e)).map(text),
    wide:all.filter(e=>shown(e)&&e.closest?.('.evals-page')&&!e.closest('.matrix,.plan-scroll,.table-scroll,.package-table,.launch-table,.reference-table')
      &&e.getBoundingClientRect().right>innerWidth+1).map(e=>e.tagName+'.'+e.className)};`;
const SIZES = [
  ['desktop', 1440, 900],
  ['phone', 390, 844],
];
const setTheme = (page, value) =>
  page.session.call('Emulation.setEmulatedMedia', {
    features: [{ name: 'prefers-color-scheme', value }],
  });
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
  await drive.reach((s) => s.tab === 'Datasets' && s.cards === 5, 'dataset cards');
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

/** Cells read `queued` before they are sent too, so the gateway's own queue says when they are. */
const queued = (call, count) =>
  until(async () => {
    const { items } = await call('dispatch.queue.list', {});
    return items.length === count ? items : null;
  }, `${count} queued cells`);

/** `No recipes` makes an arm its own, survives a reload, reaches the queue, and stops at proof. */
async function proveNoRecipes(context, size) {
  const { drive, call, runs } = context;
  await open(context, `#evals?view=plan&dataset=${runs.pinned}&evalStep=arms`);
  await drive.reach((s) => s.baseline.join() === 'false,false', 'one arm with its libraries');
  await drive.click(test('eval-add-arm'));
  await drive.click("ids('eval-arm-no-recipes')[1]");
  await drive.reach((s) => s.baseline[1] === 'true,false' && s.libraries[1], 'the baseline is on');
  const { hash } = await drive.state();
  await open(context, hash);
  const on = await drive.reach(
    (s) => s.baseline[1] === 'true,false' && s.matrix.startsWith('2 cases'),
    'it survives a reload',
  );
  assert.match(on.baselineHelp[1], /blind capsule/);
  await drive.read("ids('eval-arm-no-recipes')[1].scrollIntoView({block:'center'})");
  await checked(context, `${size}-no-recipes`);
  await drive.click(test('eval-step-launch'));
  const plan = await drive.reach((s) => s.launchable, 'two arms that differ');
  assert.match(plan.plan, /No recipes/);
  if (size === 'desktop') {
    await drive.click(test('eval-launch'));
    const items = await queued(call, 4);
    const sent = items.map(({ evalCell }) => evalCell.trialStartParams);
    const baseline = sent.filter((params) => params.recipeLibraries);
    assert.equal(sent.length, 4);
    assert.deepEqual(
      baseline.map(({ recipeLibraries, isolation }) => [recipeLibraries, isolation]),
      [0, 1].map(() => [[], 'capsule']),
    );
    for (const { id } of items) await call('dispatch.queue.remove', { itemId: id });
  }
  // The arm that is on stays on over a proof case, blocks the launch, and can only be turned off.
  await drive.click(test('eval-step-cases'));
  await drive.click(test(`eval-dataset-choice-${runs.proof}`));
  await drive.click(test('eval-step-launch'));
  await drive.reach((s) => /not available with proof cases/.test(s.problems), 'refused');
  await drive.click(test('eval-step-arms'));
  const proof = await drive.reach((s) => s.baseline.join('|') === 'false,true|true,false', 'proof');
  assert.match(proof.baselineHelp[0], /only output of a proof trial/);
  await drive.click("ids('eval-arm-no-recipes')[1]");
  await drive.reach((s) => s.baseline.join('|') === 'false,true|false,true', 'both off limits');
  await drive.read("ids('eval-arm-no-recipes')[1].scrollIntoView({block:'center'})");
  await checked(context, `${size}-no-recipes-proof`);
}

/** A review case is refused without both commits, launches without recipes and keeps its range. */
async function proveReview(context, size) {
  const { drive, call, runs } = context;
  const [base, head] = size === 'desktop' ? ['6', '7'] : ['8', '9'];
  await open(context, `#evals?view=datasets&dataset=${runs.reviews}`);
  await drive.click(test('eval-add-case'));
  await drive.click(test('eval-task-profile-review'));
  await drive.type(test('eval-case-ref'), 'https://github.com/example/shop/pull/77');
  await drive.type(test('eval-case-problem'), `Check the cart change ${size}`);
  await drive.type(test('eval-review-base'), base.repeat(40));
  await drive.click(test('eval-dataset-save'));
  await drive.reach(
    (s) => /needs headCommit/.test(s.scores),
    'a range without its head is refused',
  );
  await drive.type(test('eval-review-head'), head.repeat(40));
  await drive.read("id('eval-review-head').scrollIntoView({block:'center'})");
  await checked(context, `${size}-review-case`);
  await drive.click(test('eval-dataset-save'));
  await drive.reach((s) => s.badges.at(-1)?.includes('review'), 'the stored review case');

  await open(context, `#evals?view=plan&dataset=${runs.reviews}&evalStep=arms`);
  await drive.type(test('eval-arm-libraries'), 'core');
  await drive.click(test('eval-step-launch'));
  await drive.reach((s) => /not available with review cases/.test(s.problems), 'recipes refused');

  await open(context, `#evals?view=plan&dataset=${runs.reviews}`);
  await drive.click(test('eval-add-cases'));
  await drive.click(test('eval-manual-toggle'));
  await drive.click(test('eval-manual-source-git-ref'));
  await drive.click(
    `ids('eval-task-profile-review').find(e=>e.closest('.manual-entry'))||${test('eval-task-profile-review')}`,
  );
  await drive.type(test('eval-manual-repository'), 'example/shop');
  await drive.type(test('eval-manual-problem'), 'Check the pinned change');
  await drive.type(test('eval-manual-base'), base.repeat(40));
  await drive.click(test('eval-manual-add'));
  await drive.reach((s) => /needs headCommit/.test(s.scores), 'a hand-made range needs its head');
  await drive.type(test('eval-manual-head'), head.repeat(40));
  await checked(context, `${size}-review-manual`);
  await drive.click(test('eval-manual-add'));
  await drive.click("named('BUTTON','Close')");
  await drive.click(test('eval-step-launch'));
  const plan = await drive.reach((s) => s.launchable, 'a launchable review');
  await checked(context, `${size}-review-launch`);
  await drive.click(test('eval-launch'));
  const items = await queued(call, Number(/\d+/.exec(plan.launch)[0]));
  const ranges = items.map(({ evalCell }) => {
    assert.deepEqual(evalCell.trialStartParams.recipeLibraries, []);
    assert.equal(evalCell.trialStartParams.reviewMaxRetries, undefined);
    assert.equal(evalCell.trialStartParams.axes.harness, undefined);
    const { case: stored } = JSON.parse(readFileSync(evalCell.experimentManifestPath, 'utf8'));
    assert.equal(stored.taskProfile, 'review');
    return `${stored.reviewInput.source.baseSha[0]}..${stored.reviewInput.source.headSha[0]}`;
  });
  assert.ok(ranges.filter((range) => range === `${base}..${head}`).length >= 2, ranges.join());
  for (const { id } of items) await call('dispatch.queue.remove', { itemId: id });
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
  await drive.reach((s) => /3 findings in 1 review/.test(s.scores), 'finding counts per arm');
  await checked(context, `${size}-scorecards`);
  await open(context, '#evals?view=results&compare=bench-review-1,bench-review-2');
  await drive.reach(
    (s) => /3 findings · 3 major/.test(s.scores) && /1 finding · 1 major/.test(s.scores),
    'two reviews compared by their findings',
  );
  const arms = await drive.read(
    "return all.filter(e=>e.tagName==='TH').map(e=>e.textContent).join(' ')",
  );
  for (const checklist of ['strict.md', 'quick.md'])
    assert.ok(arms.includes(`high · ${checklist}`), `${checklist} names its review: ${arms}`);
  await checked(context, `${size}-review-comparison`);
  await open(context, '#evals?view=datasets&evalMode=live');
  await drive.reach((s) => s.trials.length === 3 && s.bars === 1, 'an old live link');
  await drive.click(test('evals-results-eval'));
  await drive.reach(
    (s) => s.tab === 'Live & Scorecards' && /shop-bench/.test(s.scores),
    'its scorecards',
  );
}

/** Picks a list option by typing its name into the focused list, as a keyboard user does. */
async function pick({ page, drive }, testId, name) {
  await drive.read(`${test(testId)}.focus()`);
  for (const text of name)
    await page.session.call('Input.dispatchKeyEvent', { type: 'char', text, key: text });
}

/** Search and filters narrow every list, live in the link, and say how to get the rows back. */
async function proveFilters(context, size) {
  const { drive } = context;
  await open(context, '#evals?view=results&evalMode=live');
  await drive.reach((s) => s.trials.length === 3 && !s.match, 'every live trial');
  await drive.type(test('eval-search'), 'codex 40348');
  await drive.reach((s) => s.trials.length === 2 && s.match.startsWith('2 of 3 trials'), 'search');
  await pick(context, 'eval-filter-evalStatus', 'Done');
  const done = await drive.reach((s) => s.trials.length === 1, 'search and status');
  assert.match(done.hash, /q=codex\+40348/);
  await open(context, done.hash);
  await drive.reach((s) => s.trials.length === 1, 'the filters survive a reload');
  await checked(context, `${size}-live-filtered`);
  await pick(context, 'eval-filter-evalArm', 'No');
  await drive.reach((s) => !s.trials.length && /No trials match/.test(s.match), 'no match');
  await checked(context, `${size}-live-no-match`);
  await drive.click(test('eval-clear-filters'));
  await drive.reach((s) => s.trials.length === 3 && !s.match, 'cleared');

  await open(context, '#evals?view=datasets');
  await drive.type(test('eval-search'), 'checkout');
  await drive.reach((s) => s.cards === 1 && s.match.startsWith('1 of 5'), 'dataset search');
  await checked(context, `${size}-datasets-filtered`);
  await drive.click(`all.find(e=>e.classList?.contains('case')&&shown(e))`);
  await drive.reach((s) => s.badges.length === 3 && !s.match, 'an opened dataset starts whole');
  await pick(context, 'eval-filter-evalProfile', 'dev');
  await drive.reach((s) => s.badges.length === 1 && s.badges[0].includes('holdout'), 'profile');
  await checked(context, `${size}-cases-filtered`);
}

/** Scorecards of live trials do not depend on the imported archive, readable or not. */
async function proveArchiveUnavailable(context, size) {
  const { drive, call } = context;
  const root = env.FARMSLOT_EVAL_DATASET_ROOT;
  renameSync(root, `${root}-away`);
  try {
    await assert.rejects(call('eval.bench.get', {}), { code: 'BENCHMARK_SOURCE_UNREADABLE' });
    // This browser read the archive before, so it keeps those records under the notice.
    await open(context, '#evals?view=results');
    await drive.click("named('BUTTON','Refresh')");
    await drive.reach(
      (s) => /unavailable on this gateway/.test(s.archive) && s.rollup && s.liveScores.length === 3,
      'held records under the notice',
    );
    await checked(context, `${size}-scorecards-held`);
  } finally {
    renameSync(`${root}-away`, root);
  }
}

/** A browser that never read the archive shows the live scorecards and the notice, not an error. */
async function proveArchiveNeverRead(context) {
  const root = env.FARMSLOT_EVAL_DATASET_ROOT;
  renameSync(root, `${root}-away`);
  try {
    const fresh = { ...context, ...(await context.signIn(context.token)) };
    for (const [size, width, height] of SIZES)
      for (const theme of ['dark', 'light']) {
        const { drive, page } = fresh;
        await resize(page, width, height, size === 'phone');
        await setTheme(page, theme);
        await open(fresh, '#evals?view=results');
        const seen = await drive.reach(
          (s) => /unavailable on this gateway/.test(s.archive) && s.liveScores.length === 3,
          'live scorecards beside the notice',
        );
        assert.ok(seen.liveScores.some((row) => /1\/1 passed review \(100%\)/.test(row)));
        assert.equal(seen.rollup, 0);
        await checked(fresh, `${size}-${theme}-scorecards-unavailable`);
        await drive.type(test('eval-search'), 'opus');
        await drive.reach((s) => s.liveScores.length === 1, 'live scorecards stay searchable');
        await checked(fresh, `${size}-${theme}-scorecards-unavailable-search`);
      }
  } finally {
    renameSync(`${root}-away`, root);
  }
}

async function proveListControls(context, size) {
  for (const theme of ['dark', 'light']) {
    await setTheme(context.page, theme);
    await proveFilters(context, `${size}-${theme}`);
    await proveArchiveUnavailable(context, `${size}-${theme}`);
  }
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

/** Submits a mixed plan with a ref pinned by hand, then reads what reached the dispatch queue. */
async function proveSubmit(context) {
  const { drive, call, runs } = context;
  const base = '3'.repeat(40);
  await open(context, `#evals?view=plan&dataset=${runs.pinned}`);
  await drive.reach((s) => s.picked === 2, 'both pinned cases');
  await drive.click(test('eval-add-cases'));
  await drive.click(test('eval-manual-toggle'));
  await drive.click(test('eval-manual-source-git-ref'));
  await drive.type(test('eval-manual-problem'), 'Keep the basket after signing in');
  await drive.click(test('eval-manual-add'));
  await drive.reach((s) => /full base commit/.test(s.scores), 'a ref without its base is refused');
  await drive.type(test('eval-manual-base'), base);
  await checked(context, 'desktop-pinned-ref');
  await drive.click(test('eval-manual-add'));
  await drive.reach((s) => s.matrix.startsWith('3 cases × 1 arm = 3 trials'), 'three cases');
  await drive.click("named('BUTTON','Close')");
  await drive.click(test('eval-step-launch'));
  await drive.reach((s) => s.launch === 'Launch 3 trials' && s.launchable, 'launchable');
  await drive.click(test('eval-launch'));
  await drive.reach((s) => s.cells.join() === 'queued,queued,queued', 'three queued cells', 60_000);
  await checked(context, 'desktop-launched');
  const items = await queued(call, 3);
  const cells = items.filter((item) => item.queueKind === 'eval-cell').map((item) => item.evalCell);
  const sent = cells.map(
    ({ trialStartParams: { variant, axes, label }, experimentManifestPath }) => {
      const { source, taskProfile } = JSON.parse(readFileSync(experimentManifestPath, 'utf8')).case;
      assert.ok(variant.startsWith(`${taskProfile}-`), `${variant} names its case's profile`);
      assert.equal(axes.prompt.name, taskProfile);
      assert.match(label, taskProfile === 'dev' ? /^Dev replay/ : /^Bugfix replay/);
      return `${taskProfile} ${source.kind} ${source.baseSha}`;
    },
  );
  assert.deepEqual(sent.sort(), [
    `dev git-ref ${'2'.repeat(40)}`,
    `fix-bug git-ref ${'1'.repeat(40)}`,
    `fix-bug git-ref ${base}`,
  ]);
  assert.equal(new Set(cells.map((cell) => cell.trialId)).size, 3);
  // Another dataset is another suite: the launched one no longer stands where its plan goes.
  await drive.click(test('eval-step-cases'));
  await drive.click(test(`eval-dataset-choice-${runs.dataset}`));
  await drive.reach((s) => s.picked === 3, 'the other dataset');
  await drive.click(test(`eval-dataset-choice-${runs.dataset}`));
  await drive.click(test('eval-step-launch'));
  const next = await drive.reach((s) => /^Launch \d+ trials/.test(s.launch), 'a new plan');
  assert.deepEqual(next.cells, []);
  assert.equal(next.launch, 'Launch 4 trials', 'the same dataset again keeps its cases');
  log('submit');
}

async function prove(context) {
  const { page, call, runs, drive } = context;
  const { runs: rows } = await call('run.list', { view: 'summary' });
  const row = rows.find((run) => run.id === runs.running);
  assert.deepEqual(Object.keys(row.engineState.evalExperiment).sort(), ['display', 'fixRounds']);
  for (const [size, width, height] of SIZES) {
    await resize(page, width, height, size === 'phone');
    if (process.env.EVALS_PROOF_ONLY === 'filters') {
      await proveListControls(context, size);
      continue;
    }
    await proveDatasets(context, size);
    if (size === 'desktop') assert.ok((await drive.state()).nav.length, 'Evals is in the menu');
    await proveLaunch(context, size);
    await proveNoRecipes(context, size);
    await proveReview(context, size);
    await proveResults(context, size);
    await proveListControls(context, size);
    await proveEntries(context, size);
  }
  await proveArchiveNeverRead(context);
  if (process.env.EVALS_PROOF_ONLY === 'filters')
    return { checked: ['filters', 'archive-unavailable'] };
  await resize(page, 1440, 900, false);
  await proveCreate(context);
  await proveSubmit(context);
  return {
    checked: [
      'menu',
      'dispatch',
      'datasets',
      'launch',
      'no-recipes',
      'review',
      'live',
      'scorecards',
      'filters',
      'archive-unavailable',
      'create',
      'submit',
    ],
  };
}

/** The commits of a review case, answered here so its launch never reads GitHub. */
const github = createServer(({ url, headers }, response) => {
  const commit = /\/git\/commits\/([0-9a-f]{40})$/.exec(url)?.[1];
  const base = /\/compare\/([0-9a-f]{40})\.\.\.[0-9a-f]{40}$/.exec(url)?.[1];
  const diff =
    'diff --git a/cart.ts b/cart.ts\n--- a/cart.ts\n+++ b/cart.ts\n@@ -1 +1 @@\n-old\n+new\n';
  const pull = {
    number: 77,
    title: 'fix: cart total',
    merged: true,
    merged_at: '2026-01-01T00:00:00Z',
    merge_commit_sha: 'b'.repeat(40),
    base: { ref: 'main', sha: 'a'.repeat(40) },
    head: { ref: 'fix/cart', sha: 'b'.repeat(40) },
  };
  const files = [{ filename: 'cart.ts', status: 'modified', additions: 1, deletions: 1 }];
  const body = commit
    ? { sha: commit, tree: { sha: commit }, parents: [{ sha: 'a'.repeat(40) }] }
    : base
      ? { merge_base_commit: { sha: base } }
      : { '/repos/example/shop/pulls/77': pull, '/repos/example/shop/pulls/77/files': files }[
          url.split('?')[0]
        ];
  if (base && headers.accept?.includes('diff')) return response.end(diff);
  response.writeHead(body ? 200 : 404, { 'content-type': 'application/json' });
  response.end(JSON.stringify(body ?? { message: 'Not Found' }));
});
await new Promise((resolve) => github.listen(0, '127.0.0.1', resolve));
github.unref();
env.FARMSLOT_GITHUB_API_URL = `http://127.0.0.1:${github.address().port}`;

env.FARMSLOT_PROJECTS_DIR = path.join(temporary, 'projects');
env.FARMSLOT_EVAL_DATASET_ROOT = path.join(temporary, 'bench');
await runProof('apps/command-center/scripts/evals-page-proof-fixture.mts', STATE, prove);
