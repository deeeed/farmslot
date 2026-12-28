// Checklist steps open and stay open in Slot View and Run details, a run's step progress lists every
// step while the worker fixes a review, and Back and Forward keys move between screens. End to end:
// a private gateway, real clicks and real key presses at 1440x900 and 390x844.
// Run: FARMSLOT_CDP_PORT=<port> node --import tsx apps/command-center/scripts/prove-checklist-history.mjs
// WORKBENCH_PROOF_OUTPUT keeps screenshots and results.
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import { keyboard, pressHistory } from './lib/proof-keyboard.mjs';
import {
  env,
  log,
  open,
  reload,
  resize,
  runProof,
  temporary,
} from './lib/sessions-proof-stack.mjs';

// Slot status lives in the farm root; this one is thrown away with the proof.
env.FARMSLOT_ROOT = path.join(temporary, 'farm');
// What the gateway looks for to accept FARMSLOT_ROOT.
for (const marker of ['CLAUDE.md', 'scripts/dev.sh', 'services/gateway/package.json']) {
  mkdirSync(path.dirname(path.join(env.FARMSLOT_ROOT, marker)), { recursive: true });
  writeFileSync(path.join(env.FARMSLOT_ROOT, marker), '');
}
env.CHECKLIST_PROOF_MACHINE = hostname();

/** The last element on screen with exactly this text. */
const leaf = (label) =>
  `all.filter(e=>shown(e)&&!e.children.length&&e.textContent.trim()===${JSON.stringify(label)}).at(-1)`;

const STATE = `const trackers=all.filter(e=>e.tagName==='PROGRESS-TRACKER'&&shown(e));
  const steps=trackers.flatMap(e=>[...e.shadowRoot.querySelectorAll('details.step-detail')]);
  const runner=all.find(e=>e.classList?.contains('meta-item')&&shown(e)&&text(e).startsWith('Runner '));
  const value=runner?.querySelector('.meta-value');
  const words=value?document.createRange():null;words?.selectNodeContents(value);
  return {trackers:trackers.length,steps:steps.length,open:steps.flatMap((e,i)=>e.open?[i+1]:[]),
    carets:steps.flatMap((e,i)=>e.querySelector('.step-caret').textContent==='\\u25BE'?[i+1]:[]),
    counts:trackers.map(e=>text(e.shadowRoot.querySelector('.phase-count'))).join(),
    strips:all.filter(e=>e.tagName==='RUN-CHECKLIST-PROGRESS'&&shown(e)&&e.getRootNode().host?.tagName==='RUN-PIPELINE').length,
    panel:all.find(e=>e.dataset?.panel==='run-step-progress'&&shown(e))?.dataset.open??'',
    run:all.find(e=>e.tagName==='RUN-DETAIL'&&shown(e))?.run?.id??'',
    slot:all.find(e=>e.tagName==='SLOT-VIEW')?.slotId??'',
    ready:Boolean(all.find(e=>e.tagName==='SLOT-VIEW')?._fileUrlReady),
    runner:text(value),runnerCut:runner?Math.max(0,Math.ceil(words.getBoundingClientRect().right-runner.getBoundingClientRect().right)):-1,
    file:Boolean(${leaf('app.ts')})};`;

const step = (index) =>
  `all.filter(e=>e.tagName==='PROGRESS-TRACKER'&&shown(e)).flatMap(e=>[...e.shadowRoot.querySelectorAll('details.step-detail > summary')])[${index - 1}]`;
const PANEL = `all.find(e=>e.dataset?.panel==='run-step-progress'&&shown(e))?.querySelector('button')`;

/** Checks one more box of the slot's checklist, as its worker would. */
function tick(slot) {
  const file = path.join(temporary, slot, '.task/dev/proof/REVIEW-FIX.md');
  writeFileSync(file, readFileSync(file, 'utf8').replace('- [ ]', '- [x]'));
}

/** The steps open now, still open after three seconds of renders. */
async function staysOpen({ drive }, open, label) {
  await drive.reach((s) => String(s.open) === String(open), label, 5_000);
  await delay(3_000);
  const later = await drive.state();
  assert.deepEqual([later.open, later.carets], [open, open], `${label}, and it stays`);
}

async function slotTask(ctx, size, slot) {
  const { page, drive } = ctx;
  await open(ctx, `#slot/${slot}?tab=task`);
  await drive.reach((s) => s.ready && s.steps === 8, 'the Task tab lists its steps');
  // The phone shows one part at a time, so only the wide view has the files beside the steps.
  const folder = !size.startsWith('390');
  if (folder) await drive.click(leaf('src'));
  if (folder) await drive.click(leaf('ui'));
  if (folder) await drive.reach((s) => s.file, 'a folder in a folder opens');
  await drive.click(step(2));
  await staysOpen(ctx, [2], 'a step opens');
  if (folder) assert.ok((await drive.state()).file, 'and both folders stay open');
  await drive.click(step(4));
  await staysOpen(ctx, [2, 4], 'a second step opens');
  await drive.shot(`slot-task-${size}`);
  const before = await drive.state();
  tick(slot);
  await drive.reach((s) => s.counts !== before.counts, 'the worker checks a box', 60_000);
  await staysOpen(ctx, [2, 4], 'steps stay open as the worker goes on');
  await drive.click(step(2));
  await staysOpen(ctx, [4], 'a step closes');
  await reload({ page });
  await drive.reach((s) => s.ready && String(s.open) === '4', 'a reload keeps the open step');
}

