// The fleet panels Command Center loads on first use (Node Setup and the slot cards), and every lazy
// route, with real clicks and keys at 1280x860 and 375x812 on the private stack of
// prove-shell-redesign.mjs. Run it against the built bundle, where the real chunks are:
//   yarn --cwd apps/command-center/ui build
//   SHELL_PROOF_DIST=1 FARMSLOT_CDP_PORT=<port> \
//     node --import tsx apps/command-center/scripts/prove-lazy-panels.mjs
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import path from 'node:path';

import {
  closeBrowser,
  driver,
  openBrowser,
  setViewport,
  signIn,
  VIEWPORTS,
} from './shell-redesign-proof-browser.mjs';
import {
  interrupted,
  output,
  startStack,
  stopStack,
  until,
} from './shell-redesign-proof-fixture.mjs';

const started = Date.now();
const log = (step, detail = '') =>
  console.log(`[${((Date.now() - started) / 1000).toFixed(1)}s] ${step} ${detail}`.trimEnd());

const SETUP = "ids('machine-accounts-btn')[0]";
const MODAL = "all.find(e=>e.classList.contains('setup-modal')&&shown(e))";
const SETUP_ERROR = "all.find(e=>e.dataset?.lazyOverlayError==='machine-setup-modal')";
const CARDS = "all.filter(e=>e.tagName==='SLOT-CARD'&&shown(e))";
const button = (label) =>
  `all.find(e=>e.tagName==='BUTTON'&&e.textContent.trim()==='${label}'&&shown(e))`;
const fetched = (name) =>
  `return performance.getEntriesByType('resource').some(e=>e.name.includes('${name}'));`;

/** Node Setup: a failed load, a slow one closed early, then the modal itself. */
async function nodeSetup({ read, reach, click, key, shot, block }, page, name) {
  assert.equal(await read(fetched('machine-setup-modal')), false, `${name} setup is not preloaded`);
  const errorFocused = `const d=${SETUP_ERROR}?.querySelector('[role=dialog]');return Boolean(d)&&focused()===d;`;
  const closed = `return !${MODAL}&&!${SETUP_ERROR}&&focused()===${SETUP};`;

  await block('*machine-setup-modal*');
  await click(SETUP);
  await reach(errorFocused, 'a failed setup takes focus');
  await shot(`${name}-1-setup-blocked`);
  await key('Escape', 'Escape', 27);
  await reach(closed, 'Escape closes the failed setup');
  await click(SETUP);
  await reach(errorFocused, 'a second failure takes focus');
  for (const action of ['lazyViewRetry', 'lazyViewReload', 'lazyOverlayClose'])
    assert.equal(
      await read(`return blocked(all.find(e=>e.dataset?.${action}==='machine-setup-modal'));`),
      '',
      `${name} ${action}`,
    );
  const failures = [];
  const stopCounting = page.session.on('Network.loadingFailed', (event) => failures.push(event));
  await click("all.find(e=>e.dataset?.lazyViewRetry==='machine-setup-modal')");
  await until(() => failures.length > 0, 'Retry asks for the setup again');
  stopCounting();
  await reach(
    `return Boolean(${SETUP_ERROR}?.contains(focused()));`,
    'a failed Retry keeps focus in the dialog',
  );
  await click("all.find(e=>e.dataset?.lazyOverlayClose==='machine-setup-modal')");
  await reach(closed, 'Close closes the failed setup');
  await block();

  // Held in the network: Escape cancels, and the late arrival opens nothing.
  const held = [];
  const stopHolding = page.session.on('Fetch.requestPaused', (event) => held.push(event.requestId));
  await page.session.call('Fetch.enable', { patterns: [{ urlPattern: '*machine-setup-modal*' }] });
  await click(SETUP);
  await reach(`return ${SETUP}.classList.contains('open');`, 'setup is loading');
  await key('Escape', 'Escape', 27);
  await reach(`return !${SETUP}.classList.contains('open');`, 'Escape cancels the load');
  assert.ok(held.length > 0, `${name} the setup request was held`);
  await page.session.call('Fetch.disable');
  stopHolding();
  await reach(fetched('machine-setup-modal'), 'the held setup arrived');
  assert.equal(await read(closed), true, `${name} a late setup stays closed`);

  await click(SETUP);
  await reach(`const m=${MODAL};return Boolean(m)&&focused()===m;`, 'setup takes focus');
  await reach("return Boolean(id('machine-accounts-refresh'));", 'setup content');
  assert.equal(
    await read(`const b=box(${MODAL});return b.left>=0&&b.right<=innerWidth;`),
    true,
    `${name} setup fits`,
  );
  assert.equal(
    await read(`return getComputedStyle(${MODAL}).overflowY;`),
    'auto',
    `${name} setup is styled`,
  );
  await shot(`${name}-2-setup`);
  await key('Escape', 'Escape', 27);
  await reach(closed, 'Escape closes setup');
  await click(SETUP);
  await reach(`const m=${MODAL};return Boolean(m)&&focused()===m;`, 'reopened setup takes focus');
  await click(`${MODAL}.querySelector('.setup-head .setup-close')`);
  await reach(closed, 'Close closes setup');
}

