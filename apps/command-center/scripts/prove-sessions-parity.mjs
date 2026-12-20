// ADR-080 A3 parity matrix, end to end: every `#runs`, `#run/<id>` and `#sessions/<slot>` link and
// workflow on the Sessions surface that replaced the Runs entry, by direct navigation, reload and
// back/forward, at 1280x860 and 375x812, plus the workbench's five row archetypes.
// Run: FARMSLOT_CDP_PORT=<port> node --import tsx apps/command-center/scripts/prove-sessions-parity.mjs
// WORKBENCH_PROOF_OUTPUT keeps screenshots and results.
import assert from 'node:assert/strict';

import {
  companionRouteFromViewRoute,
  viewRouteFromCompanionLink,
} from '@farmslot/protocol/surfaces/view-links';

import { log, open, reload, resize, runProof, until } from './lib/sessions-proof-stack.mjs';

const STATE = `const list=all.find(e=>e.tagName==='RUN-LIST');const open=all.find(e=>e.tagName==='RUN-DETAIL');
  const bench=all.find(e=>e.tagName==='SESSIONS-WORKBENCH');const split=all.find(e=>e.tagName==='TERMINAL-SPLIT-VIEW');
  return {inventory:Boolean(list&&shown(list)),workbench:Boolean(bench),split:Boolean(split),slot:split?.initialSlot??'',
    layout:split?[split._layout,...split._selectedNativeSessions.map(p=>p.sessionId)]:[],
    detail:open?.runId??'',compare:(e=>e?[e.runIdA,e.runIdB]:null)(all.find(e=>e.tagName==='RUN-COMPARE')),
    family:all.find(e=>e.tagName==='FAMILY-OBSERVABILITY')?.familyId??'',
    runs:all.filter(e=>e.tagName==='A'||e.getAttribute('role')==='row').flatMap(e=>{const id=e.dataset?.runId;return id?[id]:[];}),
    refs:[...new Set(ids('runs-ref').map(text))],
    tab:ids('runs-view-active')[0]?.classList.contains('active')?'active':'all',
    selected:all.filter(e=>e.tagName==='BUTTON'&&shown(e)&&e.classList.contains('active')&&/^runs-/.test(e.dataset.testid??'')).map(e=>e.dataset.testid),
    search:all.find(e=>e.classList?.contains('search-input'))?.value??'',tag:all.find(e=>e.classList?.contains('tag-input'))?.value??'',
    rows:all.filter(e=>e.dataset?.workbenchRow).map(e=>({key:e.dataset.workbenchRow,kind:e.dataset.archetype,depth:Number(e.dataset.depth),
      parent:e.dataset.parentKey??'',redacted:e.dataset.foreignRedacted==='true',text:text(e)})),
    title:text(id('workbench-inspector-title')),pane:all.find(e=>e.getAttribute('role')==='tab'&&e.getAttribute('aria-selected')==='true'&&shown(e))?.dataset.testid??'',
    results:text(id('run-results')),groupBy:all.find(e=>/^workbench-group-/.test(e.dataset?.testid??'')&&e.getAttribute('aria-pressed')==='true')?.dataset.testid.slice(16)??'',
    benchSearch:id('workbench-search-input')?.value??'',
    nav:all.filter(e=>e.dataset?.sidebarSection).map(e=>e.dataset.sidebarSection),
    activeNav:all.find(e=>e.dataset?.sidebarSection&&e.classList.contains('active'))?.dataset.sidebarSection??'',
    manage:text(all.find(e=>e.classList?.contains('manage')&&e.classList.contains('actions-bar'))),
    cleanup:text(all.find(e=>e.classList?.contains('cleanup-preview'))),
    // Every text, tooltip and field value, through shadow roots, shown or not.
    page:all.filter(e=>!/^(STYLE|SCRIPT)$/.test(e.tagName)).flatMap(e=>[e.title,e.value,...[...e.childNodes].filter(n=>n.nodeType===3).map(n=>n.data.trim())])
      .filter(v=>v&&typeof v==='string').join(' ')};`;

