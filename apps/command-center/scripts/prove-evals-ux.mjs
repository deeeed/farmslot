// Sticky filters and headers, live trial counts, the guide and the import from past runs on
// `#evals`, by real clicks, typing and wheel turns against a private gateway, desktop and phone.
// Run: FARMSLOT_CDP_PORT=<port> node --import tsx apps/command-center/scripts/prove-evals-ux.mjs
// EVALS_UX_ONLY=reads, guide, sticky, counts, import, snapshots or offline runs one part. WORKBENCH_PROOF_OUTPUT keeps screenshots and results.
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
  stopGateway,
  temporary,
  until,
} from './lib/sessions-proof-stack.mjs';

const STATE = `const testText=n=>text(id(n));
  return {tab:text(all.find(e=>e.closest?.('.evals-bar nav')&&e.getAttribute('aria-current')==='page')),
    guide:ids('evals-guide').length,guideToggle:id('evals-guide-toggle')?.getAttribute('aria-expanded'),
    cards:ids('eval-dataset-card').length,counts:ids('eval-live-count').map(text),
    caseRows:ids('eval-case-row').map(e=>text(e.querySelector('[data-testid=eval-live-count]'))),
    caseTrials:ids('eval-case-live-trial').map(text),trials:ids('eval-live-trial').map(text),
    scope:testText('eval-trial-scope'),match:testText('eval-match-count'),
    detail:all.some(e=>e.tagName==='RUN-DETAIL'&&shown(e)),
    targets:ids('eval-import-target').map(text),problems:ids('eval-import-problem').map(text),
    savedBadges:ids('eval-import-saved').map(text),outcome:testText('eval-import-outcome'),
    hint:testText('eval-import-hint'),save:testText('eval-import-save'),
    saveOff:id('eval-import-save')?.disabled,
    options:[...(id('eval-import-dataset')?.options??[])].map(e=>e.textContent.replace(/\\s+/g,' ').trim()),
    wide:all.filter(e=>shown(e)&&e.closest?.('.evals-page,.eval-scroll')
      &&!e.closest('.matrix:not(.flat),.table-scroll')&&e.getBoundingClientRect().right>innerWidth+1)
      .map(e=>e.tagName+'.'+e.className),
    sideways:all.filter(e=>shown(e)&&e.matches?.('.eval-scroll')&&e.scrollWidth>e.clientWidth+1).length};`;
const SIZES = [
  ['desktop', 1440, 900],
  ['phone', 390, 844],
];
const test = (name) => `id('${name}')`;
/** The open panel comes after the list, which has the same filters. */
const last = (name) => `ids('${name}').at(-1)`;
const COUNTS = '4 live trials →';
const COUNTED = (count) => /live trials?( →)?$/.test(count);
const CHECKOUT_CARD = `ids('eval-dataset-card').find(e=>text(e.querySelector('.case'))==='Checkout regressions')`;

async function checked({ drive }, name) {
  await drive.shot(name);
  const { wide, sideways } = await drive.state();
  assert.deepEqual([wide, sideways], [[], 0], `${name} stays inside the page`);
  log(name);
}

/** Where the last list's bar and table header stand against that list. */
const sticky = (drive) =>
  drive.read(`const list=all.filter(e=>e.matches?.('.eval-scroll')&&shown(e)).at(-1);
    const box=e=>e?.getBoundingClientRect();
    const bar=list?.querySelector('.eval-sticky');
    if(!bar)return {room:0};
    const top=box(list).top;
    const table=[...list.querySelectorAll('table')].at(-1),head=table?.querySelector('thead th');
    const x=head&&box(head).left+20,y=head&&box(head).top+box(head).height/2;
    return {scroll:list.scrollTop,room:list.scrollHeight-list.clientHeight,view:list.clientHeight,
      bar:box(bar).top-top,barHeight:box(bar).height,
      head:head?box(head).top-box(bar).bottom:null,headCovered:head?hit(x,y,head):null,
      pane:table?box(table.parentElement).top-box(bar).bottom:null,
      table:table?box(table).top-top:null};`);

