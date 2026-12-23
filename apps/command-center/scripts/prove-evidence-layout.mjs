// Compare by AC in Run Detail, end to end on a private gateway and a real browser: the output
// review shows the latest valid attempt rather than the baseline, one card per visual criterion,
// one line per code-only one; a bug fix shows Before beside After; unlinked media shows thumbnails.
// Run: FARMSLOT_CDP_PORT=<port> node --import tsx apps/command-center/scripts/prove-evidence-layout.mjs
// WORKBENCH_PROOF_OUTPUT keeps screenshots and results.
import assert from 'node:assert/strict';

import { log, open, resize, runProof } from './lib/sessions-proof-stack.mjs';

const STATE = `const compare=id('compare-by-ac');
  const inside=e=>[...(compare?.querySelectorAll(e)??[])].filter(shown);
  const corner=e=>{const c=document.createElement('canvas').getContext('2d');
    c.drawImage(e,2,2,1,1,0,0,1,1);return [...c.getImageData(0,0,1,1).data].slice(0,3).join()};
  const image=e=>{const loaded=e.complete&&e.naturalWidth>0;return {loaded,color:loaded&&corner(e)}};
  const panel=all.find(e=>e.dataset?.panel==='run-acceptance');
  return {compare:!!compare,
    rows:inside('[data-ac]').map(e=>({ac:e.dataset.ac,layout:e.dataset.acLayout,opened:e.querySelector('details')?.open,
      height:Math.round(e.getBoundingClientRect().height),images:[...e.querySelectorAll('img')].map(image),
      sides:[...e.querySelectorAll('[data-comparison-side]')].map(s=>({role:s.dataset.comparisonSide,
        x:Math.round(s.getBoundingClientRect().x),y:Math.round(s.getBoundingClientRect().y)}))})),
    dashed:inside('*').filter(e=>getComputedStyle(e).borderTopStyle==='dashed').length,
    prose:/No qualified|No AC-bound|Evidence replaced/.test(text(compare)),
    strip:inside('[data-testid="comparison-fallback-media"] img').map(image),
    unassigned:text(inside('[data-comparison-filter="unassigned"]')[0]),
    filter:inside('[aria-pressed="true"]').map(text),
    acceptance:panel?.dataset.open,ledgerRows:ids('acceptance-panel').length,
    lightbox:all.filter(e=>e.tagName==='IMG'&&e.closest('.ml-stage')).map(image)};`;

const loaded = (images) => images.length > 0 && images.every((image) => image.loaded);
const layouts = (state) => state.rows.map(({ ac, layout }) => `${ac}:${layout}`);

/** The seeded color of the latest attempt's still for one criterion. */
const resultColor = (ac) => `20,${70 + 40 * ac},90`;

async function prove({ page, drive, runs }) {
  const { click, reach, shot } = drive;
  const results = {};
  const shotAt = async (ac, name) => {
    await drive.read(`all.find(e=>e.dataset?.ac==='${ac}').scrollIntoView({block:'center'});`);
    await shot(name);
  };

  await resize(page, 1280, 1000, false);
  await open({ page }, `#run/${runs.feature}`);
  const feature = await reach(
    (s) => s.rows.length === 5 && loaded(s.rows.flatMap((row) => row.images)),
    'feature criteria',
    90_000,
  );
  assert.deepEqual(layouts(feature), [
    'AC-1:proof',
    'AC-2:proof',
    'AC-3:proof',
    'AC-4:compact',
    'AC-5:compact',
  ]);
  feature.rows.slice(0, 3).forEach((row, index) => {
    // Media loads as blobs, so the seeded color tells this attempt's still from the baseline's.
    assert.deepEqual(
      row.images.map(({ color }) => color),
      [resultColor(index + 1)],
    );
  });
  assert.equal(feature.dashed, 0);
  assert.equal(feature.prose, false);
  assert.deepEqual(feature.strip, []);
  // Only the baseline attempt's own still is left without a criterion.
  assert.equal(feature.unassigned, 'Unassigned (1)');
  // The criteria are listed once: the lower panel is only its summary header.
  assert.deepEqual([feature.acceptance, feature.ledgerRows], ['false', 0]);
  await shotAt('AC-1', 'feature');
  await click(`all.find(e=>e.dataset?.ac==='AC-1').querySelector('.ws-ac-media button')`);
  await reach((s) => loaded(s.lightbox), 'fullscreen proof');
  await shot('feature-fullscreen');
  results.feature = feature;
  log('feature run');

  await open({ page }, `#run/${runs.unlinked}`);
  const unlinked = await reach((s) => s.rows.length === 5 && loaded(s.strip), 'thumbnails', 90_000);
  assert.ok(unlinked.rows.every((row) => row.layout === 'compact'));
  assert.deepEqual(
    unlinked.strip.map(({ color }) => color),
    [...[1, 2, 3].map(resultColor), '120,30,30'],
    'this attempt first, then the baseline',
  );
  assert.equal(unlinked.unassigned, 'Unassigned (4)');
  assert.equal(unlinked.dashed, 0);
  await shotAt('AC-5', 'unlinked');
  await click(`all.find(e=>e.dataset?.ac==='AC-5').querySelector('summary')`);
  await reach((s) => s.rows[4].opened, 'the full criterion');
  results.unlinked = unlinked;
  log('unlinked media');

  await open({ page }, `#run/${runs.bugFix}`);
  const fix = await reach(
    (s) => s.rows.length === 5 && loaded(s.rows.flatMap((row) => row.images)),
    'bug fix criteria',
    90_000,
  );
  assert.deepEqual(layouts(fix), [
    'AC-1:pair',
    'AC-2:pair',
    'AC-3:proof',
    'AC-4:compact',
    'AC-5:compact',
  ]);
  for (const row of fix.rows.slice(0, 2)) {
    const [before, after] = row.sides;
    assert.deepEqual([before.role, after.role], ['before', 'after']);
    assert.ok(before.y === after.y && before.x < after.x, 'Before sits left of After');
    assert.deepEqual(
      row.images.map(({ color }) => color),
      ['150,40,40', '30,120,60'],
    );
  }
  assert.deepEqual(
    fix.rows[2].sides.map(({ role }) => role),
    ['after'],
  );
  assert.equal(fix.dashed, 0);
  await shotAt('AC-1', 'bug-fix');
  results.bugFix = fix;

  await resize(page, 414, 896, true);
  const narrow = await reach(
    ({ rows }) => rows.length === 5 && rows[0].sides[0].y < rows[0].sides[1].y,
    'the pair stacked',
  );
  assert.equal(narrow.rows[0].sides[0].x, narrow.rows[0].sides[1].x);
  await shot('bug-fix-narrow');
  log('bug fix');
  return results;
}

await runProof('apps/command-center/scripts/evidence-layout-proof-fixture.mts', STATE, prove);