const query = (hash) => {
  const params = new URLSearchParams(hash.split('?')[1] ?? '');
  return Object.fromEntries([...params.keys()].map((key) => [key, params.getAll(key).join()]));
};
const without = (params, ...keys) =>
  Object.fromEntries(Object.entries(params).filter(([key]) => !keys.includes(key)));
/** View parameters only: the shell adds its own sidebar state. */
const viewParams = (hash) => without(query(hash), 'panels', 'sidebarWidth');

/** The view a link opens must be the same direct, reloaded, and reached with Back and Forward. */
async function everyWay({ page, drive }, matrix, name, link, expected, check) {
  const arrived = (state) => {
    assert.equal(state.hash.split('?')[0], expected.split('?')[0], `${name} route`);
    assert.deepEqual(viewParams(state.hash), query(expected), `${name} params`);
  };
  const { reach, shot } = drive;
  await open({ page }, link);
  arrived(await reach(check, `${name}: direct`));
  await reload({ page });
  arrived(await reach(check, `${name}: reload`));
  await shot(`${matrix.viewport}-${name}`);
  const left = (step) =>
    reach((s) => s.hash.startsWith('#drops') && !check(s), `${name}: left ${step}`);
  await page.evaluate("location.hash='#drops'");
  await left('by link');
  await page.evaluate('history.back()');
  arrived(await reach(check, `${name}: back`));
  // Forward onto the view: from the page before it, not from the one after.
  await page.evaluate(`location.hash='#drops';location.hash=${JSON.stringify(link)}`);
  arrived(await reach(check, `${name}: in-app link`));
  await page.evaluate('history.back()');
  await left('by back');
  await page.evaluate('history.forward()');
  arrived(await reach(check, `${name}: forward`));
  matrix.links.push({ name, link, lands: expected });
  log(`${matrix.viewport} ${name}`);
}

const on = (state, ...ids) => ids.every((id) => state.selected.includes(id));