/** Turns the wheel over the last list until \`check\` holds. */
async function wheel({ drive, page }, check, label) {
  return until(async () => {
    const seen = await sticky(drive);
    if (check(seen)) return seen;
    const at =
      await drive.read(`const list=all.filter(e=>e.matches?.('.eval-scroll')&&shown(e)).at(-1);
      const b=list.getBoundingClientRect();return {x:b.left+b.width/2,y:b.top+b.height*0.8};`);
    await page.session.call('Input.dispatchMouseEvent', {
      type: 'mouseWheel',
      ...at,
      deltaX: 0,
      deltaY: 160,
    });
    return null;
  }, label);
}

/** A press where the element stands: the driver's own click would first scroll a stuck bar away. */
async function press({ drive, page }, find) {
  const at = await drive.read(
    `const b=${find}.getBoundingClientRect();return {x:b.left+b.width/2,y:b.top+b.height/2};`,
  );
  for (const type of ['mousePressed', 'mouseReleased'])
    await page.session.call('Input.dispatchMouseEvent', {
      type,
      ...at,
      button: 'left',
      clickCount: 1,
    });
}

async function proveSticky(context, size) {
  const { drive, runs } = context;
  const lists = [
    ['datasets', '#evals?view=datasets', false],
    ['cases', `#evals?view=datasets&dataset=${runs.dataset}`, true],
    ['live', '#evals?view=results&evalMode=live', false],
    ['scorecards', '#evals?view=results', true],
    ['import', '#evals?view=datasets&panel=import', true],
  ];
  // Read once and dismissed, as it is for anyone past their first visit.
  await open(context, '#evals?view=datasets');
  const first = await drive.reach((s) => s.cards >= 21 && s.guideToggle, 'the page');
  if (first.guide) await drive.click(test('evals-guide-dismiss'));
  for (const [name, route, table] of lists) {
    await open(context, route);
    await until(async () => (await drive.read("return ids('eval-sticky').length")) > 0, name);
    await until(async () => (await sticky(drive)).room > 240, `${name} is long enough to scroll`);
    // Far enough that the table's own top has gone under the bar, where only sticky keeps it.
    const seen = await wheel(
      context,
      (s) =>
        s.scroll > Math.min(500, s.room * 0.8) &&
        Math.abs(s.bar) <= 1 &&
        (!table || s.table < s.barHeight + 1),
      `${name} scrolls under its bar`,
    );
    // A table too wide for the list scrolls in its own pane, whose top then holds the header.
    if (table) {
      assert.ok(
        Math.abs(seen.head - Math.max(0, seen.pane)) <= 1.5,
        `${size} ${name} header is right below the bar: ${JSON.stringify(seen)}`,
      );
      assert.equal(seen.headCovered, '', `${size} ${name} header is not covered`);
    }
    assert.ok(
      seen.barHeight < seen.view / 2,
      `${size} ${name} bar leaves half the list: ${JSON.stringify(seen)}`,
    );
    await checked(context, `${size}-sticky-${name}`);

    const toggle = last('eval-filters-toggle');
    await press(context, toggle);
    const folded = await until(async () => {
      const next = await sticky(drive);
      return next.barHeight < seen.barHeight - 5 ? next : null;
    }, `${name} folds`);
    assert.ok(Math.abs(folded.bar) <= 1, `${name} folded bar stays at the top`);
    const { hash } = await drive.state();
    assert.match(hash, /folds=evalFilters/);
    await open(context, hash);
    await until(
      async () => (await drive.read(`return ${toggle}?.getAttribute('aria-expanded')`)) === 'false',
      `${name} stays folded after a reload`,
    );
    await drive.click(toggle);
    await until(
      async () => (await drive.read(`return ${toggle}?.getAttribute('aria-expanded')`)) === 'true',
      `${name} opens again`,
    );
    log(`${size}-fold-${name}`);
  }
}

