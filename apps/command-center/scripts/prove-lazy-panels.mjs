// What Command Center loads on first use: conversation code, the Fleet view and its panels (Node
// Setup and the slot cards), the shell's menus and dialogs, and every lazy route, with real clicks
// and keys at 1280x860 and 375x812 on the private stack of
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
  seed,
  startStack,
  stopStack,
  until,
} from './shell-redesign-proof-fixture.mjs';

const started = Date.now();
const log = (step, detail = '') =>
  console.log(`[${((Date.now() - started) / 1000).toFixed(1)}s] ${step} ${detail}`.trimEnd());

const setup = (machine) => `ids('machine-accounts-btn')[${machine}]`;
const MODALS = "all.filter(e=>e.classList.contains('setup-modal')&&shown(e))";
const SETUP_ERROR = "all.find(e=>e.dataset?.lazyOverlayError==='machine-setup-modal')";
const setupErrorButton = (action) => `all.find(e=>e.dataset?.${action}==='machine-setup-modal')`;
const CARDS = "all.filter(e=>e.tagName==='SLOT-CARD'&&shown(e))";
const button = (label) =>
  `all.find(e=>e.tagName==='BUTTON'&&e.textContent.trim()==='${label}'&&shown(e))`;

const setupClosed = (machine) =>
  `return !${MODALS}.length&&!${SETUP_ERROR}&&!${setup(machine)}.classList.contains('open')&&focused()===${setup(machine)};`;
/** Exactly one modal, for that machine, with focus. */
const setupOpen = (machine) =>
  `const m=${MODALS};return m.length===1&&m[0].querySelector('.setup-title').textContent==='${machine}'&&focused()===m[0];`;
const ERROR_FOCUSED = `const d=${SETUP_ERROR}?.querySelector('[role=dialog]');return Boolean(d)&&focused()===d;`;

const escape = (key) => key('Escape', 'Escape', 27);

/** A new document, so every chunk is asked for again; done once `ready` holds in it. */
async function fresh({ read, reach, reload }, ready) {
  const before = await read('return performance.timeOrigin;');
  await reload();
  await reach(`return performance.timeOrigin!==${before}&&${ready};`, 'reloaded');
}
const TABLE = "ids('machine-accounts-btn').length===2";

/** `next(act)` does `act`, then waits for a request it made for a URL containing `name` to fail. */
async function watchFailures(page, name) {
  await page.session.call('Network.enable');
  const wanted = new Set();
  let failures = 0;
  const stops = [
    page.session.on('Network.requestWillBeSent', ({ requestId, request }) => {
      if (request.url.includes(name)) wanted.add(requestId);
    }),
    page.session.on('Network.loadingFailed', ({ requestId }) => {
      if (wanted.has(requestId)) failures += 1;
    }),
  ];
  const next = async (act, label) => {
    const before = failures;
    await act();
    await until(() => failures > before, label);
  };
  return { next, stop: () => stops.forEach((stop) => stop()) };
}

/** Holds the next request for a URL containing `name`; `release` waits until it has arrived. */
async function hold(page, name) {
  await page.session.call('Network.enable');
  const held = [];
  const finished = new Set();
  const stops = [
    page.session.on('Fetch.requestPaused', (event) => held.push(event)),
    page.session.on('Network.loadingFinished', ({ requestId }) => finished.add(requestId)),
  ];
  await page.session.call('Fetch.enable', { patterns: [{ urlPattern: `*${name}*` }] });
  return {
    waiting: () => until(() => held.length > 0, `${name} is held`),
    release: async () => {
      for (const { requestId } of held)
        await page.session.call('Fetch.continueRequest', { requestId });
      await until(() => held.every((event) => finished.has(event.networkId)), `${name} arrived`);
      await page.session.call('Fetch.disable');
      stops.forEach((stop) => stop());
      // The page's own copy has evaluated once this import settles; then let it draw.
      const url = JSON.stringify(held[0].request.url);
      await page.evaluate(
        `import(${url}).then(()=>new Promise((done)=>requestAnimationFrame(()=>requestAnimationFrame(()=>done(true)))))`,
      );
    },
  };
}

