// Eval runs name their source for operators, end to end: a private gateway, real typing and clicks.
// A trial recorded before the display existed is named from its manifest; one whose manifest is gone
// and an ordinary run read as before. A review trial is badged as one, a proof as QA.
// Run: FARMSLOT_CDP_PORT=<port> node --import tsx apps/command-center/scripts/prove-eval-identity.mjs
// WORKBENCH_PROOF_OUTPUT keeps screenshots and results.
import assert from 'node:assert/strict';

import { flowColor } from '@farmslot/theme';

import { log, open, resize, runProof } from './lib/sessions-proof-stack.mjs';

/** A `#rrggbb` color as the browser computes it. */
const rgb = (hex) =>
  `rgb(${hex
    .match(/\w\w/g)
    .map((part) => Number.parseInt(part, 16))
    .join(', ')})`;

const TITLE = 'feat: add Tron and Stellar to Explore Sites Ecosystems carousel';
const TICKETS = {
  earlier: 'EVAL-40A1B2C3D4E5',
  recorded: 'EVAL-41F6E5D4C3B2',
  lost: 'EVAL-49999999AAAA',
  review: 'EVAL-42B3C4D5E6F7',
  proof: 'EVAL-43C4D5E6F7A8',
  plain: 'APP-7',
};

/** Each badge with its fill. A review runs as `dev`, but reads as a review. */
const DEV = `EVAL · DEV ${rgb(flowColor('dev'))}`;
const BADGES = [DEV, DEV, DEV, `EVAL · QA ${rgb('#14b8a6')}`, `EVAL · REVIEW ${rgb('#06b6d4')}`];

const STATE = `const label=n=>text(id('eval-run-'+n));
  const list=all.find(e=>e.tagName==='RUN-LIST'&&shown(e));
  const body=all.filter(e=>e.tagName!=='STYLE'&&e.children.length===0&&shown(e)).map(e=>e.textContent).join(' ');
  const summaries=all.filter(e=>e.classList?.contains('run-row-summary')&&shown(e));
  return {list:Boolean(list),
    tickets:${JSON.stringify(Object.values(TICKETS))}.filter(t=>body.includes(t)),
    rows:summaries.map(text),heading:text(all.find(e=>e.tagName==='H2'&&shown(e))),identities:ids('eval-run-identity').length,blind:ids('eval-run-blind').length,
    badges:all.filter(e=>e.children.length===0&&shown(e)&&/^EVAL · \\w+$/.test(text(e))).map(e=>text(e)+' '+getComputedStyle(e).backgroundColor),
    wrapped:all.filter(e=>shown(e)&&e.classList?.contains('flow-badge')&&e.getBoundingClientRect().height>20).map(text),
    arms:ids('eval-run-arm').map(text),
    title:text(id('run-detail-eval-title')),source:label('source'),href:id('eval-run-source')?.href??'',
    arm:label('arm'),jira:label('jira'),opaque:label('opaque-id'),task:label('task')};`;

const SEARCH = `all.find(e=>e.tagName==='INPUT'&&e.classList.contains('search-input')&&shown(e))`;
/** The page's text holds every ticket somewhere in its rows; a search leaves only its matches. */
const only = (...names) => {
  const wanted = names.map((name) => TICKETS[name]).sort();
  return (s) => s.list && JSON.stringify([...s.tickets].sort()) === JSON.stringify(wanted);
};

/** Every run, not only the running ones the list opens on. */
async function openList({ page, drive }) {
  await open({ page }, '#runs');
  await drive.click("named('BUTTON','All')");
}

async function proveList({ page, drive }, name) {
  const { reach, shot } = drive;
  await openList({ page, drive });
  const seen = await reach((s) => only(...Object.keys(TICKETS))(s) && s.identities === 4, 'runs');
  assert.ok(
    seen.rows.some((row) => row.includes(TITLE)),
    JSON.stringify(seen.rows),
  );
  assert.equal(seen.blind, 4);
  assert.deepEqual([...seen.arms].sort(), ['core', 'core', 'core + assets', 'core + social-ai']);
  assert.deepEqual([...seen.badges].sort(), BADGES);
  assert.deepEqual(seen.wrapped, [], 'each badge fits its column on one line');
  await shot(name);
  log(name);
}

async function proveSearch({ page, drive }) {
  const { reach, click, shot } = drive;
  for (const [query, name] of [
    ['#40348', 'earlier'],
    ['Tron', 'earlier'],
    ['ASSETS-4452', 'recorded'],
    ['social-ai', 'recorded'],
    ['totals', 'plain'],
  ]) {
    await openList({ page, drive });
    await reach(only(...Object.keys(TICKETS)), 'every run');
    await click(SEARCH);
    await page.session.call('Input.insertText', { text: query });
    await reach(only(name), `search ${query}`);
    if (query === 'Tron') await shot('2-search');
    log('search', query);
  }
}

async function proveDetail({ page, drive, runs }) {
  const { reach, shot } = drive;
  await open({ page }, `#run/${runs.earlier}`);
  const seen = await reach((s) => s.title && s.identities, 'run detail');
  assert.equal(seen.title, TITLE);
  assert.match(seen.source, /^example\/mobile#40348/);
  assert.equal(seen.href, 'https://example.org/example/mobile/pull/40348');
  assert.deepEqual([seen.arm, seen.opaque], ['core + assets', TICKETS.earlier]);
  assert.match(seen.task, /^The carousel lists every supported network/);
  await shot('3-detail');
  await open({ page }, `#run/${runs.recorded}`);
  assert.equal((await reach((s) => s.title && s.jira, 'a recorded trial')).jira, 'ASSETS-4452');
  for (const name of ['lost', 'plain']) {
    await open({ page }, `#run/${runs[name]}`);
    const other = await reach((s) => s.tickets.includes(TICKETS[name]), name);
    assert.deepEqual([other.title, other.identities], ['', 0], `${name} reads as before`);
  }
  log('detail');
}

async function proveFamily({ page, drive, runs }) {
  await open({ page }, `#family/${runs.earlier}?run=${runs.earlier}`);
  const seen = await drive.reach((s) => s.identities && s.blind, 'family view');
  assert.equal(seen.arm, 'core + assets');
  assert.equal(seen.heading, TITLE, 'the family leads with its source');
  await drive.shot('6-family');
  log('family');
}

async function proveServed({ call, runs }) {
  const { runs: rows } = await call('run.list', { view: 'summary' });
  const row = rows.find((run) => run.id === runs.earlier);
  assert.deepEqual(Object.keys(row.engineState.evalExperiment), ['display'], 'only the display');
  assert.equal(row.ticketOrPr, TICKETS.earlier);
  return rows;
}

async function prove(context) {
  const rows = await proveServed(context);
  await resize(context.page, 1600, 1000, false);
  await proveList(context, '1-list');
  await proveSearch(context);
  await proveDetail(context);
  await proveFamily(context);
  await resize(context.page, 390, 844, true);
  await proveList(context, '4-phone-list');
  await open(context, `#run/${context.runs.earlier}`);
  await context.drive.reach((s) => s.title === TITLE && s.blind, 'phone detail');
  await context.drive.shot('5-phone-detail');
  return { checked: ['served rows', 'list', 'search', 'detail', 'family', 'phone'], rows };
}

await runProof('apps/command-center/scripts/eval-identity-proof-fixture.mts', STATE, prove);
