// A run's recipe evidence, end to end: a private gateway, a slot, a project whose recipe hook really
// runs, real clicks and reloads. Each attempt's screenshots carry the titles its own manifest records. Addresses of the former Slot View recipe drawer open the same
// evidence in the run, and a replay started there shows its own new attempt.
// Run: FARMSLOT_CDP_PORT=<port> node --import tsx apps/command-center/scripts/prove-run-recipe-evidence.mjs
// WORKBENCH_PROOF_OUTPUT keeps screenshots and results.
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import path from 'node:path';

import {
  env,
  log,
  open,
  reload,
  resize,
  runProof,
  temporary,
  tmux,
  until,
} from './lib/sessions-proof-stack.mjs';

const SLOT = 'recipe-slot';
const DECIDED_SLOT = 'decided-slot';
const FIRST = 'artifacts/recipe-runs/first';
const CHECK = 'artifacts/screenshots/check.png';
// Slot status and the project live in the farm root; this one is thrown away with the proof.
env.FARMSLOT_ROOT = path.join(temporary, 'farm');
for (const marker of ['CLAUDE.md', 'scripts/dev.sh', 'services/gateway/package.json']) {
  mkdirSync(path.dirname(path.join(env.FARMSLOT_ROOT, marker)), { recursive: true });
  writeFileSync(path.join(env.FARMSLOT_ROOT, marker), '');
}
env.RECIPE_PROOF_MACHINE = hostname();

const STATE = `const recipe=all.find(e=>e.tagName==='RUN-RECIPE-EVIDENCE'&&shown(e));
  const viewer=recipe?.shadowRoot.querySelector('media-lightbox');
  const slot=all.find(e=>e.tagName==='SLOT-VIEW');
  const loaded=e=>walk(e.shadowRoot??e).some(i=>i.tagName==='IMG'&&shown(i)&&i.naturalWidth>0);
  return {run:recipe?.run?.id??'',slot:slot?.slotId??'',slotRun:slot?._linkedRun?.id??'',
    slotReady:Boolean(slot?._fileUrlReady),
    attempts:ids('run-recipe-attempt').map(e=>e.dataset.attempt),
    attempt:ids('run-recipe-attempt').find(e=>e.getAttribute('aria-pressed')==='true')?.dataset.attempt??'',
    file:id('run-recipe-preview')?.dataset.path??'',preview:Boolean(id('run-recipe-preview')&&loaded(id('run-recipe-preview'))),
    note:text(id('run-recipe-preview')),
    viewer:viewer?.open?viewer.items[viewer.selectedIndex]?.path??'?':'',viewerShown:Boolean(viewer?.open&&loaded(viewer)),
    titles:recipe?walk(recipe.shadowRoot).filter(e=>shown(e)&&e.matches('.ws-evidence-card')).map(e=>e.innerText.replace(/\\s+/g,' ')):[],
    missing:Boolean(id('run-recipe-attempt-missing')),fileMissing:Boolean(id('run-recipe-artifact-missing')),
    replay:Boolean(id('run-recipe-replay')),blocked:text(id('run-recipe-replay-blocked')),
    definition:text(id('run-recipe-definition')),graph:all.some(e=>e.tagName==='RECIPE-GRAPH'&&shown(e)),
    log:text(all.find(e=>e.tagName==='RECIPE-OUTPUT-PANEL'&&shown(e))),body:text(recipe).length,
    top:recipe?Math.round(recipe.getBoundingClientRect().top):-1,
    recipe:recipe?.shown?.recipeJson??'',
    awaited:Boolean(id('run-recipe-awaited'))};`;

/** The evidence an address names is brought to the top part of the page. */
const inView = (s) => s.top >= 0 && s.top < 300;

const testid = (name) => `id(${JSON.stringify(name)})`;
const attemptButton = (id) =>
  `ids('run-recipe-attempt').find(e=>e.dataset.attempt===${JSON.stringify(id)})`;
const button = (label) =>
  `all.find(e=>e.tagName==='BUTTON'&&e.textContent.trim()===${JSON.stringify(label)}&&shown(e))`;

