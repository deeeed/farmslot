// The cases list of `#evals` with 600 trials: grouping by case or batch, what each relaunch changed,
// folding, the jump to a case, and scrolling with only the rows near the viewport rendered. Real
// wheel, clicks and keys against a private gateway, desktop and phone, dark and light.
// Run: FARMSLOT_CDP_PORT=<port> node --import tsx apps/command-center/scripts/prove-evals-live.mjs
// WORKBENCH_PROOF_OUTPUT keeps screenshots and results.
import assert from 'node:assert/strict';

import { checked, SIZES, test } from './lib/evals-dataset-reads-proof.mjs';
import { log, open, reload, resize, runProof, until } from './lib/sessions-proof-stack.mjs';

const LIVE = '#evals?view=results&evalMode=live';
const STATE = `const list=all.find(e=>e.matches?.('.eval-scroll')&&shown(e));
  const bar=list?.querySelector('.eval-sticky');
  const jump=id('eval-live-jump');
  const top=list?.getBoundingClientRect().top??0;
  return {total:Number(id('eval-live-controls')?.dataset.total??0),rows:Number(id('eval-live-list')?.dataset.rows??0),
    cards:ids('eval-live-trial').length,groups:ids('eval-live-group').map(text),
    strips:ids('eval-relaunch').map(text),jump:jump?.selectedOptions[0]?.textContent.replace(/\\s+/g,' ').trim(),
    options:[...jump?.options??[]].filter(e=>e.value).length,scroll:list?.scrollTop??0,room:(list?.scrollHeight??0)-(list?.clientHeight??0),
    headings:ids('eval-live-group').map(e=>({title:text(e.querySelector('.fold')),
      below:e.getBoundingClientRect().top-top-(bar?.offsetHeight??0)})),
    hint:text(id('evals-results-hint')),fold:text(id('eval-live-fold-all')),
    detail:all.some(e=>e.tagName==='RUN-DETAIL'&&shown(e)),
    barShare:(bar?.offsetHeight??0)/(list?.clientHeight||1),
    wide:all.filter(e=>shown(e)&&e.closest?.('.evals-page,.eval-scroll')&&e.getBoundingClientRect().right>innerWidth+1)
      .map(e=>e.tagName+'.'+e.className),
    sideways:list&&list.scrollWidth>list.clientWidth+1?1:0};`;

/** What the page's main thread has spent so far, in milliseconds. */
async function metrics(page) {
  const { metrics: list } = await page.session.call('Performance.getMetrics');
  return Object.fromEntries(list.map(({ name, value }) => [name, value * 1000]));
}

async function wheel(page, at, ms, delta) {
  const end = Date.now() + ms;
  for (let turn = 0; Date.now() < end; turn += 1)
    await page.session.call('Input.dispatchMouseEvent', {
      type: 'mouseWheel',
      ...at,
      deltaX: 0,
      deltaY: delta(turn),
    });
}