/** Every dataset is counted from one list that brings the cases, never from a read of each. */
async function proveReads(context, size) {
  const { drive, page } = context;
  const sent = [];
  await page.session.call('Network.enable');
  const stop = page.session.on('Network.webSocketFrameSent', ({ response }) => {
    if (!response.payloadData.startsWith('{')) return;
    const { method, params } = JSON.parse(response.payloadData);
    if (/^eval\.dataset\./.test(method)) sent.push([method, params]);
  });
  await open(context, '#evals?view=datasets');
  const { cards } = await drive.reach(
    (s) => s.cards >= 21 && s.counts.length === s.cards && s.counts.every(COUNTED),
    'every dataset counted',
  );
  // Reads of single datasets would start as soon as the list is shown.
  await delay(500);
  assert.deepEqual(sent, [['eval.dataset.list', { includeCases: true }]]);
  sent.length = 0;
  await drive.click(CHECKOUT_CARD + ".querySelector('.case')");
  await drive.reach((s) => s.caseRows.length === 25, 'the open dataset');
  await until(() => sent.length, 'its own read');
  await delay(500);
  assert.deepEqual(
    sent.map(([method]) => method),
    ['eval.dataset.get'],
    'an open dataset is still read on its own',
  );
  sent.length = 0;
  await drive.click("all.filter(e=>e.tagName==='BUTTON'&&text(e)==='Refresh'&&shown(e)).at(-1)");
  await until(() => sent.length >= 2, 'a refresh');
  await delay(500);
  assert.deepEqual(sent.map(([method]) => method).sort(), [
    'eval.dataset.get',
    'eval.dataset.list',
  ]);
  stop();
  await page.session.call('Network.disable');
  log(`${size}-reads`, `${cards} datasets, 1 eval.dataset.list, 0 eval.dataset.get`);
}

/** The live trials of these stored cases: one, three and none. */
const SHARED_CASES = ['Checkout case 101', 'Checkout case 100', 'Checkout case 102'];

/**
 * The list and an open dataset's own read are two snapshots, and every view takes the newer one.
 * Runs after the parts that count datasets, because it adds some.
 */
async function proveSnapshots(context, size) {
  const { drive, call, runs } = context;
  const { cases } = await call('eval.dataset.get', { datasetId: runs.dataset });
  const [one, three, none] = SHARED_CASES.map(
    (label) => cases.find((entry) => entry.label === label).caseId,
  );
  const make = async (label) =>
    (await call('eval.dataset.create', { project: 'demo', label, caseIds: [one] })).dataset
      .datasetId;
  const add = (datasetId, caseId) =>
    call('eval.dataset.case.upsert', { datasetId, case: { caseId } });
  const shared = await make(`Shared ${size}`);
  const card = (label) =>
    `ids('eval-dataset-card').find(e=>text(e.querySelector('.case'))==='${label} ${size}')`;
  const count = (label) => `${card(label)}?.querySelector('[data-testid=eval-live-count]')`;
  const picked = async (amount, label) => {
    await drive.reach((s) => s.tab === 'Launch', label);
    await until(
      async () =>
        (await drive.read(
          "return all.filter(e=>e.type==='checkbox'&&e.checked&&e.closest?.('.pick-list')).length",
        )) === amount,
      label,
    );
  };

  await open(context, '#evals?view=datasets');
  await until(
    async () => (await drive.read(`return text(${count('Shared')})`)) === '1 live trial →',
    'the listed count',
  );
  // Another client saves a case after the list was read.
  await add(shared, three);
  await drive.click(`${card('Shared')}.querySelector('.case')`);
  await drive.reach(
    (s) => [...s.caseRows].sort().join() === '1 live trial →,3 live trials →',
    'an opened dataset counts the case its own read brought',
  );
  await drive.click("ids('eval-launch-dataset').at(-1)");
  await picked(2, 'both cases in the plan');

  // Launch keeps its read of the dataset while the Datasets tab reads the list again.
  await drive.click(test('evals-tab-datasets'));
  await drive.reach((s) => s.tab === 'Datasets' && s.caseRows.length === 2, 'back to it');
  await add(shared, none);
  await drive.click("all.filter(e=>e.tagName==='BUTTON'&&text(e)==='Refresh'&&shown(e)).at(-1)");
  await drive.reach((s) => s.caseRows.length === 3, 'the case added since');
  await drive.click("ids('eval-launch-dataset').at(-1)");
  await picked(3, 'a second launch plans the case added since the first');

  log(`${size}-snapshots`);
}

