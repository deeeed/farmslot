// The list beside its detail on all four Evals views: one press switches the detail, Close and
// Escape end it, and on a phone Back returns to the list where it was left.
import assert from 'node:assert/strict';

import { log, open, resize, until } from './sessions-proof-stack.mjs';

const LAYOUT = `const slot=all.find(e=>e.classList?.contains('work-inventory-layout')&&shown(e));
  const within=s=>slot?[...walk(slot.querySelector(s))].filter(shown):[];
  const list=within('.work-inventory-list-slot'),detail=within('.work-inventory-detail-slot');
  const rows=list.filter(e=>e.dataset?.rowId);
  const scroller=e=>{while(e&&!(e.scrollHeight>e.clientHeight+1&&/auto|scroll/.test(getComputedStyle(e).overflowY)))
    e=e.parentElement;return e;};`;
const layout = ({ drive }) =>
  drive.read(`${LAYOUT}return {mode:slot?.dataset.layout??'',rows:rows.map(e=>e.dataset.rowId),
    open:rows.filter(e=>e.getAttribute('aria-expanded')==='true').map(e=>e.dataset.rowId),
    close:text(id('eval-split-close')),full:ids('eval-open-full').map(e=>e.getAttribute('href')),
    top:scroller(rows.at(-1))?.scrollTop??0,scrolls:Boolean(scroller(rows.at(-1))),
    focus:(()=>{let a=document.activeElement;while(a?.shadowRoot?.activeElement)a=a.shadowRoot.activeElement;
      return a?.dataset?.rowId??'';})(),
    detail:detail.filter(e=>e.tagName!=='STYLE'&&!e.children.length).map(e=>e.textContent.trim()).join(' '),
    sideways:[...list,...detail].filter(e=>e.matches('.eval-cockpit,.eval-split-body,[data-testid=eval-compare-workbench],run-detail')
      &&e.scrollWidth>e.clientWidth+1).map(e=>e.tagName+'.'+e.className)};`);

async function reach(context, check, label) {
  let seen;
  try {
    return await until(async () => {
      seen = await layout(context);
      return check(seen) ? seen : null;
    }, label);
  } catch (error) {
    throw new Error(`${error.message}: ${JSON.stringify(seen).slice(0, 1500)}`, { cause: error });
  }
}

/** Presses a row and keeps where its list stood at that moment, since the driver scrolls to it. */
async function press({ drive }, rowId) {
  await drive.read(`addEventListener('click',e=>{const row=e.composedPath().find(n=>n.dataset?.rowId);
    if(!row)return;${LAYOUT}window.__evalTop=scroller(row)?.scrollTop??0;},{capture:true,once:true});`);
  await drive.click(`all.find(e=>e.dataset?.rowId===${JSON.stringify(rowId)}&&shown(e))`);
  return drive.read('return window.__evalTop');
}

const escape = async ({ page }) => {
  for (const type of ['keyDown', 'keyUp'])
    await page.session.call('Input.dispatchKeyEvent', {
      type,
      key: 'Escape',
      code: 'Escape',
      windowsVirtualKeyCode: 27,
    });
};

async function provePhone(context, name, first, view) {
  const before = await press(context, first);
  const seen = await reach(
    context,
    (s) => s.mode === 'detail-only' && view.shows.test(s.detail),
    `${name} detail replaces the list`,
  );
  assert.equal(seen.close, '← Back to list');
  assert.deepEqual(seen.sideways, []);
  await context.checked(context, name);
  await context.drive.click("id('eval-split-close')");
  const back = await reach(context, (s) => s.mode === 'list-only', `${name} back`);
  assert.equal(back.top, before, `${name} returns to where the list was left`);
  if (view.scrolls) assert.ok(back.scrolls && before > 0, `${name} list was scrolled: ${before}`);
  assert.equal(back.focus, first, `${name} gives the keyboard back to the row`);
}