/** Turns the wheel for two seconds, noting each frame and whether a row filled the list's middle. */
async function scrollThrough({ drive, page }, size) {
  await drive.read(`const list=all.find(e=>e.matches?.('.eval-scroll')&&shown(e));
    const b=list.getBoundingClientRect(),x=b.left+b.width/2,y=b.top+b.height*0.75;
    const seen=window.__frames={gaps:[],long:[],blank:0,cards:0,going:true};let last=performance.now();
    new PerformanceObserver(l=>seen.long.push(...l.getEntries().map(e=>Math.round(e.duration)))).observe({type:'longtask'});
    const root=list.getRootNode();
    const step=now=>{seen.gaps.push(now-last);last=now;
      seen.blank+=root.elementsFromPoint(x,y).some(e=>e.matches('.windowed-row'))?0:1;
      seen.cards=Math.max(seen.cards,root.querySelectorAll('[data-testid=eval-live-trial]').length);
      if(seen.going)requestAnimationFrame(step);};requestAnimationFrame(step);return true;`);
  const at = await drive.read(`const list=all.find(e=>e.matches?.('.eval-scroll')&&shown(e));
    const b=list.getBoundingClientRect();return {x:b.left+b.width/2,y:b.top+b.height*0.75};`);
  // A nudge back and forth mounts no row: its frame gaps are the browser's own.
  await wheel(page, at, 600, (turn) => (turn % 2 ? -20 : 20));
  const baseline = await drive.read(`const seen=window.__frames;
    const gaps=seen.gaps.slice(1).sort((a,b)=>a-b);seen.gaps=[];seen.long=[];
    return [0.5,0.95].map(q=>Math.round(gaps[Math.floor(gaps.length*q)]));`);
  const before = (await drive.state()).scroll;
  await page.session.call('Performance.enable');
  const start = await metrics(page);
  await wheel(page, at, 2000, () => 240);
  const end = await metrics(page);
  const frames = await drive.read('window.__frames.going=false;return window.__frames;');
  const { scroll, room } = await drive.state();
  const gaps = frames.gaps.slice(1).sort((a, b) => a - b);
  const result = {
    size,
    scrolled: Math.round(scroll - before),
    room: Math.round(room),
    frames: gaps.length,
    medianMs: Math.round(gaps[Math.floor(gaps.length / 2)]),
    p95Ms: Math.round(gaps[Math.floor(gaps.length * 0.95)]),
    maxMs: Math.round(gaps.at(-1)),
    longTasks: frames.long,
    scriptMs: Math.round(end.ScriptDuration - start.ScriptDuration),
    layoutMs: Math.round(end.LayoutDuration - start.LayoutDuration),
    styleMs: Math.round(end.RecalcStyleDuration - start.RecalcStyleDuration),
    taskMsPerFrame: Math.round((end.TaskDuration - start.TaskDuration) / gaps.length),
    paintBaselineMs: baseline,
    blankFrames: frames.blank,
    mostCards: frames.cards,
  };
  log('scroll', JSON.stringify(result));
  assert.ok(result.scrolled > 2000, 'the wheel moves the list');
  assert.equal(result.blankFrames, 0, 'no frame shows an empty list');
  assert.ok(result.mostCards < 90, `${result.mostCards} cards stay rendered`);
  // Headless Chrome paints in software, so frame gaps are reported beside a wheel that renders
  // nothing new; what the page itself spends on a frame is what has to stay small.
  assert.ok(result.taskMsPerFrame <= 16, `${result.taskMsPerFrame} ms of work in a frame`);
  assert.ok(Math.max(0, ...frames.long) < 100, `long tasks: ${frames.long}`);
  return result;
}

/** Picks an option of the focused list by typing, as a keyboard user does. */
async function jumpTo({ drive, page }, name) {
  await drive.read(`${test('eval-live-jump')}.focus()`);
  for (const text of name)
    await page.session.call('Input.dispatchKeyEvent', { type: 'char', text, key: text });
}