/** What the list brought is enough to open a dataset and its live trials without a connection. */
async function proveOffline(context) {
  const { drive, call, runs, page } = context;
  const label = 'Never opened';
  const { cases } = await call('eval.dataset.get', { datasetId: runs.dataset });
  const { caseId } = cases.find((entry) => entry.label === SHARED_CASES[0]);
  await call('eval.dataset.create', { project: 'demo', label, caseIds: [caseId] });
  await open(context, '#evals?view=datasets');
  const card = `ids('eval-dataset-card').find(e=>text(e.querySelector('.case'))==='${label}')`;
  const counted = `return text(${card}?.querySelector('[data-testid=eval-live-count]'))`;
  await until(async () => (await drive.read(counted)) === '1 live trial →', 'every count');
  await stopGateway();
  for (const [size, width, height] of SIZES) {
    await resize(page, width, height, size === 'phone');
    await drive.click(`${card}.querySelector('.case')`);
    await drive.reach((s) => s.caseRows.join() === '1 live trial →', 'the dataset opens');
    await checked(context, `${size}-offline-dataset`);
    await drive.click(last('eval-live-count'));
    // The only trial opens at once, on a phone over the list.
    await drive.click(test('eval-split-close'));
    await drive.reach(
      (s) => s.trials.length === 1 && /1 live trial of Never opened/.test(s.scope),
      'its live trials',
    );
    await checked(context, `${size}-offline-live`);
    await drive.click(test('evals-tab-datasets'));
    await drive.reach((s) => s.tab === 'Datasets', 'back to the datasets');
    await drive.click("ids('eval-split-close')[0]??ids('eval-dataset-back')[0]");
    await drive.reach((s) => s.cards > 21 && !/dataset=/.test(s.hash), 'the list');
  }
}

async function proveCounts(context, size) {
  const { drive, runs } = context;
  await open(context, '#evals?view=datasets');
  // The dataset the desktop pass imports has four live trials too, so this one goes by its name.
  const cards = await drive.reach(
    (s) => s.counts.includes(COUNTS) && s.counts.every(COUNTED),
    'the datasets count their trials',
  );
  assert.equal(cards.counts.filter((count) => count === 'No live trials').length, 20);
  await checked(context, `${size}-counts-cards`);
  const count = `${CHECKOUT_CARD}.querySelector('[data-testid=eval-live-count]')`;
  assert.equal(await drive.read(`return text(${count})`), COUNTS);
  await drive.click(count);
  const live = await drive.reach((s) => s.trials.length === 4, 'only its trials');
  assert.match(live.scope, /^4 live trials of Checkout regressions/);
  assert.match(live.hash, /from=dataset/);
  await open(context, live.hash);
  await drive.reach((s) => s.trials.length === 4, 'the narrowed matrix survives a reload');
  await drive.click("ids('eval-open-trial')[0]");
  await drive.reach(
    (s) => s.detail && /run=/.test(s.hash) && /from=dataset/.test(s.hash),
    'a trial beside it',
  );
  await checked(context, `${size}-counts-live`);
  await drive.click(test('eval-split-close'));
  await drive.click(test('eval-scope-back'));
  const back = await drive.reach((s) => s.caseRows.length === 25, 'back to the dataset');
  assert.match(back.hash, new RegExp(`dataset=${runs.dataset}`));
  assert.deepEqual(
    back.caseRows.filter((count) => count !== 'No live trials').sort(),
    ['1 live trial →', '3 live trials →'],
    'every other case has none, a sibling case on PR 101 too',
  );

  // One trial opens at once, in the panel; the case then lists each of its own.
  await drive.click(`ids('eval-live-count').find(e=>e.closest('tr')&&text(e)==='1 live trial →')`);
  const one = await drive.reach((s) => s.detail && /evalCase=/.test(s.hash), 'the only trial');
  assert.match(one.hash, new RegExp(`run=${runs.single}`));
  await drive.click(test('eval-split-close'));
  await drive.reach((s) => s.trials.length === 1 && /Checkout case 101/.test(s.scope), 'its case');
  await drive.click(test('eval-scope-clear'));
  await drive.reach((s) => s.trials.length === 27 && !s.scope, 'every trial again');
  await open(context, `#evals?view=datasets&dataset=${runs.dataset}`);
  await drive.reach((s) => s.caseRows.length === 25, 'the matrix');
  await drive.click(
    `ids('eval-live-count').find(e=>e.closest('tr')&&text(e)==='3 live trials →').closest('tr').querySelector('.case')`,
  );
  await drive.reach((s) => s.caseTrials.length === 3, 'the live trials of a case');
  await checked(context, `${size}-counts-case`);
  await drive.click(test('eval-live-run-link'));
  await drive.reach((s) => s.detail, 'a trial from its case');
  // The tab itself never narrows the matrix.
  await open(context, `#evals?view=datasets&dataset=${runs.dataset}`);
  await drive.click(test('evals-tab-results'));
  await drive.click(test('evals-results-live'));
  await drive.reach((s) => s.trials.length === 27 && !s.scope, 'the whole matrix');
  log(`${size}-counts`);
}

