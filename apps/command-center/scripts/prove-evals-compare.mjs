// The Evals compare workbench on a private gateway: live trials picked from the live cases and
// from their case, and archived benchmark trials, with coloured diffs, captures side by side, the
// scorecard and the exported report. Real clicks on desktop and phone.
// Run: FARMSLOT_CDP_PORT=<port> node --import tsx apps/command-center/scripts/prove-evals-compare.mjs
// EVALS_PROOF_ONLY=desktop or =phone runs one size, so two stacks can run at once on their own
// WORKBENCH_PROOF_GATEWAY_PORT and WORKBENCH_PROOF_UI_PORT.
// WORKBENCH_PROOF_OUTPUT keeps screenshots, the exported report and results.
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';

import {
  env,
  log,
  open,
  output,
  reload,
  resize,
  runProof,
  temporary,
  until,
} from './lib/sessions-proof-stack.mjs';

const SIZES = [
  ['desktop', 1440, 900],
  ['phone', 390, 844],
].filter(([size]) => !process.env.EVALS_PROOF_ONLY || size === process.env.EVALS_PROOF_ONLY);
const STATE = `const bench=id('eval-compare-workbench');
  const code=e=>{const v=e.getRootNode().host;const c=v?.shadowRoot?.querySelector('diffs-container');
    const lines=[...(c?.shadowRoot?.querySelectorAll('[data-line-type]')??[])];
    const of=t=>lines.filter(l=>l.dataset.lineType===t);
    const paint=l=>l?getComputedStyle(l).backgroundColor:'';
    return {split:Boolean(c?.shadowRoot?.querySelector('[data-diff-type="split"]')),text:c?.shadowRoot?.textContent??'',
      added:of('change-addition').length,removed:of('change-deletion').length,
      addedPaint:paint(of('change-addition')[0]),removedPaint:paint(of('change-deletion')[0]),
      tokens:c?.shadowRoot?.querySelectorAll('[data-line] span').length??0};};
  const measures=Object.fromEntries(all.filter(e=>e.tagName==='TR'&&e.dataset.measure&&shown(e))
    .map(e=>[e.dataset.measure,[...e.querySelectorAll('td')].map(c=>c.textContent.replace(/\\s+/g,' ').trim())]));
  const tab=all.find(e=>e.dataset?.testid?.startsWith('eval-compare-tab-')&&e.getAttribute('aria-pressed')==='true');
  const tabs=id('eval-compare-tab-evidence')?.closest('nav').getBoundingClientRect();
  const rowIds=n=>ids(n).map(e=>e.dataset.rowId);
  return {sort:id('eval-sort')?.value,undated:text(id('eval-bench-undated')),
    order:{runs:ids('eval-compare-pick').map(e=>e.dataset.runId),archive:rowIds('eval-open-bench-trial'),
      datasets:ids('eval-dataset-card').map(e=>e.querySelector('[data-row-id]').dataset.rowId),
      cases:ids('eval-case-row').map(e=>e.querySelector('.case').textContent.trim())},
    open:Boolean(bench),shell:bench?.shadowRoot?.textContent??bench?.textContent??'',tab:text(tab),notice:text(all.find(e=>e.getAttribute?.('role')==='status'&&e.closest?.('[data-testid="eval-compare-workbench"]')&&shown(e))),
    picks:ids('eval-compare-pick').map(e=>[e.dataset.runId,e.getAttribute('aria-pressed'),e.disabled,e.title]),
    bar:text(id('eval-compare-bar')),compare:id('eval-compare-open')?.disabled===false,
    measures,tones:ids('eval-score-delta').map(e=>[e.className,text(e),getComputedStyle(e).color]),
    heads:all.filter(e=>e.tagName==='TH'&&e.dataset.trial&&shown(e)).map(text),
    files:ids('eval-compare-file-diff').map(e=>[e.dataset.path,e.open]),
    diffs:ids('pierre-diff').map(code),
    dod:ids('eval-diff-of-diffs').map(e=>({text:e.textContent,
      kinds:[...new Set([...e.querySelectorAll('.diff span')].map(s=>s.className))],
      paint:[...e.querySelectorAll('.diff .d-add')].slice(0,1).map(s=>getComputedStyle(s).backgroundColor)})),
    columns:ids('eval-evidence-column').map(e=>{const inside=all.filter(x=>{let n=x;while(n){if(n===e)return true;n=n.parentElement??n.getRootNode().host;}return false;});
      return {trial:e.dataset.trial,left:Math.round(e.getBoundingClientRect().left),
        images:inside.filter(x=>x.tagName==='IMG'&&x.closest('.visual-media')).map(x=>x.naturalWidth),
        videos:inside.filter(x=>x.tagName==='VIDEO'&&x.closest('.visual-media')).map(x=>x.readyState),
        pairs:inside.filter(x=>x.dataset?.testid==='run-visual-pair').length,
        proofs:inside.filter(x=>x.dataset?.testid==='eval-proof-card').map(x=>x.dataset.proof),
        text:text(e)};}),
    lightbox:all.some(e=>e.classList?.contains('ml-backdrop')&&shown(e)),
    lightboxMedia:all.filter(e=>(e.tagName==='IMG'||e.tagName==='VIDEO')&&e.closest?.('.ml-backdrop')&&shown(e)).map(e=>e.naturalWidth||e.videoWidth),
    tabsInView:Boolean(tabs&&tabs.top>=0&&tabs.bottom<=innerHeight),
    scrolled:bench?.scrollTop??0,
    wide:all.filter(e=>shown(e)&&e.closest?.('.evals-page,.eval-scroll,.shell')
      &&!e.closest('.table-scroll,.matrix,pre,.diff')&&e.getBoundingClientRect().right>innerWidth+1).map(e=>e.tagName+'.'+e.className)};`;