async function proveDesktop(context, name, [first, second], view) {
  await press(context, first);
  await reach(context, (s) => s.mode === 'split' && s.open.join() === first, `${name} opens`);
  const before = await press(context, second);
  const seen = await reach(
    context,
    (s) => s.mode === 'split' && s.open.join() === second && view.shows.test(s.detail),
    `${name} switches in one press`,
  );
  assert.equal(seen.top, before, `${name} keeps the list where it was`);
  assert.equal(seen.close, '× Close details');
  if (view.full) assert.deepEqual(seen.full, [`#run/${second}`]);
  assert.deepEqual(seen.sideways, []);
  await context.checked(context, name);
  await context.drive.click("id('eval-split-close')");
  await reach(context, (s) => s.mode === 'list-only' && s.focus === second, `${name} close`);
  await press(context, first);
  await reach(context, (s) => s.mode === 'split', `${name} opens again`);
  await escape(context);
  await reach(context, (s) => s.mode === 'list-only' && s.focus === first, `${name} Escape`);
}

const DATASETS = '#evals?view=datasets';

/** Cases switch inside the panel, and the list keeps its own search while a dataset is open. */
async function proveDatasetPanel(context, size) {
  const { drive, runs } = context;
  // In the order they were saved, so the case looked for is the last of three.
  await open(context, `${DATASETS}&evalSort=oldest`);
  await drive.type("id('eval-search')", 'checkout');
  await reach(context, (s) => s.rows.length === 1, 'searched datasets');
  await press(context, runs.dataset);
  await drive.click(`all.find(e=>e.classList?.contains('case')&&e.closest('.matrix')&&shown(e))`);
  await reach(context, (s) => /Back to matrix/.test(s.detail), 'case detail');
  await drive.click("id('eval-case-next')");
  await drive.reach((s) => /evalCase=/.test(s.hash), 'the next case');
  await drive.click("id('eval-case-next')");
  await drive.reach((s) => /evalCase=/.test(s.hash), 'case in the link');
  const seen = await reach(context, (s) => /41020/.test(s.detail), 'another case in one press');
  assert.equal(seen.mode, size === 'desktop' ? 'split' : 'detail-only');
  if (size === 'desktop') assert.deepEqual(seen.rows, [runs.dataset], 'the list keeps its search');
  assert.deepEqual(seen.sideways, []);
  await context.checked(context, `${size}-split-case`);
  await drive.click("named('BUTTON','Back to matrix')");
  await drive.reach((s) => s.badges.length === 3, 'the matrix again');
  // Escape keeps an unsaved case, and typing one never closes the panel.
  await drive.click("id('eval-add-case')");
  await drive.type("id('eval-case-ref')", 'https://github.com/example/shop/pull/77');
  await escape(context);
  await drive.read("id('eval-dataset-save').focus()");
  await escape(context);
  await reach(context, (s) => s.mode !== 'list-only', 'Escape keeps the form');
  await drive.click("id('eval-split-close')");
  const back = await reach(context, (s) => s.mode === 'list-only', 'the list alone');
  assert.deepEqual(back.rows, [runs.dataset]);
  assert.match((await drive.state()).hash, /q=checkout/, 'the search is back in the link');
}

/** An unsaved dataset is typed into the list, so closing the panel beside it keeps the form. */
async function proveDraftKept(context) {
  const { drive, runs } = context;
  await open(context, `${DATASETS}&dataset=${runs.pinned}`);
  await reach(context, (s) => s.mode === 'split', 'a linked dataset');
  await drive.click("id('eval-create-dataset')");
  await drive.type("id('eval-dataset-name')", 'Half typed');
  // Adding a case beside it opens a second form, and neither replaces the other.
  await drive.click("id('eval-add-case')");
  await drive.type("id('eval-case-ref')", 'https://github.com/example/shop/pull/77');
  assert.equal(await drive.read("return id('eval-dataset-name')?.value"), 'Half typed');
  await drive.click("id('eval-add-case')");
  await drive.read("id('eval-dataset-save').focus()");
  await escape(context);
  await reach(context, (s) => s.mode === 'list-only', 'Escape closes the panel');
  assert.equal(await drive.read("return id('eval-dataset-name')?.value"), 'Half typed');
}