/** Node Setup that fails to load: focus, Retry, Close and Escape, then a slow Retry cancelled. */
async function failedSetup({ read, reach, click, key, shot, block }, page, name) {
  await block('*machine-setup-modal*');
  const failed = await watchFailures(page, 'machine-setup-modal');
  await failed.next(() => click(setup(0)), 'the first load fails');
  await reach(ERROR_FOCUSED, 'a failed setup takes focus');
  await shot(`${name}-1-setup-blocked`);
  await escape(key);
  await reach(setupClosed(0), 'Escape closes the failed setup');
  await failed.next(() => click(setup(0)), 'opening again asks again');
  await reach(ERROR_FOCUSED, 'a second failure takes focus');
  for (const action of ['lazyViewRetry', 'lazyViewReload', 'lazyOverlayClose'])
    assert.equal(
      await read(`return blocked(${setupErrorButton(action)});`),
      '',
      `${name} ${action}`,
    );
  await failed.next(() => click(setupErrorButton('lazyViewRetry')), 'Retry asks again');
  await reach(`return Boolean(${SETUP_ERROR}?.contains(focused()));`, 'focus stays in the dialog');
  await click(setupErrorButton('lazyOverlayClose'));
  await reach(setupClosed(0), 'Close closes the failed setup');
  await failed.next(() => click(setup(0)), 'the last load fails');
  await reach(ERROR_FOCUSED, 'the last failure takes focus');
  failed.stop();
  await block();
  const slow = await hold(page, 'machine-setup-modal');
  await click(setupErrorButton('lazyViewRetry'));
  await slow.waiting();
  // Off the dialog, whose own Escape would hide a broken cancel.
  for (let tabs = 0; tabs < 3; tabs += 1) await key('Tab', 'Tab', 9);
  assert.equal(
    await read(`return Boolean(${SETUP_ERROR}?.contains(focused()));`),
    false,
    `${name} focus left the dialog`,
  );
  await escape(key);
  await reach(setupClosed(0), 'Escape cancels a slow Retry');
  await slow.release();
  assert.equal(await read(setupClosed(0)), true, `${name} a late Retry stays closed`);
}

/** Node Setup on a slow network: Escape from anywhere, and a second machine replaces the first. */
async function slowSetup(drive, page, name) {
  const { read, reach, click, key, route } = drive;
  let slow = await hold(page, 'machine-setup-modal');
  await click(setup(0));
  await slow.waiting();
  await key('Tab', 'Tab', 9);
  assert.equal(await read(`return focused()===${setup(0)};`), false, `${name} focus moved on`);
  await escape(key);
  await reach(setupClosed(0), 'Escape cancels the load from elsewhere');
  await slow.release();
  assert.equal(await read(setupClosed(0)), true, `${name} a late setup stays closed`);

  await fresh(drive, TABLE);
  slow = await hold(page, 'machine-setup-modal');
  await click(setup(0));
  await click(setup(1));
  await slow.waiting();
  await slow.release();
  await reach(setupOpen('proof-b'), 'only the second machine opens');
  await escape(key);
  await reach(setupClosed(1), 'Escape closes it, and nothing is behind it');

  await fresh(drive, TABLE);
  slow = await hold(page, 'machine-setup-modal');
  await click(setup(0));
  await slow.waiting();
  await click("id('fleet-search-input')");
  await page.session.call('Input.insertText', { text: 'proof-b' });
  await reach(
    "return ids('machine-accounts-btn').length===1&&location.hash.includes('q=proof-b');",
    'the fleet is filtered',
  );
  await slow.release();
  assert.equal(
    await read(`return !${MODALS}.length&&!${setup(0)}.classList.contains('open');`),
    true,
    `${name} a filtered-out machine's setup does not open on another`,
  );
  await route('#fleet', TABLE);
}

async function openSetup({ read, reach, click, key, shot }, name) {
  await click(setup(0));
  await reach(setupOpen('proof-a'), 'setup takes focus');
  await reach("return Boolean(id('machine-accounts-refresh'));", 'setup content');
  assert.equal(
    await read(`const b=box(${MODALS}[0]);return b.left>=0&&b.right<=innerWidth;`),
    true,
    `${name} setup fits`,
  );
  assert.equal(
    await read(`return getComputedStyle(${MODALS}[0]).overflowY;`),
    'auto',
    `${name} setup is styled`,
  );
  await shot(`${name}-2-setup`);
  await escape(key);
  await reach(setupClosed(0), 'Escape closes setup');
  await click(setup(0));
  await reach(setupOpen('proof-a'), 'reopened setup takes focus');
  await click(`${MODALS}[0].querySelector('.setup-head .setup-close')`);
  await reach(setupClosed(0), 'Close closes setup');
}

async function nodeSetup(drive, page, name) {
  await failedSetup(drive, page, name);
  await fresh(drive, TABLE);
  await slowSetup(drive, page, name);
  await openSetup(drive, name);
}