const test = (name) => `id('${name}')`;
const pick = (runId) => `ids('eval-compare-pick').find(e=>e.dataset.runId==='${runId}')`;

async function shot({ drive }, name) {
  await drive.shot(name);
  assert.deepEqual((await drive.state()).wide, [], `${name} stays inside the page`);
  log(name);
}
const tab = async ({ drive }, name, label) => {
  await drive.click(test(`eval-compare-tab-${name}`));
  return drive.reach((s) => s.tab === label, `${label} tab`);
};

/** Scrolls the live list, which renders only the rows near its viewport, until it shows a trial. */
async function bring({ drive }, runId) {
  await drive.read(`all.find(e=>e.matches?.('.eval-scroll')&&shown(e)).scrollTop=0`);
  await drive.reach((s) => {
    if (s.picks.some(([id]) => id === runId)) return true;
    void drive.read(`all.find(e=>e.matches?.('.eval-scroll')&&shown(e)).scrollBy(0,150)`);
    return false;
  }, `${runId} is rendered`);
}

async function provePicking(context, size, from) {
  const { drive, runs } = context;
  const { skills, recipes, otherCase } = runs;
  await drive.reach((s) => s.picks.length >= 3, `${from}: Compare on every trial`);
  if (from === 'matrix') await bring(context, skills);
  await drive.click(pick(skills));
  const one = await drive.reach((s) => /1 of 3 selected/.test(s.bar), 'one picked');
  assert.equal(one.compare, false, 'one trial is not a comparison');
  assert.match(one.hash, new RegExp(`evalPick=${skills}`));
  if (from === 'matrix') {
    await bring(context, otherCase);
    const { picks } = await drive.state();
    const other = picks.find(([id]) => id === otherCase);
    assert.deepEqual(other.slice(2), [true, 'Only trials of the same case can be compared']);
  }
  if (from === 'matrix') await bring(context, recipes);
  await drive.click(pick(recipes));
  await drive.reach((s) => /2 of 3 selected/.test(s.bar) && s.compare, 'two picked');
  await shot(context, `${size}-${from}-picked`);
  await reload(context);
  await drive.reach((s) => /2 of 3 selected/.test(s.bar) && s.compare, 'picks survive a reload');
  await drive.click(test('eval-compare-open'));
  const opened = await drive.reach(
    (s) => s.open && s.measures.turns?.length === 2,
    `${from}: workbench`,
  );
  assert.match(opened.hash, new RegExp(`compare=${skills}(,|%2C)${recipes}`));
  assert.match(opened.hash, /evalMode=live/);
  assert.doesNotMatch(opened.hash, /evalPick|[?&]run=/);
  return opened;
}