async function proveGuide(context, size) {
  const { drive } = context;
  await open(context, '#evals?view=datasets');
  const first = await drive.reach((s) => s.cards >= 21 && s.guideToggle, 'the page');
  if (!first.guide) await drive.click(test('evals-guide-toggle'));
  await drive.reach((s) => s.guide === 1 && s.guideToggle === 'true', 'the guide');
  await checked(context, `${size}-guide`);
  await drive.click(test('evals-guide-dismiss'));
  await drive.reach((s) => !s.guide && s.guideToggle === 'false', 'dismissed');
  await reload(context);
  await drive.reach((s) => s.cards >= 21 && !s.guide, 'still dismissed after a reload');
  await drive.click(test('evals-guide-toggle'));
  await drive.reach((s) => s.guide === 1, 'open again');
  await drive.click(test('evals-guide-results'));
  await drive.reach(
    (s) => s.tab === 'Live & Scorecards' && s.trials.length === 27,
    'step 3 opens it',
  );
  await drive.click(test('evals-guide-dismiss'));
  await drive.reach((s) => !s.guide, 'dismissed again');
  log(`${size}-guide`);
}

/** Picks a list option by typing its name into the focused list, as a keyboard user does. */
async function pick({ page, drive }, testId, name) {
  await drive.read(`${last(testId)}.focus()`);
  for (const text of name)
    await page.session.call('Input.dispatchKeyEvent', { type: 'char', text, key: text });
}

/** Importing a target a dataset already stores lists that case again, exactly as it stands. */
async function proveSharedCase(context, datasetId, cases) {
  const { drive, call } = context;
  const { caseId, taskProfile, source, objectiveHash } = cases.find(
    (entry) => entry.source.prNumber === 200,
  );
  const label = 'Named by hand';
  await call('eval.dataset.case.upsert', {
    datasetId,
    case: { caseId, taskProfile, source, objectiveHash, label },
  });
  await open(context, '#evals?view=datasets&panel=import');
  await drive.reach((s) => s.targets.length, 'the import');
  await drive.click(test('eval-import-show-saved'));
  await drive.type(last('eval-search'), 'example/shop#200');
  await drive.reach((s) => s.targets.length === 1, 'a target that is already saved');
  await drive.click(test('eval-import-all'));
  await drive.type(test('eval-import-name'), 'Second home');
  await drive.click(test('eval-import-save'));
  await drive.reach((s) => /^Saved 1 target to Second home/.test(s.outcome), 'listed again');
  const { datasets } = await call('eval.dataset.list', {});
  const second = datasets.find((dataset) => dataset.label === 'Second home');
  const { cases: shared } = await call('eval.dataset.get', { datasetId: second.datasetId });
  assert.deepEqual(
    shared.map((entry) => [entry.caseId, entry.label]),
    [[caseId, label]],
  );
}