/** `#runs` with each parameter it ever carried, and the run pages around it. */
async function runLinks(ctx, matrix) {
  const { runs } = ctx;
  const go = (name, link, expected, check) => everyWay(ctx, matrix, name, link, expected, check);
  const inventory = (more) => (s) =>
    s.inventory && !s.split && s.activeNav === 'terminal' && more(s);
  const cases = [
    ['runs', '', (s) => s.page.includes('PARITY-NESTED') && s.tab === 'active'],
    ['runsTab', 'runsTab=all', (s) => s.tab === 'all' && s.page.includes('PARITY-FIX')],
    ['family', `runsTab=all&family=${runs.familyRoot}`, (s) => s.refs.join() === 'PARITY-FAMILY'],
    ['flow', 'runsTab=all&flow=fix-bug', (s) => s.refs.join() === 'PARITY-FIX'],
    ['lane', 'runsTab=all&lane=comparison', (s) => on(s, 'runs-lane-comparison') && !s.refs.length],
    [
      'status',
      'runsTab=all&status=failed',
      (s) => on(s, 'runs-status-failed') && s.refs.join() === 'PARITY-FIX',
    ],
    [
      'sort',
      'runsTab=all&sort=oldest',
      (s) => s.refs.length > 4 && s.refs[0] === 'PARITY-NESTED' && s.refs[1] === 'PARITY-LINKED',
    ],
    [
      'q',
      'runsTab=all&q=PARITY-FIX',
      (s) => s.search === 'PARITY-FIX' && s.refs.join() === 'PARITY-FIX',
    ],
    [
      'tag',
      'runsTab=all&tag=parity',
      (s) => s.tag === 'parity' && s.refs.join() === 'PARITY-FIX,PARITY-FAMILY',
    ],
  ];
  for (const [name, params, check] of cases)
    await go(
      name,
      `#runs${params && `?${params}`}`,
      `#sessions?kind=run${params && `&${params}`}`,
      inventory(check),
    );
  await go(
    'canonical',
    '#sessions?kind=run&runsTab=all&flow=fix-bug',
    '#sessions?kind=run&runsTab=all&flow=fix-bug',
    inventory((s) => s.refs.join() === 'PARITY-FIX'),
  );
  // What Desktop copies and saves: the same view under the route's canonical name.
  await go(
    'copied-link',
    '#terminal?kind=run&runsTab=all&flow=fix-bug',
    '#sessions?kind=run&runsTab=all&flow=fix-bug',
    inventory((s) => s.refs.join() === 'PARITY-FIX'),
  );
  await go(
    'run',
    `#runs?runsTab=all&run=${runs.failed}`,
    `#sessions?kind=run&runsTab=all&run=${runs.failed}`,
    (s) => s.detail === runs.failed && s.page.includes('PARITY-FIX'),
  );

  await go(
    'run-page',
    `#run/${runs.failed}?tab=evidence`,
    `#run/${runs.failed}?tab=evidence`,
    (s) => s.detail === runs.failed && !s.inventory && s.results.includes('Browse files (1)'),
  );
  const report = `artifactRun=${runs.failed}&artifact=artifacts/report.md`;
  for (const [name, path] of [
    ['run-evidence', `#run/${runs.failed}?`],
    ['list-run-evidence', `#sessions?kind=run&run=${runs.failed}&`],
  ])
    await go(
      name,
      path + report,
      path + report,
      (s) => s.detail === runs.failed && s.page.includes('PARITY-EVIDENCE-BODY'),
    );
  await go(
    'compare',
    `#runs/compare?a=${runs.familyRoot}&b=${runs.sibling}`,
    `#runs/compare?a=${runs.familyRoot}&b=${runs.sibling}`,
    (s) => s.compare?.join() === [runs.familyRoot, runs.sibling].join(),
  );
  await go(
    'family-page',
    `#family/${runs.familyRoot}`,
    // The page names the run it selects, the latest of the family.
    `#family/${runs.familyRoot}?run=${runs.sibling}`,
    (s) => s.family === runs.familyRoot && Boolean(query(s.hash).run),
  );
  // A slot or pane link opens the terminals even for someone who turned the workbench on.
  await go(
    'slot-target',
    '#sessions/proof-1',
    '#sessions/proof-1',
    (s) => s.split && !s.workbench && s.slot === 'proof-1',
  );
  // Last, because a layout is remembered and comes back with the terminals.
  const panes = new URLSearchParams(
    [runs.chats.lead, runs.chats.child].map((id) => ['nativePanes', `local:${id}`]),
  );
  await go(
    'pane-layout',
    `#sessions?${panes}`,
    `#sessions?${panes}`,
    (s) =>
      s.split &&
      !s.workbench &&
      s.layout.slice(1).join() === [runs.chats.lead, runs.chats.child].join(),
  );
}