async function proveLiveScorecard(context, size) {
  const { drive } = context;
  const ready = (s) =>
    s.measures['recipe-steps']?.[1] !== 'Not recorded' &&
    s.measures.firstMinutes?.[0] === '9.0 min' &&
    s.measures.eligibility?.[1] === 'eligible' &&
    s.measures.files?.[1]?.startsWith('2');
  const { measures, tones, tab: current } = await drive.reach(ready, 'every read of the scorecard');
  assert.equal(current, 'Scorecard');
  const row = (key) => measures[key];
  assert.deepEqual(row('status'), ['done', 'done']);
  assert.deepEqual(row('first-verdict'), ['issues', 'issues']);
  assert.deepEqual(row('final-verdict'), ['issues', 'pass']);
  assert.deepEqual(row('eligibility'), ['eligible', 'eligible']);
  assert.deepEqual(row('fix-rounds'), ['None allowed or recorded', '1/3']);
  assert.deepEqual(row('issues-blocker'), ['1', '0 (first 1) −1']);
  assert.deepEqual(row('issues-nit'), ['0', '1 (first 0) +1']);
  assert.match(row('ui-proof')[0], /^\d\/1$/);
  assert.match(row('recipe-steps')[1], /^(\d+)\/\1/);
  assert.deepEqual(row('firstMinutes'), ['9.0 min', '6.0 min −3.0 min (−33%)']);
  assert.deepEqual(row('totalMinutes'), ['12.0 min', '10.0 min −2.0 min (−17%)']);
  assert.deepEqual(row('turns'), ['20', '26 +6 (+30%)']);
  assert.deepEqual(row('toolCalls'), ['40', '52 +12 (+30%)']);
  assert.deepEqual(row('toolErrors'), ['Not recorded', 'Not recorded']);
  assert.deepEqual(row('compactions'), ['1', '0 −1 (−100%)']);
  // One runner counts cache reads inside its input and the other beside it.
  assert.deepEqual(row('cache-hit-rate'), ['50.0%', '80.0% +30.0%']);
  assert.deepEqual(row('totalInputTokens'), ['90,000', '100,000 +10,000 (+11%)']);
  assert.deepEqual(row('inputTokens'), ['90,000', '10,000']);
  assert.deepEqual(row('meteredUsd'), ['Unmetered', '$0.2500']);
  assert.deepEqual(row('apiValueUsd'), ['$0.5000', '$0.2500 −$0.2500 (−50%)']);
  assert.deepEqual(row('reviewerUsd'), ['$0.2000', '$0.4000 +$0.2000 (+100%)']);
  assert.deepEqual(row('files'), ['1', '2 +1']);
  assert.equal(row('libraries')[0], 'No recipes');
  assert.match(row('libraries')[1], /core @ e{12}, checkout-team @ e{12}/);
  assert.deepEqual(row('base'), ['a'.repeat(40), 'a'.repeat(40)]);
  const tone = (label) => tones.find(([, delta]) => delta === label);
  assert.match(tone('+6 (+30%)')[0], /worse/);
  assert.match(tone('−$0.2500 (−50%)')[0], /better/);
  assert.equal(tone('+1')[0].includes('better'), false);
  assert.notEqual(tone('+6 (+30%)')[2], tone('−$0.2500 (−50%)')[2]);
  await shot(context, `${size}-live-scorecard`);
  await drive.read(
    `all.find(e=>e.dataset.measure==='firstMinutes'&&shown(e)).scrollIntoView({block:'center'})`,
  );
  await until(async () => (await drive.state()).scrolled > 0, 'the scorecard scrolls');
  assert.ok((await drive.state()).tabsInView, 'the tabs stay in view');
  await shot(context, `${size}-live-scorecard-efficiency`);
}

