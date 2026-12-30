// How `run.list` reaches the browser on a farm with more than 1,000 live runs: a cold load and
// `Refresh runs` read a version list and summary rows of what changed, never the whole list. Then
// Evals (Cases, By setup, a trial, a comparison) and the Runs list show every run from those rows.
// Real clicks against a private gateway.
// Run: FARMSLOT_CDP_PORT=<port> node --import tsx apps/command-center/scripts/prove-run-list-delta.mjs
// RUN_LIST_PROOF_SEED seeds other runs than the synthetic trials, and RUN_LIST_PROOF_MEASURE_ONLY=1
// reports the reads of an older build without judging them. WORKBENCH_PROOF_OUTPUT keeps
// screenshots and results.
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';

process.env.EVALS_PROOF_TRIALS ??= '1152';
// The stack reads the environment as it loads.
const { checked, test } = await import('./lib/evals-dataset-reads-proof.mjs');
const { log, open, resize, runProof, ui, until } = await import('./lib/sessions-proof-stack.mjs');

const CHANGED_TAG = 'proof-changed';
const LIVE = '#evals?view=results&evalMode=live';
const STATE = `const list=all.find(e=>e.matches?.('.eval-scroll')&&shown(e));
  return {trials:Number(id('eval-live-controls')?.dataset.total??0),cards:ids('eval-live-trial').length,
    setups:ids('eval-live-scorecard').length,
    detail:all.some(e=>e.tagName==='RUN-DETAIL'&&shown(e)),
    picks:ids('eval-compare-pick').filter(e=>!e.disabled&&e.getAttribute('aria-pressed')!=='true').length,
    bar:text(id('eval-compare-bar')),bench:Boolean(id('eval-compare-workbench')),
    compared:all.filter(e=>e.tagName==='TH'&&e.dataset.trial&&shown(e)).length,
    runs:Number(/(\\d+) total/.exec(all.filter(e=>e.matches?.('.count')&&shown(e)).map(text).join(' '))?.[1]??0),
    rows:ids('runs-ref').length,tags:text(id('runs-quick-tags')),alerts:all.filter(e=>e.getAttribute?.('role')==='alert'&&shown(e)).map(text),
    wide:all.filter(e=>shown(e)&&e.closest?.('.evals-page,.eval-scroll')&&!e.closest('.table-scroll,.matrix,pre,.diff')
      &&e.getBoundingClientRect().right>innerWidth+1).map(e=>e.tagName+'.'+e.className),
    sideways:list&&list.scrollWidth>list.clientWidth+1?1:0};`;

/** Every `run.list` the page sends, with what came back for it. */
async function watchRunLists(page) {
  await page.session.call('Network.enable');
  const reads = new Map();
  const text = ({ response }) => response.payloadData;
  page.session.on('Network.webSocketFrameSent', (event) => {
    if (!text(event).startsWith('{')) return;
    const { id, method, params = {} } = JSON.parse(text(event));
    if (method !== 'run.list') return;
    const kind = params.versions ? 'versions' : params.ids ? 'ids' : 'whole';
    reads.set(id, { kind, view: params.view, asked: params.ids, at: event.timestamp });
  });
  page.session.on('Network.webSocketFrameReceived', (event) => {
    // A large reply is only parsed when it answers one of these reads.
    const id = /"id":"([^"]+)"/.exec(text(event).slice(0, 200))?.[1];
    const read = reads.get(id);
    if (!read || read.bytes) return;
    read.bytes = Buffer.byteLength(text(event));
    read.ms = Math.round((event.timestamp - read.at) * 1000);
    const rows = JSON.parse(text(event)).payload?.runs ?? [];
    read.rows = rows.length;
    read.tagged = rows.filter(({ tags }) => tags?.includes(CHANGED_TAG)).map((run) => run.id);
  });
  /** Runs `act` and returns the finished reads it caused. */
  return async (name, act) => {
    reads.clear();
    const started = Date.now();
    await act();
    const shownMs = Date.now() - started;
    // Quiet for half a second: nothing else is on its way.
    let last = -1;
    await until(async () => {
      const settled = reads.size === last && [...reads.values()].every(({ bytes }) => bytes);
      last = reads.size;
      await delay(500);
      return settled;
    }, `${name} reads finish`);
    const seen = [...reads.values()].map(({ at: _at, ...read }) => read);
    const sum = (key) => seen.reduce((total, read) => total + (read[key] ?? 0), 0);
    const total = { shownMs, reads: seen.length, bytes: sum('bytes'), rows: sum('rows') };
    log(name, JSON.stringify({ ...total, slowestMs: Math.max(0, ...seen.map(({ ms }) => ms)) }));
    for (const { kind, view, bytes, ms, rows } of seen)
      log('  run.list', JSON.stringify({ kind, view, rows, bytes, ms }));
    return { ...total, seen };
  };
}

