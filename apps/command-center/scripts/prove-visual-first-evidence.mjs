// Visual proof leads Run Detail, end to end on a private gateway and a real browser: captures
// render above cost, metadata and the pipeline although 140+ documents sort before them; a still
// and a recording open in the lightbox, a pair in its criterion's review; a run without captures
// says so on one line. Each screenshot is titled by its recorded step, or by its generated name,
// below the image, in Compare by AC and in the criterion's review; its agent preview copy is not shown again.
// Run: FARMSLOT_CDP_PORT=<port> node --import tsx apps/command-center/scripts/prove-visual-first-evidence.mjs
// WORKBENCH_PROOF_OUTPUT keeps screenshots and results.
import assert from 'node:assert/strict';

import { log, open, resize, runProof } from './lib/sessions-proof-stack.mjs';

const STATE = `const top=e=>e?Math.round(e.getBoundingClientRect().top):null;
  const proof=id('run-visual-proof');
  const tiles=ids('run-visual');
  const box=proof?.getBoundingClientRect();
  return {count:text(id('run-visual-count')),empty:text(id('run-visual-empty')),
    tiles:tiles.map(e=>{const i=e.querySelector('img'),v=e.querySelector('video');
      return {kind:e.dataset.kind,path:e.dataset.path,label:e.innerText.replace(/\\s+/g,' ').trim(),
        loaded:i?i.complete&&i.naturalWidth>0:v.readyState>0&&v.videoWidth>0,
        inside:e.getBoundingClientRect().left>=box.left&&e.getBoundingClientRect().right<=box.right}}),
    pairs:ids('run-visual-pair').map(e=>e.dataset.claim),
    tops:{proof:top(proof??id('run-visual-empty')),cost:top(id('run-cost')),
      pipeline:top(all.find(e=>e.tagName==='RUN-PIPELINE')),results:top(id('run-results'))},
    lightbox:all.filter(e=>shown(e)&&(e.naturalWidth>0||e.videoWidth>0)&&e.closest('.ml-stage')&&/^(IMG|VIDEO)$/.test(e.tagName)).map(e=>e.tagName),
    bars:ids('screenshot-bar').map(e=>({text:e.innerText.replace(/\\s+/g,' ').trim(),
      clear:all.filter(i=>shown(i)&&i.closest('.ml-stage,.ml-cmp-stage')&&i.tagName==='IMG')
        .every(i=>Math.min(...['.ml-stage,.ml-cmp-stage','.ml-body'].map(c=>i.closest(c).getBoundingClientRect().bottom))
          <=e.getBoundingClientRect().top+1),
      visible:e.getBoundingClientRect().bottom<=innerHeight&&e.getBoundingClientRect().right<=innerWidth+1&&
        [1,-1].every(d=>{const b=e.getBoundingClientRect();
          return !hit(b.left+b.width/2,d>0?b.top+3:b.bottom-3,e)})})),
    compared:all.filter(e=>shown(e)&&e.closest('.ws-ac-media')&&e.dataset.testid==='screenshot-caption')
      .map(e=>({ac:e.closest('[data-ac]')?.dataset.ac,text:e.innerText.replace(/\\s+/g,' ').trim()})),
    stills:all.filter(e=>shown(e)&&e.matches('.still.captioned')&&e.querySelector('img').naturalWidth>0)
      .map(e=>e.innerText.replace(/\\s+/g,' ').trim()),
    film:all.filter(e=>shown(e)&&e.matches('.ml-film-item')).map(e=>e.title),
    review:text(id('evidence-review-criterion'))};`;

const settled = (s) => s.tiles.length > 0 && s.tiles.every(({ loaded }) => loaded);
const titled = (state, pattern) =>
  state.bars.length > 0 && state.bars.some(({ text }) => pattern.test(text));
const RECORDED = /^Pass Wait for USDC token details Step 6\/12 · 1\.2 s · shot-3$/i;
const NAMED = /^Fail Show the swap quote Step 11$/i;
/** The caption never covers the app, and is on screen. */
function belowImage({ bars, film }) {
  assert.ok(
    bars.every(({ clear, visible }) => clear && visible),
    JSON.stringify(bars),
  );
  assert.ok(!film.some((title) => title.includes('agent-previews/')), JSON.stringify(film));
}
/** Each side of a pair says which step it shows. */
function comparedCaptions({ compared }) {
  for (const ac of [1, 2])
    for (const side of ['before', 'after'])
      assert.ok(
        compared.some(
          (row) =>
            row.ac === `AC-${ac}` && row.text.startsWith(`Show criterion ${ac} ${side} the fix ✓`),
        ),
        JSON.stringify(compared),
      );
}
const tile = (match) => `ids('run-visual').find(e=>${match})`;