/** Filters, bulk actions and cleanup, by pointer, on the surface `#runs` now opens. */
async function runWorkflows({ client, drive, page, runs }, matrix) {
  const { click, reach, shot } = drive;
  const button = (label) => `named('BUTTON','${label}')`;
  const gone = (runId) =>
    until(async () => {
      const { runs: live } = await client.call('run.list', { limit: 200 });
      return !live.some((run) => run.id === runId);
    }, `${runId} left the live list`);
  const select = async (label, q) => {
    await open({ page }, `#runs?runsTab=all&q=${q}`);
    await reach((s) => s.refs.join() === q, `${label} filtered`);
    await click(button('Manage runs'));
    await click(button('Select visible'));
    await reach((s) => s.manage.startsWith('1 selected'), `${label} selected`);
  };

  // Filter clicks write the canonical link, and Back is not needed to see them again.
  await open({ page }, '#runs');
  await click("id('runs-view-all')");
  await click("id('runs-status-failed')");
  const filtered = await reach((s) => s.refs.join() === 'PARITY-FIX', 'filter by click');
  assert.deepEqual(viewParams(filtered.hash), { kind: 'run', runsTab: 'all', status: 'failed' });
  assert.ok(filtered.hash.startsWith('#sessions?'), filtered.hash);
  await click("id('runs-clear-filters')");
  await reach((s) => s.refs.length > 4, 'filters cleared');

  // From a row to its run to its report, and back to the list that was filtered.
  await open({ page }, '#runs?runsTab=all&q=PARITY-FIX');
  await click(`id('runs-row-${runs.failed}')`);
  await reach((s) => s.detail === runs.failed && s.results.includes('Browse files (1)'), 'run');
  await click("all.find(e=>e.tagName==='SUMMARY'&&text(e).startsWith('Browse files'))");
  await click("all.find(e=>e.tagName==='A'&&text(e)==='report.md'&&shown(e))");
  await reach((s) => s.page.includes('PARITY-EVIDENCE-BODY'), 'report by click');
  await shot(`${matrix.viewport}-evidence`);
  await click(button('Close'));
  await click("id('runs-back-to-list')");
  await reach((s) => s.inventory && !s.detail && s.refs.join() === 'PARITY-FIX', 'list again');

  await select('archive', 'PARITY-ARCHIVE');
  await shot(`${matrix.viewport}-bulk-select`);
  await click(button('Archive'));
  await gone(runs.archive);
  await select('delete', 'PARITY-DELETE');
  await click(button('Delete'));
  await gone(runs.remove);

  await open({ page }, `#runs?runsTab=all&family=${runs.familyRoot}`);
  await reach((s) => s.refs.join() === 'PARITY-FAMILY', 'family');
  await click(button('Manage runs'));
  await click(button('Select visible'));
  await reach((s) => s.manage.startsWith('2 selected'), 'two selected');
  await click(button('Compare'));
  const compared = await reach((s) => s.compare, 'compare opens');
  assert.deepEqual([...compared.compare].sort(), [runs.familyRoot, runs.sibling].sort());

  await open({ page }, '#runs?runsTab=all');
  await click(button('Cleanup'));
  const preview = await reach((s) => s.cleanup, 'cleanup preview');
  assert.match(preview.cleanup, new RegExp(`1 run\\(s\\) to archive.*${runs.stale.slice(0, 8)}`));
  await shot(`${matrix.viewport}-cleanup`);
  await click(button('Confirm Cleanup'));
  await gone(runs.stale);
  matrix.workflows = [
    'filters',
    'row to evidence',
    'bulk archive',
    'bulk delete',
    'bulk compare',
    'cleanup',
  ];
  log('run workflows');
}

/** The Runs entry is gone; Sessions leads to the runs and back. */
async function navigation({ drive, page }, matrix) {
  const { click, reach } = drive;
  // A section reopens where it was left, so start without the last viewport's page.
  await page.evaluate('sessionStorage.clear()');
  await open({ page }, '#fleet');
  const { nav } = await reach((s) => s.nav.length > 3, 'sidebar');
  assert.deepEqual([nav.includes('terminal'), nav.includes('runs')], [true, false]);
  await click("all.find(e=>e.dataset?.sidebarSection==='terminal')");
  await reach((s) => s.hash.startsWith('#terminal') || s.hash.startsWith('#sessions'), 'Sessions');
  await open({ page }, '#sessions');
  await click("id('sessions-run-list-link')");
  await reach((s) => s.inventory && s.hash.startsWith('#sessions?kind=run'), 'run list link');
  await click("id('runs-all-sessions-link')");
  await reach((s) => !s.inventory && (s.split || s.workbench), 'all sessions link');
  await page.evaluate('history.back()');
  await reach((s) => s.inventory, 'back to the run list');
  matrix.navigation = nav;
  log(`${matrix.viewport} navigation`);
}

