// Nothing on the run list is cut off at the window's right edge, at both desktop sizes and with the
// sidebar open or closed. Widths are read inside the shadow roots: the shell hides its overflow, so
// the document's own scroll width never shows a cut-off control.
import assert from 'node:assert/strict';

import { log, open, resize } from './sessions-proof-stack.mjs';

/** The gap every control keeps from the edge of the list. */
const GUTTER = 8;

const FIT = `const list=all.find(e=>e.tagName==='RUN-LIST'&&shown(e));if(!list)return {};
  const edge=list.getBoundingClientRect().left+list.clientWidth;
  const bars=[...list.shadowRoot.querySelectorAll('.header,.toolbar,.search-row,.filter-bar')];
  const controls=bars.flatMap(e=>[...e.children]).filter(shown);
  const right=e=>Math.round(e.getBoundingClientRect().right);
  return {ready:ids('runs-ref').length>0,controls:controls.length,
    scrolls:[document.documentElement.scrollWidth-innerWidth,list.scrollWidth-list.clientWidth],
    cut:controls.filter(e=>right(e)>edge-${GUTTER}).map(e=>text(e)+' '+right(e)+'>'+edge),
    covered:[id('runs-all-sessions-link'),list.shadowRoot.querySelector('.new-run-btn'),id('global-filter-toggle')]
      .map(e=>{if(!e)return 'missing';const b=e.getBoundingClientRect();
        return b.right>innerWidth-${GUTTER}?'cut at '+b.right:hit(b.right-2,b.top+b.height/2,e);})};`;

export async function runListFits({ page, drive }, matrix) {
  const toggle = "document.querySelector('.fa-nav-toggle')";
  matrix.fits = [];
  for (const [width, height] of [
    [1280, 860],
    [1440, 900],
  ]) {
    await resize(page, width, height, false);
    // A filter in the address shows the shell's Filters button on a one-machine farm too.
    await open({ page }, '#runs?runsTab=all&projects=parity-proof');
    for (const sidebar of ['first', 'toggled']) {
      await drive.reach((s) => s.inventory && s.refs.length > 0, `run list ${width} ${sidebar}`);
      // The sidebar's width transition settles before anything is measured.
      await page.evaluate(
        'Promise.all(document.getAnimations().map(a=>a.finished.catch(()=>{}))).then(()=>true)',
      );
      const fit = await drive.read(FIT);
      await drive.shot(`run-list-${width}x${height}-${sidebar}`);
      assert.ok(fit.ready && fit.controls > 8, `controls measured: ${JSON.stringify(fit)}`);
      assert.deepEqual(
        [fit.scrolls, fit.cut, fit.covered],
        [[0, 0], [], ['', '', '']],
        `run list at ${width}x${height}, sidebar ${sidebar}`,
      );
      matrix.fits.push({ width, height, sidebar, controls: fit.controls });
      await drive.click(toggle);
    }
  }
  log('run list fits');
}