/** The table is the default; the cards load when chosen, or with a link to them. */
async function slotCards({ read, reach, click, shot, block, reload, route }, name) {
  assert.equal(await read(fetched('slot-card')), false, `${name} cards are not preloaded`);
  await block('*slot-card*');
  await click(button('cards'));
  const errors = "all.filter(e=>e.dataset?.lazyViewError==='slot-card'&&shown(e))";
  await reach(`return ${errors}.length===1;`, 'one load error for two machines');
  await shot(`${name}-3-cards-blocked`);
  await click(button('list'));
  await reach("return ids('machine-accounts-btn').length===2;", 'the table still works');
  await click(button('cards'));
  await block();
  await click("all.find(e=>e.dataset?.lazyViewRetry==='slot-card')");
  await reach(`return ${CARDS}.length===2;`, 'Retry shows both cards');
  await shot(`${name}-4-cards`);
  await reload();
  await reach(`return ${CARDS}.length===2;`, 'a link to the cards opens on them');
  await route('#fleet', `!${CARDS}.length&&ids('machine-accounts-btn').length===2`);
}

const ROUTES = {
  native: 'NATIVE-SESSION-VIEW',
  copilot: 'CHAT-PANEL',
  terminal: 'TERMINAL-SPLIT-VIEW',
  plan: 'EXECUTION-PLAN-PANEL',
  runs: 'RUN-LIST',
  prs: 'PR-BOARD',
  drops: 'CLIPBOARD-PANEL',
  dispatch: 'DISPATCH-WIZARD',
  decisions: 'DECISION-INBOX',
  config: 'CONFIG-PANEL',
  doctor: 'GATEWAY-DOCTOR',
  devices: 'DEVICE-HUB',
  intelligence: 'INTELLIGENCE-INCIDENTS-PANEL',
  analytics: 'ANALYTICS-PANEL',
  evals: 'EVAL-COCKPIT',
  finetune: 'FINETUNE-PAGE',
  'slot/proof-a-1': 'SLOT-VIEW',
};

/** A production bundle hides the alpha screens until Settings shows them. */
async function showAlphaScreens({ reach, click, route }) {
  const toggle = "id('cc-feature-flag-alphaFeatures')";
  await route('#config?section=features', `Boolean(${toggle})`);
  if ((await reach(`return ${toggle}.checked?'on':'off';`, 'alpha switch')) === 'on') return;
  await click(toggle);
  await reach(`return ${toggle}.checked;`, 'alpha screens shown');
}

/** Each route's own chunks evaluate and draw, whatever order they load in. */
async function lazyRoutes({ read, reach }, page, name) {
  for (const [route, element] of Object.entries(ROUTES)) {
    await page.evaluate(`location.hash=${JSON.stringify(route)}`);
    await reach(`return Boolean(tag('${element}'));`, `${route} draws`);
    assert.equal(
      await read('return all.filter(e=>e.dataset?.lazyViewError).length;'),
      0,
      `${name} ${route} loads`,
    );
    assert.equal(
      await read('return document.documentElement.scrollWidth-innerWidth;'),
      0,
      `${name} ${route} overflow`,
    );
  }
}

async function main() {
  const { token } = await startStack();
  log('gateway and UI up');
  const { page, errors } = await openBrowser();
  const drive = driver(page);
  await signIn(page, drive, token);
  for (const viewport of VIEWPORTS) {
    const [name] = viewport;
    await setViewport(page, viewport);
    await drive.route('#fleet');
    await drive.reload();
    await drive.reach("return ids('machine-accounts-btn').length===2;", 'two machines');
    await nodeSetup(drive, page, name);
    log(`${name} Node Setup`);
    await slotCards(drive, name);
    log(`${name} slot cards`);
    await showAlphaScreens(drive);
    await lazyRoutes(drive, page, name);
    log(`${name} ${Object.keys(ROUTES).length} lazy routes`);
  }
  writeFileSync(path.join(output, 'results.json'), JSON.stringify({ errors }, null, 2));
  assert.deepEqual(errors, [], 'no console or page errors');
}

try {
  await Promise.race([main(), interrupted]);
  log('PASS', output);
} finally {
  try {
    await closeBrowser();
  } finally {
    await stopStack();
  }
}
