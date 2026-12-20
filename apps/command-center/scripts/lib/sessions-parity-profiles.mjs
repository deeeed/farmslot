// The parts of prove-sessions-parity.mjs about who gets the workbench: an administrator by default,
// one who chose the classic view only from a workbench link, and an operator, whom the gateway
// refuses it to, never.
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';

import { viewRouteFromCompanionLink } from '@farmslot/protocol/surfaces/view-links';

import { linkQuery as query } from './sessions-parity-companion-links.mjs';
import { log, open, reload, resize } from './sessions-proof-stack.mjs';

const without = (params, ...keys) =>
  Object.fromEntries(Object.entries(params).filter(([key]) => !keys.includes(key)));
/** View parameters only: the shell adds its own sidebar state. */
export const viewParams = (hash) => without(query(hash), 'panels', 'sidebarWidth');

/** Selects the workbench's search text and deletes it, by key. */
export async function clearSearch({ page, drive }) {
  await drive.click("id('workbench-search-input')");
  for (const command of ['selectAll', 'deleteBackward'])
    for (const type of ['keyDown', 'keyUp'])
      await page.session.call('Input.dispatchKeyEvent', {
        type,
        key: 'Unidentified',
        ...(type === 'keyDown' ? { commands: [command] } : {}),
      });
}

/** The terminals are up, not a workbench still loading. */
const classic = (s) => s.classic && !s.workbench;

/**
 * The workbench is on by default. Choosing the classic view lasts; a workbench link then opens the
 * workbench for that visit only.
 */
export async function freshProfile(ctx, matrix, everyWay) {
  const { drive, page, runs } = ctx;
  const { click, reach } = drive;
  const found = (s) => s.workbench && s.rows.map((row) => row.key).join() === `run:${runs.linked}`;
  const link = '#sessions?kind=run&sessionQuery=PARITY-LINKED';
  const saved = () => page.evaluate("localStorage.getItem('farmslot:sessions-workbench')");
  assert.equal(await saved(), null, 'a fresh profile saved no choice');
  await open({ page }, '#sessions');
  await reach((s) => s.workbench, 'workbench by default');
  await reload({ page });
  await reach((s) => s.workbench, 'workbench by default: reload');

  await click("id('sessions-workbench-classic-btn')");
  await reach(classic, 'classic view chosen');
  await reload({ page });
  await reach(classic, 'classic view chosen: reload');
  await everyWay(ctx, matrix, 'workbench-link-fresh', link, `${link}&facet=runs`, found);
  await open({ page }, '#sessions');
  await reach(classic, 'a workbench link leaves the choice');
  assert.equal(await saved(), 'false');
  await open({ page }, link);
  await reach(found, 'workbench link');
  await click("id('sessions-workbench-classic-btn')");
  await reach((s) => classic(s) && !query(s.hash).facet, 'back to the terminals');
  await reload({ page });
  await reach(classic, 'back to the terminals: reload');

  // Back and Forward between two Sessions links: each address keeps its own view.
  await open({ page }, '#sessions');
  await reach(classic, 'plain Sessions');
  await page.evaluate("location.hash='#sessions?facet=runs'");
  await reach((s) => s.workbench, 'workbench from Sessions');
  await page.evaluate('history.back()');
  await reach(classic, 'plain Sessions: back');
  await page.evaluate('history.forward()');
  await reach((s) => s.workbench, 'workbench from Sessions: forward');

  // What Companion shares when only a search is set, then with that search cleared.
  const shared = viewRouteFromCompanionLink('farmslot://workers?sessionQuery=PARITY-LINKED');
  await open({ page }, shared);
  await reach(found, 'a search shared from Companion');
  await clearSearch(ctx);
  const all = await reach((s) => s.workbench && s.rows.length > 1, 'shared search cleared');
  assert.deepEqual(viewParams(all.hash), { facet: 'all' });

  // Back before typed text is searched: the search must not come after it.
  await page.evaluate("location.hash='#sessions?facet=all&sessionQuery=PARITY-LINKED'");
  await reach(found, 'a search to go back from');
  await click("id('workbench-search-input')");
  const typing = Date.now();
  await page.session.call('Input.insertText', { text: 'x' });
  // One call, so the typed text is seen in the box and the address and then left at once.
  const typed =
    await page.evaluate(`(()=>{const find=(root)=>{for(const e of root.querySelectorAll('*')){
    if(e.dataset?.testid==='workbench-search-input')return e;const f=e.shadowRoot&&find(e.shadowRoot);if(f)return f}};
    const seen=[find(document).value,location.hash];history.back();return seen})()`);
  assert.match(typed[0], /x/);
  assert.equal(query(typed[1]).sessionQuery, typed[0]);
  assert.ok(Date.now() - typing < 170, 'left before the typed text was searched');
  await reach((s) => !s.benchSearch && s.rows.length > 1, 'back from typed text');
  await delay(600);
  await reach((s) => !s.benchSearch && s.rows.length > 1, 'typed text stays undone');

  await open({ page }, '#sessions');
  await reach(classic, 'still classic at the end');
  await click("id('sessions-workbench-enable-btn')");
  await reach((s) => s.workbench, 'workbench turned on');
  await reload({ page });
  await reach((s) => s.workbench, 'workbench turned on: reload');
}

/** `workbench.*` is admin-only: an operator's workbench link still leads to the runs. */
export async function operatorLinks({ client, signIn }) {
  const { principal } = await client.call('principal.create', {
    subject: { type: 'service', displayName: 'Parity operator' },
    roles: [{ role: 'operator', scope: { kind: 'global' } }],
  });
  const { secret } = await client.call('credential.issue', {
    principalId: principal.id,
    displayName: 'parity',
  });
  const { page, drive } = await signIn(secret);
  await resize(page, 1280, 860, false);
  await open({ page }, '#sessions?facet=runs');
  const terminals = (s) => classic(s) && !s.turnOn;
  await drive.reach(terminals, 'an operator keeps the terminals');
  await open({ page }, '#sessions');
  await drive.reach(terminals, 'an operator keeps the terminals: the default');
  // The setting an administrator left in this browser does not open it either.
  await page.evaluate("localStorage.setItem('farmslot:sessions-workbench','true')");
  await open({ page }, '#sessions');
  await drive.reach(terminals, 'an operator keeps the terminals: setting on');
  await drive.click("id('sessions-run-list-link')");
  await drive.reach((s) => s.inventory && s.refs.includes('PARITY-NESTED'), 'operator run list');
  log('operator links');
}