/** The desktop pass stores four targets, the phone pass one more and into the dataset it made. */
async function proveImport(context, size) {
  const { drive, call } = context;
  const desktop = size === 'desktop';
  await open(context, '#evals?view=datasets');
  await drive.click(test('eval-import'));
  const listed = await drive.reach((s) => s.targets.length === (desktop ? 23 : 19), 'past targets');
  assert.ok(
    listed.targets.every((row) => !/#10[01] .*demo/.test(row)),
    'saved targets are left out',
  );
  await drive.click(test('eval-import-show-saved'));
  // PR 100 ran from two bases and 101 from one; the desktop pass saves four more targets.
  const badges = desktop ? 3 : 7;
  await drive.reach((s) => s.savedBadges.length === badges, 'saved targets say where');
  await checked(context, `${size}-import-saved`);
  await drive.click(test('eval-import-show-saved'));

  if (desktop) {
    await drive.click(test('eval-import-all'));
    const mixed = await drive.reach((s) => /Save 23 selected/.test(s.save), 'every shown target');
    assert.match(mixed.hint, /span demo, web/);
    assert.equal(mixed.saveOff, true);
    await drive.click(test('eval-import-all'));
    await pick(context, 'eval-filter-evalProject', 'demo');
    await drive.reach((s) => s.targets.length === 21, 'one project');
    await drive.type(last('eval-search'), 'behavior 30');
    await drive.reach((s) => s.targets.length === 1, 'the target without text');
    await drive.click(test('eval-import-all'));
    await drive.type(test('eval-import-name'), 'From past runs');
    await drive.click(test('eval-import-save'));
    const none = await drive.reach((s) => s.outcome, 'nothing to save');
    assert.match(none.outcome, /Nothing was saved/);
    assert.match(none.problems[0], /Missing problemStatement/);
    const { datasets } = await call('eval.dataset.list', {});
    assert.equal(datasets.length, 21, 'no empty dataset is left behind');
    await drive.click(last('eval-clear-filters'));
    await drive.type(last('eval-search'), 'example/shop#200');
    await drive.reach((s) => s.targets.length === 1, 'a good target');
    await drive.click(test('eval-import-all'));
    await drive.click(last('eval-clear-filters'));
    await drive.type(last('eval-search'), 'example/shop#201');
    await drive.reach((s) => s.targets.length === 2, 'two bases of one PR');
    await drive.click(test('eval-import-all'));
    await drive.click(last('eval-clear-filters'));
    await drive.type(last('eval-search'), 'Earlier run 400');
    await drive.reach((s) => s.targets.length === 1, 'one without a repository');
    await drive.click(test('eval-import-all'));
    await drive.click(last('eval-clear-filters'));
    await drive.reach((s) => /Save 5 selected/.test(s.save), 'the selection outlives the search');
  } else {
    await pick(context, 'eval-import-dataset', 'From');
    await drive.type(last('eval-search'), 'behavior 202');
    await drive.reach((s) => s.targets.length === 1, 'one target');
    await drive.click(test('eval-import-all'));
  }
  await drive.click(test('eval-import-save'));
  const done = await drive.reach((s) => /^Saved/.test(s.outcome), 'saved');
  assert.match(
    done.outcome,
    desktop ? /Saved 4 targets as 3 cases to From past runs\..* 1 not saved/ : /Saved 1 target to/,
  );
  if (desktop) assert.match(done.problems[0], /Missing problemStatement/);
  await checked(context, `${size}-import-done`);
  if (!desktop) await drive.click(last('eval-clear-filters'));
  await reload(context);
  await drive.reach(
    (s) => s.targets.length === (desktop ? 19 : 18),
    'they stay saved after a reload',
  );
  const { datasets } = await call('eval.dataset.list', {});
  const made = datasets.filter((dataset) => dataset.label === 'From past runs');
  assert.deepEqual(
    made.map((dataset) => dataset.caseCount),
    [desktop ? 3 : 4],
  );
  const { cases } = await call('eval.dataset.get', { datasetId: made[0].datasetId });
  assert.ok(
    cases.every((entry) =>
      /^Correct behavior (20\d|400) as the ticket asks\.$/.test(entry.problemStatement),
    ),
  );
  await open(context, `#evals?view=datasets&dataset=${made[0].datasetId}`);
  const seen = await drive.reach((s) => s.caseRows.length === (desktop ? 3 : 4), 'the new dataset');
  // PR 201 ran from two bases; every other case, the one without a repository too, ran once.
  assert.deepEqual([...seen.caseRows].sort(), [
    ...Array(desktop ? 2 : 3).fill('1 live trial →'),
    '2 live trials →',
  ]);
  if (!desktop) await proveSharedCase(context, made[0].datasetId, cases);
  log(`${size}-import`);
}

async function prove(context) {
  const only = process.env.EVALS_UX_ONLY;
  const parts = {
    reads: proveReads,
    guide: proveGuide,
    sticky: proveSticky,
    counts: proveCounts,
    import: proveImport,
  };
  for (const [size, width, height] of SIZES) {
    await resize(context.page, width, height, size === 'phone');
    for (const [name, part] of Object.entries(parts))
      if (!only || only === name) await part(context, size);
  }
  if (!only || only === 'snapshots')
    for (const [size, width, height] of SIZES) {
      await resize(context.page, width, height, size === 'phone');
      await proveSnapshots(context, size);
    }
  // Stops the gateway for good.
  if (!only || only === 'offline') await proveOffline(context);
  return { checked: only ? [only] : [...Object.keys(parts), 'snapshots', 'offline'] };
}

env.FARMSLOT_PROJECTS_DIR = path.join(temporary, 'projects');
env.FARMSLOT_EVAL_DATASET_ROOT = path.join(temporary, 'bench');
await runProof('apps/command-center/scripts/evals-ux-proof-fixture.mts', STATE, prove);