async function proveDiffs(context, size, name, outputs) {
  const { drive } = context;
  await tab(context, 'patches', 'Diffs');
  const painted = (s) => s.diffs.length >= outputs && s.diffs.every((diff) => diff.added > 0);
  const seen = await drive.reach((s) => painted(s) && s.dod.length > 0, `${name}: diffs`);
  for (const diff of seen.diffs) {
    assert.ok(diff.tokens > 0, 'highlighted code');
    assert.match(diff.addedPaint, /^(rgb|color|oklab|lab)/);
    if (diff.removed) assert.notEqual(diff.addedPaint, diff.removedPaint);
  }
  assert.equal(seen.diffs[0].split, false);
  const [compared] = seen.dod;
  assert.match(compared.text, /same base commit|verified original base/);
  assert.deepEqual([...compared.kinds].sort(), ['d-add', 'd-del', 'd-file', 'd-hunk', 'd-text']);
  assert.notEqual(compared.paint[0], 'rgba(0, 0, 0, 0)');
  await shot(context, `${size}-${name}-diffs`);
  await drive.click(test('diff-hide-tests'));
  const code = await drive.reach((s) => s.files.length === 1, 'tests hidden');
  assert.equal(code.files[0][0], 'src/cart.ts');
  assert.match(code.dod[0].text, /Test files are hidden/);
  assert.doesNotMatch(code.dod[0].text, /test\/cart\.test\.ts/);
  await drive.click(test('diff-hide-tests'));
  await drive.reach((s) => s.files.length === 2, 'tests shown again');
  await drive.click(test('eval-compare-diff-split'));
  const split = await drive.reach((s) => s.diffs.some((d) => d.split), 'split layout');
  assert.match(split.hash, /evalDiff=split/);
  await drive.read(`${test('eval-compare-file')}.focus()`);
  await context.page.session.call('Input.dispatchKeyEvent', { type: 'char', text: 't', key: 't' });
  const filtered = await drive.reach((s) => s.files.length === 1, 'one file');
  assert.deepEqual(filtered.files, [['test/cart.test.ts', true]]);
  assert.match(filtered.hash, /file=test/);
  await reload(context);
  await drive.reach(
    (s) => s.files.length === 1 && s.tab === 'Diffs' && s.diffs.length > 0 && s.dod.length > 0,
    'layout and file survive a reload',
  );
  await drive.read(`${test('eval-diff-of-diffs')}.scrollIntoView({block:'center'})`);
  await shot(context, `${size}-${name}-diff-of-diffs`);
}

async function proveEvidence(context, size) {
  const { drive, runs } = context;
  await tab(context, 'evidence', 'Evidence');
  const loaded = await drive.reach(
    (s) =>
      s.columns.length === 2 &&
      s.columns.every(
        ({ images, proofs }) => images.length >= 2 && images.every((w) => w > 0) && proofs.length,
      ) &&
      s.columns[1].videos.some((state) => state >= 1),
    'captures of both trials',
  );
  const [left, right] = loaded.columns;
  assert.deepEqual([left.trial, right.trial], [runs.skills, runs.recipes]);
  // Each trial's captures show its base and its output, so they are one before/after pair.
  assert.deepEqual([left.pairs, right.pairs], [1, 1]);
  if (size === 'desktop') assert.ok(left.left < right.left, 'side by side');
  assert.ok(left.proofs.includes('proven'));
  assert.match(left.text, /visual proof/);
  assert.match(left.text, /recipe steps passed/);
  assert.match(left.text, /goes negative/);
  assert.match(right.text, /Re-review 1: pass/);
  await shot(context, `${size}-live-evidence`);
  for (const kind of ['image', 'video']) {
    await drive.click(`ids('run-visual').filter(e=>e.dataset.kind==='${kind}').at(-1)`);
    await drive.reach((s) => s.lightbox && s.lightboxMedia.some((w) => w > 0), `${kind} viewer`);
    if (kind === 'video') await shot(context, `${size}-live-lightbox`);
    await context.page.session.call('Input.dispatchKeyEvent', {
      type: 'keyDown',
      key: 'Escape',
      code: 'Escape',
      windowsVirtualKeyCode: 27,
    });
    await drive.reach((s) => !s.lightbox && s.open, `${kind} viewer closes, not the comparison`);
  }
}