async function workbench(ctx, matrix) {
  const { drive, page, runs } = ctx;
  const { click, reach, shot } = drive;
  const { chats } = runs;
  const key = (id) => `native:local/${id}`;
  await open({ page }, '#sessions');
  const find = (s, rowKey) => s.rows.find((row) => row.key === rowKey);
  const listed = await reach(
    (s) => find(s, key(chats.copilot)) && find(s, `run:${runs.nested}`),
    'rows',
    60_000,
  );

  const tree = Object.fromEntries(listed.rows.map((row) => [row.key, row]));
  assert.equal(tree[key(chats.lead)].kind, 'lead');
  assert.equal(tree[key(chats.child)].kind, 'native-chat');
  assert.equal(tree[key(chats.copilot)].kind, 'copilot');
  assert.equal(tree[`run:${runs.nested}`].kind, 'run');
  // Only a verified origin nests a run; a bare link to it does not.
  assert.deepEqual(
    [tree[`run:${runs.nested}`].depth, tree[`run:${runs.nested}`].parent],
    [1, key(chats.lead)],
  );
  assert.equal(tree[key(chats.child)].depth, 1);
  assert.equal(tree[`run:${runs.linked}`].depth, 0);

  const foreign = tree[`run:${runs.foreign}`];
  assert.equal(foreign.redacted, true);
  assert.match(foreign.text, /another principal/);
  const secrets = /SECRET-TICKET|Secret wallet|secret\/branch/;
  assert.doesNotMatch(listed.page, secrets);
  await shot(`${matrix.viewport}-workbench`);
  await click(`all.find(e=>e.dataset?.workbenchRow==='run:${runs.foreign}')`);
  const opened = await reach(
    (s) => query(s.hash).sel === `run:${runs.foreign}` && s.title,
    'foreign row',
  );
  assert.doesNotMatch(opened.page, secrets);
  await shot(`${matrix.viewport}-redacted`);

  await click("id('workbench-facet-tmux')");
  const panes = await reach((s) => s.rows.some((row) => row.kind === 'terminal'), 'tmux rows');
  matrix.archetypes = [...new Set([...listed.rows, ...panes.rows].map((row) => row.kind))].sort();
  assert.deepEqual(matrix.archetypes, ['copilot', 'lead', 'native-chat', 'run', 'terminal']);

  // The run kind under All is the Runs facet: \`kind=run\` alone is the run list's address.
  await click("id('workbench-facet-all')");
  await click("id('workbench-kind-run')");
  const runsOnly = await reach(
    (s) => s.rows.length > 0 && s.rows.every((row) => row.kind === 'run'),
    'run kind',
  );
  assert.equal(query(runsOnly.hash).facet, 'runs');
  assert.equal(query(runsOnly.hash).kind, undefined);

  // Every workbench parameter survives a reload, and switching a pane is one Back away.
  const view = {
    facet: 'holding-device',
    kind: 'run',
    sessionGroup: 'flat',
    sel: `run:${runs.nested}`,
    pane: 'resources',
  };
  await everyWay(
    ctx,
    matrix,
    'workbench-params',
    `#sessions?${new URLSearchParams(view)}`,
    `#sessions?${new URLSearchParams(view)}`,
    (s) =>
      s.workbench &&
      s.title.includes('Started from the lead chat') &&
      s.groupBy === 'flat' &&
      s.pane === 'workbench-tab-resources',
  );
  // A workbench link saved before the run list had this address: only the workbench searches so.
  const saved = '#sessions?kind=run&sessionQuery=PARITY-LINKED&sessionGroup=project';
  await everyWay(
    ctx,
    matrix,
    'saved-workbench-search',
    saved,
    saved,
    (s) =>
      s.workbench &&
      !s.inventory &&
      s.benchSearch === 'PARITY-LINKED' &&
      s.groupBy === 'project' &&
      s.rows.map((row) => row.key).join() === `run:${runs.linked}`,
  );
  await open({ page }, `#sessions?sel=${encodeURIComponent(`run:${runs.nested}`)}&pane=resources`);
  await reach((s) => s.pane === 'workbench-tab-resources', 'resources pane');
  await click("id('workbench-tab-pipeline')");
  await reach(
    (s) => s.pane === 'workbench-tab-pipeline' && query(s.hash).pane === 'pipeline',
    'tab switch',
  );
  await page.evaluate('history.back()');
  await reach((s) => s.pane === 'workbench-tab-resources', 'tab switch undone');
  log(`${matrix.viewport} workbench`);
}

