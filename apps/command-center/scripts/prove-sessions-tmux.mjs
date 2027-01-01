// tmux sessions in `#sessions`, end to end: a private gateway reads real panes through a real node,
// and a browser at 1440x900 and 390x844 browses, searches, inspects and opens them by pointer and
// keyboard. Never touches the operator gateway or tmux.
// Run: FARMSLOT_CDP_PORT=<port> node --import tsx apps/command-center/scripts/prove-sessions-tmux.mjs
// It serves the last UI build. WORKBENCH_PROOF_OUTPUT keeps screenshots and results.
import assert from 'node:assert/strict';

import {
  log,
  open,
  resize,
  runProof,
  temporary,
  tmux,
  until,
} from './lib/sessions-proof-stack.mjs';

const STATE = `const count=f=>Number(text(id('workbench-facet-'+f)?.querySelector('span')));
  const rows=all.filter(e=>e.hasAttribute('data-workbench-row')&&shown(e));
  return {counts:{all:count('all'),tmux:count('tmux')},
    allLabel:text(id('workbench-facet-all')),rows:rows.map(e=>e.getAttribute('data-workbench-row').replace(/^terminal:[^/]+\\//,'tmux:')),
    agent:text(rows.find(e=>e.getAttribute('data-workbench-row').endsWith('/demo-agent'))),
    title:text(id('workbench-inspector-title')),pane:text(id('workbench-pane-execution')),
    classic:all.filter(e=>e.dataset?.session&&shown(e)).map(e=>e.dataset.session),
    terminal:all.some(e=>e.tagName==='TERMINAL-VIEW'&&shown(e)),
    errors:all.filter(e=>e.getAttribute('role')==='alert'&&shown(e)).map(text)};`;

const IDLE = ['promo-demo-1', 'bare-shell', 'build log'];
const isIdle = (name) => IDLE.includes(name);
const tmuxRows = ({ rows }) => rows.filter((row) => row.startsWith('tmux:')).sort();

const rowNamed = (name) =>
  `all.find(e=>e.getAttribute('data-workbench-row')?.endsWith('/${name}'))`;

/** One pane at a bare prompt, left without focus, beside a pane that works. */
function startSessions() {
  const shell = ['-c', temporary, 'sh'];
  tmux('new-session', '-d', '-s', 'demo-agent', ...shell);
  tmux('split-window', '-t', 'demo-agent', ...shell);
  // The node reads activity from a pane's title and command, as an agent's spinner changes it.
  const work = `while :; do printf '\\033]2;build %s\\007' "$(date +%S)"; sleep 1; done`;
  tmux('send-keys', '-t', 'demo-agent', work, 'Enter');
  for (const name of IDLE) tmux('new-session', '-d', '-s', name, ...shell);
}

async function proveGateway(call) {
  const list = async (params) => {
    const listed = await call('workbench.list', { limit: 100, ...params });
    const names = listed.rows.flatMap(({ ref }) =>
      ref.entity === 'terminal' ? [ref.tmuxSession] : [],
    );
    return { ...listed, names: names.sort() };
  };
  const browsed = await until(
    async () => {
      const seen = await list({ query: 'state:active' });
      const agent = seen.rows.find(({ ref }) => ref.tmuxSession === 'demo-agent');
      const settled = agent?.current.state === 'active' && !seen.names.some(isIdle);
      return settled ? seen : null;
    },
    'the shells settle as idle beside the working session',
    90_000,
  );
  assert.equal(browsed.counts.all, browsed.rows.length);
  const agent = browsed.rows.find(({ ref }) => ref.tmuxSession === 'demo-agent');
  assert.equal(agent.executionCount, 2);
  const { workers } = await call('tmux.worker.list', {});
  const [first] = workers.filter(({ ref }) => ref.session === 'demo-agent');
  assert.equal(first.active, false, 'the first listed pane has no focus');
  assert.notEqual(first.ref.target, agent.current.tmuxTarget, 'nor is it the main pane');

  const { nodeId } = first.ref;
  const spaced = await call('workbench.get', { key: `terminal:${nodeId}/build log` });
  assert.equal(spaced.record.title, 'build log', 'a name with a space opens its details');

  const searched = await list({ query: 'demo state:active' });
  assert.deepEqual(searched.names, ['demo-agent', 'promo-demo-1']);
  assert.equal(searched.counts.all, searched.rows.length);
  log('gateway', JSON.stringify({ browsed: browsed.names, searched: searched.names }));
  return { browsed: browsed.counts, searched: searched.counts, current: agent.current };
}