async function proveCase(context, size) {
  const { drive, runs } = context;
  await open(context, LIVE);
  const first = await drive.reach((s) => s.total === runs.total && s.cards > 0, 'every trial');
  assert.equal(first.options, runs.cases, 'one group for each case');
  assert.match(first.groups[0], /\d+ trials in \d+ batches/);
  assert.match(first.hint, /what changed on each relaunch/);
  for (const change of [
    /Skills main@1{7} → main@2{7}/,
    /Recipes core → assets \+ core/,
    /^Same setup as run [0-9a-f]{8}$/,
    // A phone renders only the first few trials.
    ...(size.startsWith('desktop') ? [/Recipes default → core/, /Effort high → xhigh/] : []),
  ])
    assert.ok(
      first.strips.some((strip) => change.test(strip)),
      `${change} among ${first.strips}`,
    );
  assert.ok(first.cards < 90, `${first.cards} of ${runs.total} cards rendered`);
  assert.ok(first.barShare < 0.5, `the bar leaves half the list: ${first.barShare}`);
  await checked(context, `${size}-by-case`);

  const scroll = await scrollThrough(context, size);
  await checked(context, `${size}-scrolled`);

  await jumpTo(context, 'example/shop#131');
  const jumped = await drive.reach(
    (s) =>
      s.headings.some(({ title, below }) => /order type 31$/.test(title) && Math.abs(below) <= 2),
    'the case is right below the bar',
  );
  assert.match(jumped.jump, /^example\/shop#131/);
  await checked(context, `${size}-jump`);
  return scroll;
}

async function proveFolds(context, size) {
  const { drive, runs } = context;
  await open(context, LIVE);
  await drive.reach((s) => s.total === runs.total && s.cards > 0, 'every trial');
  await drive.click(test('eval-live-fold-all'));
  const folded = await drive.reach((s) => s.rows === runs.cases && !s.cards, 'only headings');
  assert.equal(folded.fold, 'Expand all');
  await checked(context, `${size}-folded`);
  await drive.click(test('eval-live-fold'));
  const one = await drive.reach((s) => s.cards > 0 && s.rows > runs.cases, 'one case open');
  assert.match(one.hash, /evalGroups=closed&evalFlip=/);
  await reload(context);
  await drive.reach((s) => s.rows === one.rows && s.cards > 0, 'folds survive a reload');
  // The folded case at the top can be picked too.
  await drive.click(test('eval-live-fold-all'));
  const none = await drive.reach((s) => !s.cards || s.fold === 'Expand all', 'all folded again');
  assert.match(none.jump, /^Jump to a case/);
  const [, type] = /order type (\d+)$/.exec(none.headings[0].title);
  await jumpTo(context, `example/shop#1${type}`);
  await drive.reach((s) => s.cards > 0 && s.headings[0].title.endsWith(type), 'the top case opens');
  // Going to a folded case opens it.
  // A list keeps what was typed for a second, and these keys start another search.
  await new Promise((resolve) => setTimeout(resolve, 1200));
  await jumpTo(context, 'example/shop#120');
  await drive.reach(
    (s) =>
      s.headings.some(({ title, below }) => /order type 20$/.test(title) && Math.abs(below) <= 2),
    'a folded case opens in place',
  );
  await drive.click(test('eval-live-group-by-batch'));
  const batch = await drive.reach((s) => s.options === runs.total, 'one group for each batch');
  assert.match(batch.hash, /evalGroup=batch/);
  assert.doesNotMatch(batch.hash, /evalFlip|evalGroups/);
  await checked(context, `${size}-by-batch`);
}

/** The card that opened a run is there to take the keyboard back, however far the list went. */
async function proveOpen(context, size) {
  const { drive, page } = context;
  await open(context, LIVE);
  await drive.reach((s) => s.cards > 0, 'the list');
  await drive.click(test('eval-open-trial'));
  const opened = await drive.reach((s) => s.detail && /run=/.test(s.hash), 'the run beside it');
  const runId = new URLSearchParams(opened.hash.split('?')[1]).get('run');
  if (size.startsWith('desktop')) {
    await drive.read(`all.find(e=>e.matches?.('.eval-scroll')&&shown(e)).scrollTop=9000`);
    await drive.reach((s) => s.scroll > 8000, 'far from the open run');
    await checked(context, `${size}-open`);
  }
  await page.session.call('Input.dispatchKeyEvent', {
    type: 'keyDown',
    key: 'Escape',
    code: 'Escape',
  });
  await page.session.call('Input.dispatchKeyEvent', {
    type: 'keyUp',
    key: 'Escape',
    code: 'Escape',
  });
  const focused = () =>
    drive.read(`let a=document.activeElement;while(a?.shadowRoot?.activeElement)a=a.shadowRoot.activeElement;
        return a?.dataset?.rowId===${JSON.stringify(runId)};`);
  await until(focused, 'the card has the keyboard again');
  // The list is wider now, so its cards wrap into other rows; the card keeps the keyboard.
  await new Promise((resolve) => setTimeout(resolve, 400));
  assert.ok(await focused(), 'the card keeps the keyboard once the list has its new width');
  // A link to a run far down the list brings its card into view.
  if (!size.startsWith('desktop')) return;
  const far = context.runs.ids[20];
  await open(context, `${LIVE}&run=${far}`);
  await until(
    () =>
      drive.read(`const e=all.find(e=>e.dataset?.rowId===${JSON.stringify(far)});if(!e)return false;
        const b=e.getBoundingClientRect();return b.top>0&&b.bottom<innerHeight;`),
    'the linked run is in view',
  );
}

async function prove(context) {
  const scrolls = [];
  for (const scheme of ['dark', 'light'])
    for (const [size, width, height] of SIZES) {
      await resize(context.page, width, height, size === 'phone');
      await context.page.session.call('Emulation.setEmulatedMedia', {
        features: [{ name: 'prefers-color-scheme', value: scheme }],
      });
      const name = `${size}-${scheme}`;
      scrolls.push(await proveCase(context, name));
      await proveFolds(context, name);
      if (scheme === 'dark') await proveOpen(context, name);
    }
  return { scrolls };
}

await runProof('apps/command-center/scripts/evals-live-proof-fixture.mts', STATE, prove);