async function runProgress(ctx, size) {
  const { page, drive, runs } = ctx;
  const [first, second] = [runs['check-a'], runs['check-b']];
  await open(ctx, `#runs?run=${first}`);
  const full = (run) => (s) =>
    s.run === run && s.panel === 'true' && s.trackers === 1 && s.steps === 8 && s.strips === 0;
  await drive.reach(full(first), 'step progress lists every step');
  await page.evaluate(`location.hash='#runs?run=${second}'`);
  await drive.reach(full(second), 'and for the next run');
  await drive.click(PANEL);
  await drive.reach((s) => s.panel === 'false' && s.trackers === 0, 'the panel closes');
  await drive.click(PANEL);
  await drive.reach(full(second), 'and opens with every step');
  await drive.click(step(3));
  await staysOpen(ctx, [3], 'a step of the run opens');
  await drive.shot(`run-progress-${size}`);
  await drive.click(`all.find(e=>e.classList?.contains('meta-label')&&text(e)==='Runner')`);
  const { runner, runnerCut } = await drive.state();
  assert.equal(runner, 'pi/localsparks/NemoChonk-Flash-422B-s1234');
  assert.equal(runnerCut, 0, 'the runner fits its card');
  await drive.shot(`run-header-${size}`);
}

const SCREENS = [
  ...['runs', 'evals', 'native', 'plan', 'sessions', 'config', 'fleet', 'prs', 'decisions'],
  ...['backlog', 'roadmap', 'analytics', 'devices', 'drops', 'copilot', 'dispatch', 'doctor'],
];
const screen = (hash) => {
  const [route, query] = hash.split('?');
  return `${route} ${new URLSearchParams(query).get('run') ?? ''}`;
};

/** Goes through the screens, opens a panel on the last, then goes back and forward with the keys. */
async function historyKeys(ctx, size) {
  const { page, drive, runs } = ctx;
  const at = () => page.evaluate('location.hash');
  await open(ctx, '#home');
  await delay(1_000);
  const visited = [await at()];
  for (const route of [
    ...SCREENS.map((name) => `#${name}`),
    `#runs?run=${runs['check-a']}`,
    '#slot/check-a?tab=task',
    `#runs?run=${runs['check-b']}`,
  ]) {
    await page.evaluate(`location.hash=${JSON.stringify(route)}`);
    // Long enough for what a screen writes to the address once it has loaded.
    await delay(700);
    visited.push(await at());
  }
  await drive.click(PANEL);
  await drive.click(PANEL);
  await drive.click(step(1));
  const back = visited.slice(0, -1).reverse();
  const forward = visited.slice(1);
  const wrong = [];
  for (const [key, held, order] of [
    ['[', 'Meta', back],
    [']', 'Meta', forward],
    ['ArrowLeft', 'Alt', back],
    ['ArrowRight', 'Alt', forward],
  ])
    for (const expected of order) {
      const from = await at();
      // Alt with an arrow belongs to a terminal that has the focus, so the operator leaves it first.
      if (held === 'Alt') await keyboard(page).press('Escape', 8);
      await pressHistory(page, key, held);
      const deadline = Date.now() + 2_000;
      while ((await at()) === from && Date.now() < deadline) await delay(30);
      await delay(150);
      const actual = await at();
      if (screen(actual) !== screen(expected))
        wrong.push(`${held}+${key}: expected ${expected}, at ${actual}`);
    }
  assert.deepEqual(wrong, [], 'each press moves one screen');
  await drive.shot(`history-${size}`);
}

async function prove({ page, drive, runs, signIn, token }) {
  const failures = [];
  const checked = [];
  const sizes = [
    [1440, 900, 'check-a'],
    [390, 844, 'check-b'],
  ];
  const parts = { 'slot task': slotTask, 'run progress': runProgress, history: historyKeys };
  const jobs = sizes.flatMap((size) => Object.entries(parts).map((part) => [...size, ...part]));
  // Each part has its own signed-in browser, so they run side by side.
  const views = [{ page, drive }];
  while (views.length < jobs.length) views.push(await signIn(token));
  await Promise.all(
    jobs.map(async ([width, height, slot, name, run], index) => {
      const size = `${width}x${height}`;
      try {
        await resize(views[index].page, width, height, width < 500);
        await run({ ...views[index], runs }, size, slot);
        checked.push(`${name} ${size}`);
        log(`ok ${name} ${size}`);
      } catch (error) {
        failures.push(
          `${name} ${size}: ${error.message}`,
          ...(Array.isArray(error.actual) ? error.actual : []),
        );
        log(`FAILED ${name} ${size}`, error.message);
      }
    }),
  );
  assert.deepEqual(failures, []);
  return { checked };
}

await runProof('apps/command-center/scripts/checklist-history-proof-fixture.mts', STATE, prove, {
  slots: ['check-a', 'check-b'].map((id) => ({
    id,
    enabled: true,
    session: id,
    repo: path.join(temporary, id),
  })),
});