/** The table is the default; the cards load when chosen, or with a link to them. */
async function slotCards(drive, name) {
  const { reach, click, shot, block, route } = drive;
  await fresh(drive, TABLE);
  // Cards that came with the page would draw here, not fail.
  await block('*slot-card*');
  await click(button('cards'));
  const errors = "all.filter(e=>e.dataset?.lazyViewError==='slot-card'&&shown(e))";
  await reach(`return ${errors}.length===1;`, 'one load error for two machines');
  await shot(`${name}-3-cards-blocked`);
  await click(button('list'));
  await reach(`return ${TABLE};`, 'the table still works');
  await click(button('cards'));
  await block();
  await click("all.find(e=>e.dataset?.lazyViewRetry==='slot-card')");
  await reach(`return ${CARDS}.length===2;`, 'Retry shows both cards');
  await shot(`${name}-4-cards`);
  await fresh(drive, `${CARDS}.length===2`); // A link to the cards opens on them.
  await route('#fleet', `!${CARDS}.length&&${TABLE}`);
}

/** Fleet comes with its own route only: other pages leave it out, and a failed load can retry. */
async function fleetRoute(drive, page, name) {
  const { read, reach, click, shot, block, route } = drive;
  await route('#devices');
  await fresh(drive, "Boolean(tag('DEVICE-HUB'))");
  assert.equal(await read(`return ${fetched('fleet-canvas')};`), false, `${name} no fleet code`);
  const slow = await hold(page, 'fleet-canvas');
  await page.evaluate("location.hash='#fleet'");
  await slow.waiting();
  await reach(
    "const e=tag('FARM-HYDRATING');return Boolean(e)&&getComputedStyle(e).visibility==='visible';",
    'a slow fleet draws its skeleton',
  );
  await shot(`${name}-6-fleet-loading`);
  await slow.release();
  await reach(`return ${TABLE}&&!tag('FARM-HYDRATING');`, 'the fleet replaces its skeleton');
  await route('#devices');
  await fresh(drive, "Boolean(tag('DEVICE-HUB'))");
  await block('*fleet-canvas*');
  const failed = await watchFailures(page, 'fleet-canvas');
  await failed.next(() => page.evaluate("location.hash='#fleet'"), 'the fleet load fails');
  failed.stop();
  const retry = "all.find(e=>e.dataset?.lazyViewRetry==='fleet'&&shown(e))";
  await reach(`return Boolean(${retry});`, 'a failed fleet offers Retry');
  await shot(`${name}-6-fleet-blocked`);
  await block();
  await click(retry);
  await reach(`return ${TABLE};`, 'Retry draws the fleet');
  await fresh(drive, TABLE); // A link to the fleet opens on it.
}