async function proveLinks({ page, drive, runs }) {
  const { reach, click, shot } = drive;
  const picks = `recipeRun=${encodeURIComponent(FIRST)}&recipeNode=check&recipeArtifact=${encodeURIComponent(CHECK)}`;
  const run = `#run/${runs.run}?panel=evidence&tab=evidence`;
  const picked = (s) => s.run === runs.run && s.attempt === FIRST && s.file === CHECK && s.preview;

  await open({ page }, `#slot/${SLOT}?runId=${runs.run}&${picks}&recipeViewer=1`);
  const linked = await reach((s) => picked(s) && s.viewerShown, 'an old viewer link');
  assert.ok(linked.hash.startsWith(run), linked.hash);
  assert.equal(linked.viewer, CHECK, 'the viewer shows the linked file');
  assert.equal(linked.slot, '', 'Slot View is gone');
  await shot('1-old-viewer-link');
  await page.session.call('Input.dispatchKeyEvent', {
    type: 'keyDown',
    key: 'Escape',
    code: 'Escape',
    windowsVirtualKeyCode: 27,
  });
  const closed = await reach((s) => picked(s) && !s.viewer, 'Escape closes the viewer');
  assert.ok(!closed.hash.includes('recipeViewer'), closed.hash);
  await reload({ page });
  await reach((s) => picked(s) && !s.viewer && inView(s), 'a reload keeps the pick');
  await shot('2-same-evidence');
  log('old link with a run');

  await open({ page }, `#slot/${SLOT}?${picks}`);
  const own = await reach(picked, "an old link without a run opens the slot's run");
  assert.ok(own.hash.startsWith(run), own.hash);
  await open({ page }, `#slot/${SLOT}?reviewDrawer=recipe`);
  await reach(
    (s) => s.run === runs.run && s.attempts.length === 2 && inView(s),
    'a drawer link opens Recipe',
  );
  await open({ page }, `#slot/${SLOT}`);
  await page.evaluate(
    `location.hash=${JSON.stringify(`#slot/${SLOT}?runId=${runs.run}&${picks}`)}`,
  );
  await reach(picked, 'an old link followed inside the app');
  await page.evaluate('history.back()');
  await reach((s) => s.slot === SLOT && s.slotRun === runs.run && s.slotReady, 'and Back returns');
  await open({ page }, `#slot/${SLOT}?runId=${runs.run}&reviewDrawer=primary&tab=info`);
  const kept = await reach((s) => s.slot === SLOT && s.slotReady, 'a gate link stays in the slot');
  assert.equal(kept.run, '');
  await shot('3-slot-without-drawer');
  log('old links without one, and links that stay');

  await open({ page }, `${run}&recipeRun=gone`);
  const gone = await reach((s) => s.missing && s.attempts.length === 2, 'an unknown attempt');
  assert.deepEqual([gone.attempt, gone.file], ['', ''], 'shows no other attempt instead');
  await open({ page }, `${run}&recipeRun=${encodeURIComponent(FIRST)}&recipeArtifact=gone.png`);
  assert.equal((await reach((s) => s.fileMissing, 'an unknown file')).file, '');
  await open({ page }, `${run}&recipeRun=${encodeURIComponent(FIRST)}`);
  const titled = (name) => (s) =>
    s.titles.length === 2 &&
    ['open', 'check'].every((step, index) =>
      s.titles.some((title) => title.startsWith(`${step} in ${name} ✓ Step ${index + 1}/2`)),
    );
  await reach(titled('first'), "an attempt's screenshots titled by its own steps");
  await click(attemptButton('current-artifacts'));
  await reach((s) => s.attempt === 'current-artifacts' && s.preview, 'another attempt');
  await reach(titled('package'), "the other attempt's own titles");
  log('unknown attempt and file');
}

async function proveEvidence({ page, drive, runs }) {
  const { reach, click, shot } = drive;
  await open({ page }, `#run/${runs.run}?panel=evidence&tab=evidence&recipeRun=current-artifacts`);
  const shown = await reach((s) => s.attempt === 'current-artifacts' && s.graph, 'the package');
  assert.match(shown.definition, /Wait for the list to settle/, 'worker learnings');
  assert.ok(!shown.file.includes('recipe-runs/'), `the package's own file: ${shown.file}`);
  await click(
    "[...all].filter(e=>shown(e)&&/quality/i.test(e.textContent)&&e.tagName==='BUTTON').at(0)",
  );
  await click("ids('run-recipe-included-option').at(-1)");
  await reach(
    (s) => s.hash.includes('recipeDependency=') && /sign-in/.test(s.recipe) && s.graph,
    'an included recipe',
  );
  await click("ids('run-recipe-included-option')[0]");
  await reach((s) => !s.hash.includes('recipeDependency='), 'the main recipe');
  await shot('4-package');
  log('evidence');
}