/** The exported report as a browser opens it from disk: no request, no script, colours kept. */
async function proveExport({ drive, page }, size, name) {
  const folder = path.join(output, `${size}-${name}-export`);
  // A report an earlier run left here must not stand in for this one.
  rmSync(folder, { recursive: true, force: true });
  const { targetInfo } = await page.session.call('Target.getTargetInfo');
  await page.session.call('Browser.setDownloadBehavior', {
    behavior: 'allow',
    browserContextId: targetInfo.browserContextId,
    downloadPath: folder,
  });
  await drive.click(test('eval-compare-export'));
  const file = await until(() => {
    try {
      return readdirSync(folder).find((entry) => entry.endsWith('.html'));
    } catch (error) {
      if (error.code === 'ENOENT') return undefined; // Nothing downloaded yet.
      throw error;
    }
  }, 'exported report');
  const html = readFileSync(path.join(folder, file), 'utf8');
  assert.doesNotMatch(html, /<script|<img|<link|<iframe|<video|https?:\/\/[^<]*\.(js|css)/i);
  const seen = await page.evaluate(`(async()=>{const f=document.createElement('iframe');
    f.style.cssText='position:fixed;inset:0;width:100%;height:100%;z-index:99999;border:0';
    f.srcdoc=${JSON.stringify(html)};document.body.append(f);await new Promise(r=>f.onload=r);
    const d=f.contentDocument,color=s=>{const e=d.querySelector(s);const c=e&&f.contentWindow.getComputedStyle(e);return e&&[c.color,c.backgroundColor];};
    window.__report=f;
    return {add:color('.d-add'),del:color('.d-del'),hunk:color('.d-hunk'),file:color('.d-file'),
      overflow:d.documentElement.scrollWidth-d.documentElement.clientWidth,proofs:d.querySelectorAll('.proof').length,
      deltas:d.querySelectorAll('.delta').length};})()`);
  assert.equal(seen.overflow, 0);
  assert.ok(seen.proofs > 0 && seen.deltas > 0);
  const channels = (color) =>
    color
      .match(/[\d.]+/g)
      .slice(0, 3)
      .map(Number);
  const luminance = (color) => {
    const [r, g, b] = channels(color).map((value) => {
      const c = value / 255;
      return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  for (const kind of ['add', 'del', 'hunk', 'file']) {
    const [text, own] = seen[kind];
    const back = own === 'rgba(0, 0, 0, 0)' ? 'rgb(10, 10, 15)' : own;
    const [light, dark] = [luminance(text), luminance(back)].sort((a, b) => b - a);
    assert.ok((light + 0.05) / (dark + 0.05) >= 4.5, `${kind} lines are readable`);
  }
  await page.evaluate(
    `window.__report.contentDocument.querySelector('.d-add').scrollIntoView({block:'center'})`,
  );
  await drive.shot(`${size}-${name}-export`);
  await page.evaluate('window.__report.remove()');
  log(`${size}-${name}-export`);
}

async function proveBaseline({ drive, page, runs }) {
  // Every frame drawn while the baseline changes: differences from the old one must not outlive it.
  await drive.click(test('eval-compare-tab-patches'));
  await drive.reach((s) => s.dod.length === 1, 'differences from the first baseline');
  await drive.read(`window.__frames=[];const watch=()=>{const now=[...walk(document)];
    const of=t=>now.filter(e=>e.dataset?.testid===t);
    window.__frames.push([of('eval-compare-baseline')[0]?.selectedOptions[0]?.value??'',
      of('eval-diff-of-diffs').map(e=>e.textContent).join('')]);
    window.__watch=requestAnimationFrame(watch);};watch();`);
  await drive.read(`${test('eval-compare-baseline')}.focus()`);
  await page.session.call('Input.dispatchKeyEvent', { type: 'char', text: 'F', key: 'F' });
  await drive.reach(
    (s) => /Skills only: diff-of-diffs vs Full recipes/.test(s.dod[0]?.text ?? ''),
    'differences from the second baseline',
  );
  const frames = await drive.read('cancelAnimationFrame(window.__watch);return window.__frames');
  const stale = frames.filter(
    ([base, text]) => base === runs.recipes && /diff-of-diffs vs Skills only/.test(text),
  );
  assert.deepEqual(stale, [], 'no frame shows the old differences under the new baseline');
  await drive.click(test('eval-compare-tab-scorecard'));
  const moved = await drive.reach(
    (s) => s.measures.turns?.[0] === '20 −6 (−23%)',
    'differences from the other baseline',
  );
  assert.match(moved.hash, new RegExp(`evalBase=${runs.recipes}`));
}

/** A third trial that still runs is compared without a colour or a difference of its totals. */
async function proveThree(context, size) {
  const { drive, runs } = context;
  await open(
    context,
    `#evals?view=results&evalMode=live&compare=${runs.skills},${runs.recipes},${runs.running}`,
  );
  const three = await drive.reach(
    (s) => s.measures.turns?.length === 3 && s.measures.files?.[2] === 'No patch',
    'three trials',
  );
  assert.equal(three.measures.turns[2], '3', 'a running total has no difference');
  await shot(context, `${size}-live-three`);
}

/** An output that ends without a change, and a patch that is no longer the frozen one. */
async function proveOutputs(context, size) {
  const { drive, runs } = context;
  const trials = [runs.skills, runs.reverted, runs.overwritten];
  await open(context, `#evals?view=results&evalMode=live&compare=${trials}`);
  const { measures } = await drive.reach(
    (s) => s.measures.files?.length === 3 && s.measures.files[0] !== 'No patch',
    'three outputs',
  );
  assert.deepEqual(measures.files, ['1', '0 −1', 'No patch']);
  assert.equal(measures.head[1], '9'.repeat(40), 'the reverted output, not the first one');
  await tab(context, 'patches', 'Diffs');
  await drive.reach(
    (s) => s.dod.length === 2 && /not the one its output was frozen with/.test(s.shell),
    'why the overwritten patch is not shown',
  );
  await shot(context, `${size}-live-outputs`);
  // Another case of the same pull request is not comparable, even through a link.
  await open(context, `#evals?view=results&evalMode=live&compare=${runs.skills},${runs.otherCase}`);
  await drive.reach(
    (s) => /Only live trials of the same case/.test(s.shell) && !s.measures.turns,
    'two cases of one pull request are refused',
  );
}

async function proveArchive(context, size) {
  const { drive, runs } = context;
  // A link from before the workbench, with the old name of the evidence tab.
  await open(context, `#evals?view=results&compare=${runs.archived},${runs.skills}&tab=acceptance`);
  const evidence = await drive.reach(
    (s) =>
      s.tab === 'Evidence' &&
      s.columns.length === 2 &&
      s.columns[1].images.length > 0 &&
      s.columns[1].images.every((w) => w > 0),
    'archived evidence',
  );
  assert.match(evidence.columns[0].text, /Not captured in archive/);
  assert.deepEqual(evidence.columns[0].proofs, ['proven', 'partial', 'missing']);
  await shot(context, `${size}-archive-evidence`);
  await tab(context, 'scorecard', 'Scorecard');
  const { measures, heads } = await drive.reach((s) => s.measures.turns?.length === 3, 'scorecard');
  assert.match(heads[0], /Pre-review original Baseline/);
  assert.match(measures['final-verdict'][1], /ACCEPTABLE-ALT/);
  assert.deepEqual(measures.apiValueUsd.slice(1), ['$1.5000', 'Not priced']);
  await shot(context, `${size}-archive-scorecard`);
  await proveDiffs(context, size, 'archive', 3);
  await proveExport(context, size, 'archive');
}

/** Newest or oldest first on every list that holds eval history, kept through a reload. */
async function proveSort(context, size) {
  const { drive, page, runs } = context;
  const { skills, recipes, running, otherCase, reverted, overwritten } = runs;
  const choose = async (label) => {
    await drive.read(`${test('eval-sort')}.focus()`);
    await page.session.call('Input.dispatchKeyEvent', { type: 'char', text: label, key: label });
  };
  const finished = [skills, recipes, otherCase, reverted, overwritten];
  const dataset = `#evals?view=datasets&dataset=${runs.datasetId}`;
  const lists = [
    // The experiment that still runs stays in front either way.
    [
      'matrix',
      '#evals?view=results&evalMode=live&evalGroup=batch',
      'runs',
      finished,
      [running],
      [],
    ],
    ['scorecards', '#evals?view=results', 'archive', [skills, recipes], [], [runs.archived]],
    ['datasets', '#evals?view=datasets', 'datasets', [runs.older, runs.datasetId], [], []],
    ['cases', dataset, 'cases', ['cart-total', 'receipt'], [], []],
    [
      'case',
      `${dataset}&evalCase=cart-total`,
      'runs',
      [skills, recipes, running, reverted, overwritten],
      [],
      [],
    ],
  ];
  for (const [name, route, key, dated, first, last] of lists) {
    const oldest = [...first, ...dated, ...last];
    const newest = [...first, ...dated.toReversed(), ...last];
    // The live list renders only the rows near its viewport, from its first one on.
    const shows = (rows) => (s) =>
      name === 'matrix'
        ? s.order[key].length > 1 && rows.join().startsWith(s.order[key].join())
        : s.order[key].join() === rows.join();
    await open(context, route);
    const start = await drive.reach(shows(newest), `${name}: newest first by default`);
    assert.doesNotMatch(start.hash, /evalSort/);
    if (name === 'scorecards') assert.match(start.undated, /^1 of 3 have no date/);
    await choose('O');
    const turned = await drive.reach(shows(oldest), `${name}: oldest first`);
    assert.match(turned.hash, /evalSort=oldest/);
    await reload(context);
    const kept = await drive.reach(shows(oldest), `${name}: oldest first after a reload`);
    assert.equal(kept.sort, 'oldest');
    await shot(context, `${size}-sort-${name}`);
    await choose('N');
    const back = await drive.reach(shows(newest), `${name}: newest first again`);
    assert.doesNotMatch(back.hash, /evalSort/);
  }
}

async function prove(context) {
  const { runs, page } = context;
  for (const [size, width, height] of SIZES) {
    await resize(page, width, height, size === 'phone');
    await open(context, `#evals?view=datasets&dataset=${runs.datasetId}&evalCase=cart-total`);
    await provePicking(context, size, 'case');
    // Beside an open run on desktop, which the comparison then replaces.
    const beside = size === 'desktop' ? `&run=${runs.running}` : '';
    await open(context, `#evals?view=results&evalMode=live${beside}`);
    const { hash } = await provePicking(context, size, 'matrix');
    await open(context, hash);
    await proveLiveScorecard(context, size);
    await proveDiffs(context, size, 'live', 2);
    await proveEvidence(context, size);
    await proveExport(context, size, 'live');
    await proveBaseline(context);
    await proveThree(context, size);
    await proveOutputs(context, size);
    await proveArchive(context, size);
    await proveSort(context, size);
  }
  return { checked: SIZES.map(([size]) => size) };
}

env.FARMSLOT_PROJECTS_DIR = path.join(temporary, 'projects');
env.FARMSLOT_EVAL_DATASET_ROOT = path.join(temporary, 'bench');
await runProof('apps/command-center/scripts/evals-compare-proof-fixture.mts', STATE, prove);