function leads({ tops }) {
  assert.ok(tops.proof !== null && tops.cost !== null, JSON.stringify(tops));
  assert.ok(tops.proof < tops.cost && tops.cost < tops.pipeline && tops.pipeline < tops.results);
}

async function prove({ page, drive, runs }) {
  const { click, reach, shot } = drive;
  const address = `#run/${runs.captures}`;
  await resize(page, 1440, 900, false);
  await open({ page }, address);
  const wide = await reach((s) => settled(s) && s.pairs.length === 2, 'the captures', 90_000);
  leads(wide);
  assert.equal(wide.count, '11 screenshots · 2 videos');
  assert.deepEqual(wide.pairs, ['AC-1', 'AC-2']);
  assert.ok(wide.tiles.some(({ kind }) => kind === 'video'));
  assert.ok(wide.tiles.every(({ path, inside }) => inside && /\.(png|mp4)$/.test(path)));
  const label = (part) => wide.tiles.find(({ path }) => path.includes(part))?.label;
  assert.match(label('screen-1.png'), /Wait for USDC token details ✓ Step 6\/12/);
  assert.match(label('011-fail-'), /Show the swap quote ✗ Step 11/);
  assert.equal(label('screen-2.png'), 'screen-2.png');
  await shot('visual-first-1440');
  const compare = await reach((s) => s.compared.length >= 4, 'the captions in Compare by AC');
  comparedCaptions(compare);
  await drive.read(`all.find(e=>e.dataset?.ac==='AC-1').scrollIntoView({block:'center'});`);
  await shot('compare-by-ac-1440');
  log('1440x900');

  await click(tile(`e.dataset.path.endsWith('screen-1.png')`));
  belowImage(
    await reach((s) => s.lightbox.includes('IMG') && titled(s, RECORDED), 'the titled still'),
  );
  await shot('lightbox-still-1440');
  await open({ page }, address);
  await reach(settled, 'the captures for the named still', 60_000);
  await click(tile(`e.dataset.path.includes('011-fail-')`));
  belowImage(
    await reach(
      (s) => s.lightbox.includes('IMG') && titled(s, NAMED),
      'the still titled from its name',
    ),
  );
  await shot('lightbox-named-1440');
  await open({ page }, address);
  await reach(settled, 'the captures again', 60_000);
  await click(tile(`e.dataset.kind==='video'`));
  await reach((s) => s.lightbox.includes('VIDEO'), 'the recording in the lightbox');
  await shot('lightbox-video');
  await open({ page }, address);
  await reach((s) => settled(s) && s.pairs.length === 2, 'the pairs again', 60_000);
  await click(tile(`e.closest('[data-claim="AC-1"]')`));
  await reach(
    (s) => s.review === 'The balance row shows the new total.' && s.lightbox.length > 0,
    'the pair in its review',
  );
  await shot('pair-review');
  await open({ page }, `${address}?review=AC-2`);
  const reviewed = await reach(
    (s) => s.stills.length > 0 && s.lightbox.length > 0,
    'the titled stills of the criterion',
  );
  assert.match(reviewed.stills[0], /^Enter a valid amount ✓ Step 8\/12 · 1\.2 s · shot-5$/);
  await shot('criterion-stills');
  log('viewers');

  await resize(page, 390, 844, true);
  await open({ page }, address);
  const narrow = await reach((s) => settled(s) && s.pairs.length === 2, 'narrow', 60_000);
  leads(narrow);
  assert.ok(narrow.tiles.every(({ inside }) => inside));
  await drive.read(`id('run-visual-proof').scrollIntoView({block:'start'});`);
  await shot('visual-first-390');
  comparedCaptions(await reach((s) => s.compared.length >= 4, 'the captions at 390'));
  await drive.read(`all.find(e=>e.dataset?.ac==='AC-1').scrollIntoView({block:'start'});`);
  await shot('compare-by-ac-390');

  await click(tile(`e.dataset.path.endsWith('screen-1.png')`));
  belowImage(
    await reach(
      (s) => s.lightbox.includes('IMG') && titled(s, RECORDED),
      'the titled still at 390',
    ),
  );
  await shot('lightbox-still-390');

  await open({ page }, `#run/${runs.documents}`);
  const none = await reach((s) => s.empty.startsWith('No visual'), 'the empty line', 60_000);
  leads(none);
  assert.deepEqual(none.tiles, []);
  await shot('documents-only-390');
  log('390x844');
  return { wide, narrow, none };
}

await runProof('apps/command-center/scripts/visual-first-proof-fixture.mts', STATE, prove);