/** Every route with its own loader in the shell's `lazy-panels.ts`. */
const ROUTES = {
  fleet: 'FLEET-CANVAS',
  native: 'NATIVE-SESSION-VIEW',
  copilot: 'CHAT-PANEL',
  terminal: 'TERMINAL-SPLIT-VIEW',
  'terminal?view=new': 'TERMINAL-LAUNCH-VIEW',
  plan: 'EXECUTION-PLAN-PANEL',
  runs: 'RUN-LIST',
  'run/proof-none': 'RUN-DETAIL',
  'runs/compare?a=proof-none&b=proof-other': 'RUN-COMPARE',
  'family/proof-none': 'FAMILY-OBSERVABILITY',
  prs: 'PR-BOARD',
  drops: 'CLIPBOARD-PANEL',
  dispatch: 'DISPATCH-WIZARD',
  decisions: 'DECISION-INBOX',
  config: 'CONFIG-PANEL',
  'config/shortcuts': 'KEYBOARD-SHORTCUTS-SETTINGS',
  'config/interface': 'INTERFACE-TOOLBAR-SETTINGS',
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

const CONVERSATION_CODE = ['native-session-observation', 'conversation-runtime-bundle'];
const fetched = (name) =>
  `performance.getEntriesByType('resource').some(e=>e.name.includes('${name}')&&e.responseStatus===200)`;
const COPILOT_ALERT =
  "all.some(e=>shown(e)&&/needs attention/.test((e.title??'')+(e.getAttribute?.('aria-label')??'')+text(e)))";

/** No conversation code without a conversation; a Co-Pilot brings it, and so does a chat. */
async function conversations(drive, page, client, name) {
  const { read, reach, click, block, route, shot } = drive;
  await fresh(drive, TABLE);
  for (const chunk of CONVERSATION_CODE)
    assert.equal(
      await read(`return ${fetched(chunk)};`),
      false,
      `${name} fleet leaves out ${chunk}`,
    );

  // The Co-Pilot starts while its alert code cannot load; its next status brings the code after all.
  await block('*native-session-observation*');
  const failed = await watchFailures(page, 'native-session-observation');
  let chatHash;
  await failed.next(async () => {
    chatHash = await seed(client);
  }, 'the first load of the alert code fails');
  failed.stop();
  await reach(
    "return Boolean(document.querySelector('farm-app').pinnedCopilotSession);",
    'Co-Pilot',
  );
  assert.equal(await read(`return ${fetched('native-session-observation')};`), false, 'blocked');
  await block();
  const { session } = await client.call('copilot.status', {});
  const target = {
    sessionId: session.nativeSession.sessionId,
    executionNodeId: session.nativeSession.executionNodeId ?? 'local',
  };
  await client.call('copilot.configure', { displayName: 'lead again' });
  for (const chunk of CONVERSATION_CODE) await reach(`return ${fetched(chunk)};`, `${chunk} loads`);
  const sidebar = "document.querySelector('.fa-nav-toggle')";
  await click(sidebar);
  await reach("return text(id('sidebar-settings')).includes('Settings');", 'expanded sidebar');
  assert.equal(await read(`return ${COPILOT_ALERT};`), false, 'no alert yet');
  const approval = { ...target, commandId: crypto.randomUUID(), text: 'approval' };
  await client.call('native.session.send', approval);
  await until(
    async () =>
      (await client.call('native.session.read', { ...target, limit: 1 })).session.state ===
      'waiting',
    'the Co-Pilot waits for an approval',
  );
  await reach(`return ${COPILOT_ALERT};`, 'a waiting Co-Pilot asks for attention in the sidebar');
  await shot(`${name}-0-copilot-alert`);
  await click(sidebar);

  // A new document, opened straight on a chat.
  await route(chatHash);
  await fresh(drive, "Boolean(tag('NATIVE-SESSION-VIEW'))");
  await reach(
    "return text(tag('NATIVE-SESSION-VIEW')).includes('proof-board');",
    'saved transcript',
  );
  const { sessionId } = Object.fromEntries(new URLSearchParams(chatHash.split('?')[1]));
  const before = await read(
    "return text(tag('NATIVE-SESSION-VIEW')).split('streamed line').length;",
  );
  await client.call('native.session.send', {
    sessionId,
    executionNodeId: 'local',
    commandId: crypto.randomUUID(),
    text: 'streamed line',
  });
  await reach(
    `return text(tag('NATIVE-SESSION-VIEW')).split('streamed line').length>${before};`,
    'a new message streams in',
  );
  await shot(`${name}-0-chat`);
}

/** The shell's own menus and dialogs, each opened the way an operator opens it. */
async function overlays({ reach, click, key, route, shot }, name) {
  await route('#fleet', TABLE);
  const version = "document.querySelector('.fa-version-footer')";
  const dialogs = [
    ['palette', () => key('K', 'KeyK', 75, 12), "id('cc-command-palette')"],
    ['shortcuts', () => key('?', 'Slash', 191, 8), "id('keyboard-shortcuts-modal')"],
    ['version', () => click(version), "document.querySelector('.fa-version-modal')"],
    [
      'whats-new',
      async () => {
        await click(version);
        await click(button("What\\'s new"));
      },
      button('Got it'),
    ],
    [
      'pairing',
      async () => {
        await click("id('connection-host-pill')");
        await click("id('connection-details-popover').querySelector('.details-action')");
      },
      "all.find(e=>e.className?.startsWith?.('pairing-')&&shown(e))",
    ],
    [
      'account',
      () => click("id('account-menu')"),
      "document.querySelector('.fa-account-menu[open] [data-testid=account-sign-out]')",
      () => click("id('account-menu')"),
    ],
    ['quick-actions', () => click("id('cc-copilot-overlay-trigger')"), "id('quick-actions-menu')"],
    ['copilot-drawer', () => key('J', 'KeyJ', 74, 12), "id('cc-copilot-overlay-drawer')"],
  ];
  for (const [label, open, dialog, close = () => escape(key)] of dialogs) {
    await open();
    await reach(`return Boolean(${dialog});`, `${label} opens`);
    await shot(`${name}-5-${label}`);
    await close();
    await reach(`return !${dialog};`, `${label} closes`);
  }
}

async function main() {
  const { client, token } = await startStack();
  log('gateway and UI up');
  const { page, errors } = await openBrowser();
  const drive = driver(page);
  await signIn(page, drive, token);
  await conversations(drive, page, client, 'desktop');
  log('conversation code on demand');
  for (const viewport of VIEWPORTS) {
    const [name] = viewport;
    await setViewport(page, viewport);
    await drive.route('#fleet');
    await fresh(drive, TABLE);
    await nodeSetup(drive, page, name);
    log(`${name} Node Setup`);
    await slotCards(drive, name);
    log(`${name} slot cards`);
    await fleetRoute(drive, page, name);
    log(`${name} fleet on demand`);
    await overlays(drive, name);
    log(`${name} menus and dialogs`);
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