/** Companion and Command Center name the same view in both directions. */
function companionRoundTrips({ failed, familyRoot }) {
  const trips = [
    [
      '#runs?runsTab=all&flow=fix-bug&sort=oldest',
      '/(tabs)/runs?runsTab=all&flow=fix-bug&sort=oldest',
      '#terminal?kind=run&runsTab=all&flow=fix-bug&sort=oldest',
    ],
    [
      `#runs?runsTab=all&family=${familyRoot}&lane=production&status=failed&q=deploy`,
      `/(tabs)/runs?runsTab=all&family=${familyRoot}&lane=production&status=failed&q=deploy`,
      `#terminal?kind=run&runsTab=all&family=${familyRoot}&lane=production&status=failed&q=deploy`,
    ],
    [
      '#sessions?kind=run&tag=parity',
      '/(tabs)/runs?tag=parity&runsTab=all',
      '#terminal?kind=run&tag=parity&runsTab=all',
    ],
    [
      `#runs?run=${failed}`,
      `/workspace/run/${failed}/evidence`,
      `#run/${failed}?panel=evidence&tab=evidence`,
    ],
    [
      `#run/${failed}?artifactRun=${failed}&artifact=artifacts/a.mp4&artifactTrace=7`,
      `/evidence/${failed}?evidence=artifacts%2Fa.mp4&recipeRun=decision-evidence&artifactTrace=7`,
      `#run/${failed}?panel=evidence&tab=evidence&artifactRun=${failed}&artifact=artifacts/a.mp4&artifactTrace=7`,
    ],
    [
      `#run/${failed}?tab=timeline`,
      `/workspace/run/${failed}/timeline`,
      `#run/${failed}?panel=timeline`,
    ],
    [`#family/${familyRoot}`, `/family/${familyRoot}`, `#family/${familyRoot}`],
    ['#sessions/proof-1', '/workspace/slot/proof-1/terminal', '#terminal/proof-1'],
    [
      '#sessions?kind=run&sessionQuery=deploy&sessionGroup=project',
      '/(tabs)/workers?kind=run&sessionQuery=deploy&sessionGroup=project',
      '#terminal?kind=run&sessionQuery=deploy&sessionGroup=project',
    ],
    [
      '#sessions?facet=runs&sessionGroup=flat&sel=run:r1&pane=pipeline',
      '/(tabs)/workers?facet=runs&sessionGroup=flat&sel=run%3Ar1&pane=pipeline',
      '#terminal?facet=runs&sessionGroup=flat&sel=run:r1&pane=pipeline',
    ],
  ];
  return trips.map(([view, companion, back]) => {
    assert.equal(companionRouteFromViewRoute(view), companion, view);
    // A link outside the app names the screen, not the router's tab group.
    const returned = viewRouteFromCompanionLink(
      `farmslot://${companion.replace(/^\/(\(tabs\)\/)?/, '')}`,
    );
    assert.equal(returned?.split('?')[0], back.split('?')[0], companion);
    assert.deepEqual(query(returned), query(back), companion);
    return { view, companion, returned };
  });
}

async function prove(ctx) {
  const { client, drive, page, runs } = ctx;
  const companion = companionRoundTrips(runs);
  // The node daemon brings the tmux rows, and registers some time after the gateway is up.
  await until(
    async () => (await client.call('workbench.list', { facet: 'tmux' })).rows?.length,
    'tmux rows from the node',
    120_000,
  );
  const viewports = [];
  for (const [viewport, width, height, mobile] of [
    ['desktop', 1280, 860, false],
    ['phone', 375, 812, true],
  ]) {
    const matrix = { viewport, links: [] };
    viewports.push(matrix);
    await resize(page, width, height, mobile);
    await navigation(ctx, matrix);
    await open({ page }, '#sessions');
    if (viewport === 'desktop') await drive.click("id('sessions-workbench-enable-btn')");
    await workbench(ctx, matrix);
    await runLinks(ctx, matrix);
    if (viewport === 'phone') await runWorkflows(ctx, matrix);
  }
  return { companion, viewports };
}

await runProof('apps/command-center/scripts/sessions-parity-proof-fixture.mts', STATE, prove);