/** A choice inside run detail stays beside the list or opens the run's page; the address always says which. */
async function proveRunLinks(context) {
  const { drive, runs } = context;
  const agrees = (before, label) =>
    until(
      () =>
        drive.read(
          `const evals=all.some(e=>e.tagName==='EVAL-COCKPIT'&&shown(e));
            const beside=location.hash.startsWith('#evals?')&&new URLSearchParams(location.hash.split('?')[1]).get('run')==='${runs.passed}';
            return location.hash!==${JSON.stringify(before)}&&all.some(e=>e.tagName==='RUN-DETAIL'&&shown(e))
              &&(evals?beside:location.hash.startsWith('#run/${runs.passed}'));`,
        ),
      label,
    );
  // Wide enough that run detail previews a file beside its tree, where `Full view` is.
  await resize(context.page, 2400, 1000, false);
  for (const [param, act, label] of [
    [
      'run',
      () => drive.type("all.find(e=>e.placeholder==='Filter files'&&shown(e))", 'a'),
      'filtering its files keeps address and page together',
    ],
    // The viewer stops this click before it leaves run detail.
    // Links from before the panel name the run as a held candidate.
    ['evalHold', () => drive.click("named('BUTTON','Full view')"), 'and so does its full view'],
  ]) {
    await open(context, `#evals?view=results&evalMode=live&${param}=${runs.passed}`);
    await reach(context, (s) => s.mode === 'split' && /cart total/.test(s.detail), 'a linked run');
    await drive.click("id('run-artifacts-toggle')");
    const before = await drive.read('return location.hash');
    await act();
    await agrees(before, label);
  }
  await resize(context.page, 1440, 900, false);
  // The step and file picked in a run leave the link with it.
  const picked = `run=${runs.passed}&step=done&artifactQuery=note`;
  await open(context, `#evals?view=results&evalMode=live&q=codex&${picked}`);
  await reach(context, (s) => s.mode === 'split' && /cart total/.test(s.detail), 'a linked step');
  await drive.click("id('eval-split-close')");
  await reach(context, (s) => s.mode === 'list-only', 'closed again');
  const { hash } = await drive.state();
  assert.ok(/evalMode=live/.test(hash) && /q=codex/.test(hash), hash);
  assert.doesNotMatch(hash, /[?&](run|step|artifactQuery)=/);
}

/** Two trials of one change side by side, picked from the list. */
async function proveComparison(context) {
  await open(context, '#evals?view=results&compare=bench-review-1');
  await reach(context, (s) => s.mode === 'split' && s.open.length === 1, 'a linked trial');
  await context.drive.click("id('eval-compare-with-open')");
  const seen = await reach(
    context,
    (s) => s.open.length === 2 && /1 finding · 1 major/.test(s.detail),
    'the second trial joins',
  );
  assert.deepEqual(seen.full, ['#run/bench-review-1', '#run/bench-review-2']);
  await context.checked(context, 'desktop-split-comparison');
}

export async function proveSplit(context, size) {
  const { drive, runs } = context;
  const views = [
    ['datasets', DATASETS, [runs.dataset, runs.pinned], { shows: /Launch dataset/, scrolls: true }],
    [
      'live',
      '#evals?view=results&evalMode=live',
      [runs.running, runs.passed],
      { shows: /cart total/, scrolls: true, full: true },
    ],
    [
      'scorecards',
      '#evals?view=results',
      ['bench-codex', 'bench-claude'],
      { shows: /Scorecard Diffs Evidence/, scrolls: true, full: true },
    ],
    ['launch', '#evals?view=plan', null, { shows: /Source key/ }],
  ];
  for (const [view, route, rows, expected] of views) {
    await open(context, route);
    if (view === 'launch') await drive.click("id('eval-add-cases')");
    const listed = await reach(context, (s) => s.rows.length >= 2, `${view} rows`);
    const pair = rows ?? listed.rows;
    const name = `${size}-split-${view}`;
    if (size === 'desktop') await proveDesktop(context, name, pair, expected);
    else await provePhone(context, name, pair[1], expected);
    log(name, 'ok');
  }
  await proveDatasetPanel(context, size);
  await open(context, `${DATASETS}&dataset=${runs.pinned}`);
  await drive.click(
    "all.find(e=>e.tagName==='BUTTON'&&text(e)==='Refresh'&&e.closest('.eval-split-body')&&shown(e))",
  );
  await reach(context, (s) => /Pinned dev/.test(s.detail), 'Refresh is in reach beside the detail');
  if (size !== 'desktop') return;
  await proveComparison(context);
  await proveDraftKept(context);
  await proveRunLinks(context);
}