/** No read carried the whole list, and rows came as summaries. */
function assertDelta({ seen }, name) {
  assert.ok(seen.length > 0, `${name} reads the list`);
  assert.deepEqual(
    seen.filter(({ kind }) => kind === 'whole'),
    [],
    `${name}: no whole list`,
  );
  assert.ok(
    seen.every(({ kind, view }) => kind === 'versions' || view === 'summary'),
    `${name}: rows are summaries`,
  );
}

async function proveReads(context) {
  const { drive, page, runs, call } = context;
  // A build that asks for one page never shows them all; it is only measured.
  const measureOnly = Boolean(process.env.RUN_LIST_PROOF_MEASURE_ONLY);
  const listed = (s) => s.cards > 0 && (measureOnly || s.trials === runs.trials);
  const measure = await watchRunLists(page);
  // A browser that never saw this farm.
  await page.session.call('Page.navigate', { url: 'about:blank' });
  await page.session.call('Storage.clearDataForOrigin', {
    origin: ui,
    storageTypes: 'indexeddb,file_systems',
  });
  const cold = await measure('cold load', async () => {
    await open(context, LIVE);
    await drive.reach(listed, 'every trial', 90_000);
  });
  const reload = await measure('warm load', async () => {
    await open(context, LIVE);
    await drive.reach(listed, 'every trial again', 90_000);
  });
  const changed = runs.ids[0];
  // The gateway announces the change, and the button asks again: together they read it once.
  const refresh = await measure('Refresh runs after a change', async () => {
    await call('run.tags.set', { runId: changed, tags: [CHANGED_TAG] });
    await drive.click("named('BUTTON','Refresh runs')");
  });
  const measured = { cold, reload, refresh };
  if (measureOnly) return measured;
  assertDelta(cold, 'cold load');
  assertDelta(reload, 'warm load');
  assert.equal(cold.rows, runs.total, 'a cold load reads each row once');
  assert.equal(reload.rows, 0, 'a warm load reads no row again');
  assertDelta(refresh, 'refresh');
  assert.deepEqual(
    refresh.seen.flatMap(({ asked }) => asked ?? []),
    [changed],
    'only the changed row is read again',
  );
  assert.equal(refresh.rows, 1);
  assert.deepEqual(
    refresh.seen.flatMap(({ tagged }) => tagged),
    [changed],
    'its new tag comes with it',
  );
  return measured;
}

async function provePages(context, size) {
  const { drive, runs } = context;
  await open(context, LIVE);
  await drive.reach((s) => s.trials === runs.trials && s.cards > 0, 'every trial');
  await checked(context, `${size}-cases`);
  await drive.click(test('eval-open-trial'));
  await drive.reach((s) => s.detail && /[?&]run=/.test(s.hash), 'the trial panel');
  await checked(context, `${size}-trial`);

  await open(context, LIVE);
  await drive.reach((s) => s.picks > 1, 'trials to compare');
  const pick =
    "ids('eval-compare-pick').find(e=>!e.disabled&&e.getAttribute('aria-pressed')!=='true')";
  await drive.click(pick);
  await drive.reach((s) => /1 of 3 selected/.test(s.bar) && s.picks > 0, 'one picked');
  await drive.click(pick);
  await drive.reach((s) => /2 of 3 selected/.test(s.bar), 'two picked');
  await drive.click(test('eval-compare-open'));
  await drive.reach((s) => s.bench && s.compared >= 2, 'the comparison');
  await drive.shot(`${size}-comparison`);

  await open(context, LIVE);
  await drive.click(test('evals-results-eval'));
  await drive.reach((s) => s.setups > 0, 'scores by setup');
  await checked(context, `${size}-by-setup`);

  await open(context, '#runs');
  await drive.click(test('runs-view-all'));
  const list = await drive.reach((s) => s.runs === runs.total && s.rows > 9, 'every run listed');
  assert.deepEqual(list.alerts, []);
  assert.ok(list.tags.includes(CHANGED_TAG), 'the changed run shows its new tag');
  await drive.shot(`${size}-runs`);
  log(`${size}-runs`, `${list.runs} runs`);
}

async function prove(context) {
  context.runs.trials ??= context.runs.total;
  await resize(context.page, 1440, 900, false);
  const reads = await proveReads(context);
  if (process.env.RUN_LIST_PROOF_MEASURE_ONLY) return { reads };
  await provePages(context, 'desktop');
  await resize(context.page, 390, 844, true);
  await provePages(context, 'phone');
  return { reads };
}

await runProof(
  process.env.RUN_LIST_PROOF_SEED ?? 'apps/command-center/scripts/evals-live-proof-fixture.mts',
  STATE,
  prove,
);