async function proveWorkbench({ page, drive }, name, target) {
  const { click, type, reach, shot } = drive;
  await open({ page }, '#sessions?facet=all');
  const browsed = await reach((s) => tmuxRows(s).includes('tmux:demo-agent'), `${name} browse`);
  for (const idle of IDLE) assert.equal(browsed.rows.includes(`tmux:${idle}`), false, idle);
  assert.equal(browsed.counts.all, browsed.rows.length, 'All counts what it lists');
  assert.match(browsed.agent, /active.*2 panes/);
  await shot(`${name}-1-browse-all`);

  await click("id('workbench-facet-runs')");
  await click("id('workbench-kind-run')");
  await reach((s) => s.allLabel === 'All', `${name} All claims no count it would not keep`);
  await click("id('workbench-facet-all')");
  await reach((s) => s.counts.all === browsed.counts.all, `${name} back to All`);

  await type("id('workbench-search-input')", 'demo');
  const searched = await reach((s) => s.rows.includes('tmux:promo-demo-1'), `${name} search`);
  assert.deepEqual(searched.rows.toSorted(), ['tmux:demo-agent', 'tmux:promo-demo-1']);
  assert.deepEqual(searched.counts, { all: 2, tmux: 2 });
  await shot(`${name}-2-search-demo`);

  await click(rowNamed('promo-demo-1'));
  const inspected = await reach(
    (s) => s.title.startsWith('promo-demo-1') && s.pane.includes('tmux: promo-demo-1'),
    `${name} inspector`,
  );
  assert.deepEqual(inspected.errors, []);
  await shot(`${name}-3-inspect`);

  await open({ page }, '#sessions?facet=all');
  await type("id('workbench-search-input')", 'demo-agent');
  await reach((s) => s.rows.length === 1, `${name} one match`);
  await page.session.call('Input.dispatchKeyEvent', {
    type: 'keyDown',
    key: 'Enter',
    code: 'Enter',
  });
  await page.session.call('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter' });
  const opened = await reach((s) => s.hash.includes('worker=') && s.terminal, `${name} Enter`);
  const ref = JSON.parse(new URLSearchParams(opened.hash.split('?')[1]).get('worker'));
  assert.deepEqual([ref.session, ref.target], ['demo-agent', target], 'Enter opens the main pane');
  await shot(`${name}-4-enter-opens`);
  log(`${name} workbench`, JSON.stringify({ counts: browsed.counts, rows: browsed.rows, target }));
}

/** Classic hides idle shells until a search asks for one. */
async function proveClassic({ page, drive }) {
  const { click, type, reach, shot } = drive;
  await open({ page }, '#sessions?facet=all');
  await click("id('sessions-workbench-classic-btn')");
  const hidden = await reach((s) => s.classic.includes('demo-agent'), 'classic rail');
  assert.equal(hidden.classic.includes('promo-demo-1'), false);
  await type("id('sessions-search')", 'promo');
  const found = await reach((s) => s.classic.includes('promo-demo-1'), 'classic search');
  assert.deepEqual(found.classic, ['promo-demo-1']);
  await shot('desktop-5-classic-search');
  log('classic search');
}

async function prove({ call, page, drive }) {
  startSessions();
  const gateway = await proveGateway(call);
  for (const [name, width, height, mobile] of [
    ['desktop', 1440, 900, false],
    ['phone', 390, 844, true],
  ]) {
    await resize(page, width, height, mobile);
    await proveWorkbench({ page, drive }, name, gateway.current.tmuxTarget);
  }
  await resize(page, 1440, 900, false);
  await proveClassic({ page, drive });
  return gateway;
}

const seed = 'apps/command-center/scripts/sessions-workbench-proof-fixture.mts';
await runProof(seed, STATE, prove, { built: true });