async function proveReplay({ page, drive, runs }) {
  const { reach, click, shot } = drive;
  // Started from the attempt on show by default, which the address does not name.
  await open({ page }, `#run/${runs.run}?panel=evidence&tab=evidence&panels=run-recipe`);
  const before = await reach((s) => s.replay && !s.blocked && s.preview, 'replay is offered');
  assert.ok(!before.hash.includes('recipeRun'), before.hash);
  await click(button('Replay live recipe'));
  const running = await reach(
    (s) => /proof runner: open/.test(s.log),
    "the runner's output",
    60_000,
  );
  // Saving it can change the default, so the address names the source as soon as it runs.
  assert.ok(running.hash.includes(encodeURIComponent(before.attempt)), running.hash);
  await shot('5-replaying');
  const replayed = await reach(
    (s) => s.attempt.startsWith('artifacts/recipe-runs/recipe-') && s.preview,
    'the new attempt',
    60_000,
  );
  assert.ok(!before.attempts.includes(replayed.attempt));
  assert.equal(replayed.awaited, false);
  assert.ok(replayed.hash.includes(encodeURIComponent(replayed.attempt)), replayed.hash);
  await shot('6-replayed');
  await reload({ page });
  await reach((s) => s.attempt === replayed.attempt && s.preview, 'its link survives a reload');
  log('replay', replayed.attempt);
  return replayed.attempt;
}

/** The first replay of a run whose recipe only its review decision has: no attempt to start from. */
async function proveFirstReplay({ page, drive, runs }) {
  const { reach, click, shot } = drive;
  await open({ page }, `#run/${runs.decided}?panel=evidence&tab=evidence&panels=run-recipe`);
  const before = await reach((s) => s.run === runs.decided && s.replay, 'its replay is offered');
  assert.deepEqual([before.attempts, before.blocked], [[], '']);
  await click(button('Replay live recipe'));
  await reach((s) => /proof runner: open/.test(s.log), "the first replay's output", 60_000);
  const replayed = await reach(
    (s) => s.attempt.startsWith('artifacts/recipe-runs/recipe-') && s.preview,
    'the first attempt',
    60_000,
  );
  // Its link names it, which only a replay followed to its end does.
  assert.ok(replayed.hash.includes(encodeURIComponent(replayed.attempt)), replayed.hash);
  await shot('10-first-replay');
  log('first replay');
}

async function provePhone({ page, drive, runs }, attempt) {
  const { reach, click, shot } = drive;
  await resize(page, 390, 844, true);
  await open(
    { page },
    `#slot/${SLOT}?runId=${runs.run}&recipeRun=${encodeURIComponent(attempt)}&recipeArtifact=${encodeURIComponent(CHECK)}`,
  );
  await reach(
    (s) => s.attempt === attempt && s.file === CHECK && s.preview && inView(s),
    'an old link',
  );
  await shot('7-phone');
  const width = await drive.read(
    `const b=all.find(e=>e.tagName==='RUN-RECIPE-EVIDENCE').getBoundingClientRect();return {left:b.left,right:b.right}`,
  );
  assert.ok(width.left >= 0 && width.right <= 390, JSON.stringify(width));
  // This one starts from the attempt it replaces in the run's list.
  await click(
    testid('run-recipe-replay') +
      "&&all.find(e=>e.tagName==='BUTTON'&&/Replay/.test(e.textContent)&&shown(e))",
  );
  await reach((s) => /proof runner: open/.test(s.log), 'replay from a phone', 60_000);
  await shot('8-phone-replaying');
  await reach(
    (s) =>
      s.attempt.startsWith('artifacts/recipe-runs/recipe-') && s.attempt !== attempt && s.preview,
    'its attempt',
    60_000,
  );
  await click(testid('run-recipe-open-viewer'));
  await reach((s) => s.viewerShown, 'the viewer');
  await shot('9-phone-viewer');
  await resize(page, 1600, 1000, false);
  log('phone');
}

async function prove(context) {
  // The slots are warm: their tmux sessions are there.
  for (const slot of [SLOT, DECIDED_SLOT]) tmux('new-session', '-d', '-s', slot, 'sleep 900');
  // Files are read through the machine's node, which joins after the gateway.
  const { call, runs } = context;
  await until(
    async () => (await call('run.recipeRunsForRun', { runId: runs.run })).recipeRuns.length === 2,
    'the seeded attempts',
    60_000,
  );
  await resize(context.page, 1600, 1000, false);
  await proveLinks(context);
  await proveEvidence(context);
  const attempt = await proveReplay(context);
  await proveFirstReplay(context);
  await provePhone(context, attempt);
  return { checked: ['links', 'evidence', 'replay', 'first replay', 'phone'] };
}

await runProof('apps/command-center/scripts/run-recipe-evidence-proof-fixture.mts', STATE, prove, {
  slots: [SLOT, DECIDED_SLOT].map((slot) => ({
    id: slot,
    enabled: true,
    session: slot,
    project: 'recipe-proof',
    repo: path.join(temporary, slot),
  })),
});
