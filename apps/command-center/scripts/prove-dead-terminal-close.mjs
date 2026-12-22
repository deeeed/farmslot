// A tiled tmux terminal that ends can be closed, end to end on the built bundle: a private gateway
// and node, two real tmux sessions opened from the Sessions rail, and one of them killed. Proves
// that a live tile has one close button, that the ended tile says so and closes from its body or
// its bar, and that a reload keeps it closed.
// Run: yarn --cwd apps/command-center/ui build
//      FARMSLOT_CDP_PORT=<port> node --import tsx apps/command-center/scripts/prove-dead-terminal-close.mjs
// WORKBENCH_PROOF_OUTPUT keeps screenshots and results.
import assert from 'node:assert/strict';

import { log, open, reload, resize, runProof, tmux } from './lib/sessions-proof-stack.mjs';

const STATE = `const panes=all.filter(e=>e.classList?.contains('split-pane')&&shown(e)).map(e=>{
    const view=e.querySelector('terminal-view');
    return {name:text(e.querySelector('.pane-arrange-name')),view:Boolean(view),
      state:e.querySelector('[data-worker-pane-state]')?.dataset.workerPaneState??null,
      body:text(e.querySelector('.empty-slot')),
      barClose:e.querySelectorAll('[data-testid=pane-arrange-close]').length,
      bodyClose:e.querySelectorAll('[data-testid=worker-pane-close]').length};});
  return {panes,rows:all.filter(e=>e.dataset?.session&&shown(e)).map(e=>e.dataset.session),
    saved:JSON.parse(localStorage.getItem('farmslot:split-view:worker-panes')??'[]').map(r=>r.session)};`;

const pane = (state, name) => state.panes.find((entry) => entry.name.includes(name));

async function prove({ page, drive }) {
  await resize(page, 1280, 860, false);
  const results = {};
  for (const [round, closeId] of ['worker-pane-close', 'pane-arrange-close'].entries()) {
    const doomed = `wb-doomed-${round}`;
    tmux('new-session', '-d', '-s', doomed, 'sleep 600');
    await open({ page }, '#sessions');
    for (const name of round === 0 ? ['wb-metro', doomed] : [doomed]) {
      await drive.click(`all.find(e=>e.dataset?.session==='${name}'&&shown(e))`);
      await drive.reach((s) => pane(s, name)?.view, `${name} is live`);
    }
    const live = await drive.reach((s) => s.panes.length === 2, 'two live tiles');
    assert.ok(live.panes.every((entry) => entry.view && entry.barClose + entry.bodyClose === 0));
    await drive.shot(`${round}-live`);

    tmux('kill-session', '-t', doomed);
    await open({ page }, '#sessions');
    const dead = await drive.reach((s) => pane(s, doomed)?.state === 'ended', 'ended tile');
    assert.deepEqual(pane(dead, doomed), {
      ...{ name: `${doomed} · 1:1`, view: false, state: 'ended' },
      ...{ body: 'Terminal session ended. Close', barClose: 1, bodyClose: 1 },
    });
    assert.ok(dead.saved.includes(doomed));
    await drive.shot(`${round}-ended`);

    await drive.click(`id('${closeId}')`);
    const closed = await drive.reach((s) => !pane(s, doomed), 'tile closed');
    assert.deepEqual(closed.saved, ['wb-metro'], 'saved panes follow');
    await reload({ page });
    const kept = await drive.reach((s) => pane(s, 'wb-metro')?.view, 'live tile after reload');
    assert.equal(kept.panes.length, 1, 'the ended tile stays closed');
    await drive.shot(`${round}-closed`);
    log(closeId, 'closed the ended tile for good');
    results[closeId] = { dead: pane(dead, doomed), saved: kept.saved };
  }
  return results;
}

await runProof('apps/command-center/scripts/sessions-workbench-proof-fixture.mts', STATE, prove, {
  built: true,
});
