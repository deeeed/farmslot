// The Command Center shell, end to end: activity bar, filters, sidebar, Quick Actions, Settings tabs,
// Co-Pilot drawer with a sidekick, density presets, and the Chat / Workspace split. A private
// gateway, a local native host on the fixture runner, and real clicks and keys in a browser at
// 1280x860 and 375x812. Never touches the operator gateway.
// Run: FARMSLOT_CDP_PORT=<port> node --import tsx apps/command-center/scripts/prove-shell-redesign.mjs
// SHELL_PROOF_OUTPUT keeps screenshots and results.
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import { CdpSession, CdpWebPage } from '../../../packages/recipe-runner/src/runtime/cdp.ts';

import { pointerGestureEvents } from './cdp-pointer.mjs';
import {
  assertRunning,
  cdpPort,
  interrupted,
  output,
  readPrimaryNotes,
  seed,
  startStack,
  stopStack,
  ui,
  until,
  writePrimaryNotes,
} from './shell-redesign-proof-fixture.mjs';

const started = Date.now();
const log = (step, detail = '') =>
  console.log(`[${((Date.now() - started) / 1000).toFixed(1)}s] ${step} ${detail}`.trimEnd());

// Runs in the page: every element, through shadow roots, that is actually shown.
const PAGE_HELPERS = `
  const walk=r=>[...r.querySelectorAll('*')].flatMap(e=>e.shadowRoot?[e,...walk(e.shadowRoot)]:[e]);
  const all=walk(document);
  const shown=e=>{const b=e.getBoundingClientRect();return b.width>0&&b.height>0;};
  const ids=n=>all.filter(e=>e.dataset?.testid===n&&shown(e));
  const id=n=>ids(n)[0];
  const tag=n=>all.find(e=>e.tagName===n&&shown(e));
  const text=e=>(e?.shadowRoot??e)?.textContent.replace(/\\s+/g,' ').trim()??'';
  const box=e=>{if(!e)return null;const b=e.getBoundingClientRect();
    return {left:b.left,top:b.top,right:b.right,bottom:b.bottom};};
  // Why a press in the middle of \`e\` (its first line, when it wraps) would not reach it, or '' when it would.
  const blocked=e=>{if(!e)return 'missing';const b=e.getClientRects()[0];if(!b)return 'hidden';
    if(b.left<0||b.right>innerWidth+1||b.top<0||b.bottom>innerHeight+1)return 'off screen';
    const x=b.left+b.width/2,y=b.top+b.height/2;let t=document.elementFromPoint(x,y);
    while(t?.shadowRoot){const n=t.shadowRoot.elementFromPoint(x,y);if(!n||n===t)break;t=n;}
    return t&&(e.contains(t)||t.contains(e))?'':'under '+t?.tagName+' '+(t?.className??'');};`;
const inPage = (body) => `(()=>{${PAGE_HELPERS}${body}})()`;

let closeBrowser;
async function openBrowser() {
  const version = await (await fetch(`http://127.0.0.1:${cdpPort}/json/version`)).json();
  const browser = await CdpSession.connect(version.webSocketDebuggerUrl);
  assertRunning();
  const context = browser.call('Target.createBrowserContext');
  closeBrowser = async () => {
    const { browserContextId } = await context;
    await browser.call('Target.disposeBrowserContext', { browserContextId });
    browser.close();
  };
  const { browserContextId } = await context;
  const { targetId } = await browser.call('Target.createTarget', {
    url: `${ui}/#fleet`,
    browserContextId,
  });
  const targets = await (await fetch(`http://127.0.0.1:${cdpPort}/json/list`)).json();
  const page = await CdpWebPage.connectToTarget(targets.find((target) => target.id === targetId));
  const errors = [];
  await page.session.call('Runtime.enable');
  page.session.on('Runtime.exceptionThrown', (event) =>
    errors.push(event.exceptionDetails?.exception?.description ?? event.exceptionDetails?.text),
  );
  page.session.on('Runtime.consoleAPICalled', (event) => {
    // The proof server runs without Vite's reload socket; its notice is not the app's.
    const message = event.args?.map((arg) => arg.value ?? arg.description).join(' ') ?? '';
    if (event.type === 'error' && !message.startsWith('[vite]')) errors.push(message);
  });
  return { page, errors };
}

function driver(page) {
  const read = (body) => page.evaluate(inPage(body));
  const capture = async (name) => {
    const { data } = await page.session.call('Page.captureScreenshot', { format: 'png' });
    writeFileSync(path.join(output, `${name}.png`), Buffer.from(data, 'base64'));
  };
  const reach = (body, label) =>
    until(() => read(body), label).catch(async (error) => {
      await capture('failure');
      throw error;
    });
  const overflow = async (name) =>
    assert.equal(
      await read('return document.documentElement.scrollWidth-innerWidth;'),
      0,
      `${name} overflow`,
    );
  // A real press in the middle of the element, once nothing covers it and it holds still.
  const click = async (find) => {
    let last;
    let why = '';
    const point = await until(async () => {
      const next = await read(`const e=${find};if(!e||e.disabled)return null;
        e.scrollIntoView({block:'nearest'});const b=e.getClientRects()[0];if(!b)return null;
        return {x:b.left+b.width/2,y:b.top+b.height/2,why:blocked(e)};`);
      why = next?.why ?? 'missing or disabled';
      const settled = next && !why && last?.x === next.x && last.y === next.y;
      last = next;
      return settled ? next : null;
    }, find).catch(async (error) => {
      await capture('failure');
      throw new Error(`${error.message} (${why})`);
    });
    for (const event of pointerGestureEvents(point))
      await page.session.call('Input.dispatchMouseEvent', event);
  };
  const key = async (name, code, windowsVirtualKeyCode, modifiers = 0) => {
    for (const type of ['keyDown', 'keyUp'])
      await page.session.call('Input.dispatchKeyEvent', {
        type,
        key: name,
        code,
        windowsVirtualKeyCode,
        modifiers,
      });
  };
  const route = async (hash, ready = 'true') => {
    await page.evaluate(`location.hash=${JSON.stringify(hash)}`);
    await reach(`return ${ready};`, hash);
  };
  const shot = async (name) => {
    await capture(name);
    await overflow(name);
  };
  return { read, reach, click, key, route, shot };
}

const CAPACITY = "tag('SLOT-CAPACITY-STRIP')";

async function barAndFilters({ read, reach, click, key, route, shot }, name, chatHash) {
  await route('#fleet', `text(${CAPACITY}).includes('2 slots')`);
  await reach("return text(id('activity-pill-needs-you')).endsWith('1');", 'waiting chat counted');
  const controls = [
    'activity-pill-sessions',
    'activity-pill-runs',
    'activity-pill-needs-you',
  ].concat(['connection-host-pill', 'copy-view-link', 'sidebar-settings']);
  for (const control of controls)
    assert.equal(await read(`return blocked(id('${control}'));`), '', `${name} ${control}`);
  assert.equal(
    await read("return id('activity-pill-sessions').getAttribute('aria-label');"),
    'Sessions: 0 running, 1 waiting',
  );
  const strip = await read(`return box(${CAPACITY}).right<=innerWidth;`);
  assert.equal(strip, true, `${name} slot capacity fits`);
  await shot(`${name}-1-fleet`);

  // Both notices at once, handed over where the gateway event and the build poller deliver them.
  const quota = (remaining) => `import('/src/state.ts').then(m=>m.updateGitHubQuota({resource:
    'graphql',limit:5000,remaining:${remaining},percentUsed:${100 - remaining / 50},
    observedAt:new Date().toISOString(),resetAt:new Date(Date.now()+3600000).toISOString()}));`;
  await read(`return ${quota(400)}`);
  await read("document.querySelector('farm-app').uiUpdateNextAsset='/assets/index-proof0000.js';");
  const notices = ['github-quota-warning', 'cc-ui-update-reload', 'cc-ui-update-dismiss'];
  await reach(`return ${JSON.stringify(notices)}.every(n=>id(n));`, 'quota and update notices');
  for (const control of [...controls, ...notices])
    assert.equal(await read(`return blocked(id('${control}'));`), '', `${name} + ${control}`);
  await shot(`${name}-1-notices`);
  await click("id('cc-ui-update-dismiss')");
  await read(`return ${quota(5000)}`);
  await reach(`return !${JSON.stringify(notices)}.some(n=>id(n));`, 'notices gone');

  await click("id('connection-host-pill')");
  await reach("return !blocked(id('connection-details-popover'));", 'connection details');
  assert.match(
    await read("return text(id('connection-details-popover'));"),
    /ws:\/\/127\.0\.0\.1.*token.*GitHub.*pairing/,
  );
  await shot(`${name}-2-connection`);
  await key('Escape', 'Escape', 27);
  await reach("return !id('connection-details-popover');", 'connection details closed');

  // The copy result never pushes the bar's height around.
  const barHeight = "return tag('FLEET-SUMMARY-BAR').getBoundingClientRect().height;";
  const height = await read(barHeight);
  // Recorded in the page: a real write would replace the clipboard of whoever runs this.
  await read('navigator.clipboard.writeText=async t=>{window.proofCopied=t;};');
  await click("id('copy-view-link')");
  const feedback = "tag('COPY-VIEW-LINK').shadowRoot.querySelector('[role=status]')";
  await reach(`return text(${feedback})==='Link copied';`, 'copy result');
  assert.equal(await read('return window.proofCopied===location.href;'), true, 'copied link');
  assert.equal(await read(`return blocked(${feedback});`), '', `${name} copy result`);
  assert.equal(await read(barHeight), height, `${name} bar height`);

  for (const [pill, hash] of [
    ['sessions', '#sessions'],
    ['runs', '#runs'],
    ['needs-you', '#decisions'],
  ]) {
    await click(`id('activity-pill-${pill}')`);
    await reach(`return location.hash.startsWith('${hash}');`, `${pill} pill`);
  }

  for (const hash of [chatHash, '#drops', '#settings', '#doctor', '#sessions']) {
    await route(hash, "!id('global-filter-toggle')");
    assert.equal(await read("return Boolean(tag('SLOT-CAPACITY-STRIP'));"), false, hash);
  }
  await route('#fleet', "Boolean(id('global-filter-toggle'))");
  assert.equal(await read("return Boolean(id('global-filter-picker'));"), false, 'collapsed');
  await click("id('global-filter-toggle')");
  await click("id('global-filter-machines-proof-b')");
  await reach("return text(id('global-filter-active-chip')).startsWith('proof-b');", 'chip');
  await reach("return location.hash.includes('machines=proof-b');", 'filter in the address');
  await shot(`${name}-3-filter`);
  await click("id('global-filter-clear')");
  await reach("return !id('global-filter-active-chip');", 'cleared');
  await click("id('global-filter-toggle')");
}

async function launchers({ read, reach, click, key, shot }, name) {
  const sidebar = await read(`const region=all.find(e=>e.dataset?.testid==='sidebar-pinned-region');
    const style=getComputedStyle(region);
    return {primary:all.filter(e=>e.dataset?.sidebarGroup==='primary').map(e=>e.dataset.sidebarSection),
      secondary:all.filter(e=>e.dataset?.sidebarGroup==='secondary').length,
      fills:[style.flexGrow,style.maxHeight,style.overflowY],
      gap:document.querySelector('.fa-sidebar-footer').getBoundingClientRect().top-region.getBoundingClientRect().bottom,
      clipped:[...document.querySelectorAll('.fa-sidebar-footer .fa-nav-btn,.fa-version-footer')]
        .filter(shown).filter(e=>box(e).left<0||box(e).right>box(document.querySelector('farm-app > nav')).right)
        .map(e=>text(e)+JSON.stringify(box(e)))};`);
  assert.deepEqual(sidebar.primary, ['fleet', 'terminal', 'plan', 'runs', 'prs', 'drops']);
  assert.deepEqual(
    [sidebar.secondary, sidebar.fills, sidebar.clipped],
    [0, ['1', 'none', 'auto'], []],
    `${name} sidebar`,
  );
  assert.ok(
    sidebar.gap >= 0 && sidebar.gap <= 12,
    `pinned region ends at the footer: ${sidebar.gap}`,
  );

  const toggle = "document.querySelector('.fa-nav-toggle')";
  const pageWidth = "return document.querySelector('.fa-main').getBoundingClientRect().width;";
  const collapsedWidth = await read(pageWidth);
  await click(toggle);
  await reach("return text(id('sidebar-settings')).includes('Settings');", 'expanded sidebar');
  await delay(300); // The width transition.
  for (const control of ["id('sidebar-settings')", "document.querySelector('.fa-version-footer')"])
    assert.equal(await read(`return blocked(${control});`), '', `${name} expanded ${control}`);
  // A phone has no room beside the sidebar, so it opens over the page.
  if (name === 'phone') assert.equal(await read(pageWidth), collapsedWidth, 'page keeps its width');
  await shot(`${name}-4-sidebar-expanded`);
  // On a phone, following a link closes it and uncovers the page.
  await click(name === 'phone' ? "id('sidebar-settings')" : toggle);
  await reach("return !text(id('sidebar-settings')).includes('Settings');", 'collapsed sidebar');
  if (name === 'phone')
    await reach("return blocked(id('settings-tab-interface'))==='';", 'the page is uncovered');

  for (const [item, hash] of [
    ['dispatch', '#dispatch'],
    ['decisions', '#decisions'],
    ['config', '#config'],
    ['devices', '#devices'],
  ]) {
    await click("id('cc-copilot-overlay-trigger')");
    if (item === 'dispatch') {
      await reach("return Boolean(id('quick-actions-menu'));", 'Quick Actions');
      await shot(`${name}-4-quick-actions`);
    }
    await click(`id('quick-action-${item}')`);
    await reach(`return location.hash.startsWith('${hash}');`, `quick action ${item}`);
  }
  await key('k', 'KeyK', 75, 4);
  const entries = await reach(
    "const o=all.filter(e=>e.getAttribute?.('role')==='option'&&shown(e)).map(text);return o.length&&o;",
    'Quick Jump',
  );
  assert.ok(
    entries.some((entry) => entry.includes('Open Settings')),
    'Quick Jump lists Open Settings',
  );
  assert.ok(!entries.some((entry) => /\bConfig\b/.test(entry)), 'no Config label in Quick Jump');
  await key('Escape', 'Escape', 27);

  await click("id('sidebar-settings')");
  for (const [tab, hash, element] of [
    ['interface', '#config/interface', 'INTERFACE-TOOLBAR-SETTINGS'],
    ['doctor', '#doctor', 'GATEWAY-DOCTOR'],
  ]) {
    await click(`id('settings-tab-${tab}')`);
    await reach(`return location.hash.startsWith('${hash}')&&Boolean(tag('${element}'));`, tab);
    assert.equal(
      await read(`return getComputedStyle(tag('${element}')).paddingLeft;`),
      '16px',
      tab,
    );
    await shot(`${name}-5-settings-${tab}`);
  }
}

async function copilotDrawer({ read, reach, click, key, route, shot }, name, client) {
  const primary = async () => {
    const { session } = await client.call('copilot.status', {});
    const identity = [session.runtimeId, session.displayName, session.nativeSession?.sessionId];
    return [...identity, ...readPrimaryNotes()];
  };
  writePrimaryNotes();
  const before = await primary();
  await route('#fleet');
  await key('j', 'KeyJ', 74, 4);
  await reach("return text(id('copilot-drawer-primary')).includes('lead PRIMARY');", 'primary');
  const header = "document.querySelector('.fa-copilot-overlay-title')";
  assert.equal(await read(`return blocked(${header});`), '', `${name} Co-Pilot name is readable`);
  assert.match(await read(`return text(${header});`), /lead/);
  await shot(`${name}-6-drawer`);
  const count = await read("return ids('copilot-drawer-sidekick').length;");
  await click("id('copilot-quick-sidekick')");
  await reach(`return ids('copilot-drawer-sidekick').length===${count + 1};`, 'sidekick');
  const names = await read("return ids('copilot-drawer-sidekick').map(text);");
  assert.ok(
    names.every((label) => /^Sidekick( \d+)?$/.test(label)),
    names.join(),
  );
  assert.deepEqual(await primary(), before, 'the primary Co-Pilot is untouched');
  await shot(`${name}-7-sidekick`);
  await click("id('copilot-drawer-primary')");
  await click("id('copilot-customize-new-session')");
  await reach("return location.hash.startsWith('#sessions?view=new');", 'New Session');
}

async function presets({ read, reach, click, key, route, shot }, page, name, chatHash) {
  const buttons = ['native-workspace-toggle'];
  const chat = "Boolean(tag('NATIVE-SESSION-VIEW')?.shadowRoot.querySelector('.conversation'))";
  const choose = async (preset) => {
    await route('#config/interface', `Boolean(id('ui-density-preset-${preset}'))`);
    await click(`id('ui-density-preset-${preset}')`);
    await reach(
      `return id('ui-density-preset-${preset}').getAttribute('aria-pressed')==='true';`,
      preset,
    );
    await route(chatHash, chat);
  };
  const visible = () =>
    read(`return ['native-toggle-workspace'].concat(${JSON.stringify(buttons)}).filter(n=>id(n)).length
      +all.filter(e=>e.tagName==='BUTTON'&&shown(e)&&/^(Live Plan|Skills|Files \\/ Changes)/.test(text(e))).length;`);
  await choose('minimal');
  await until(async () => (await visible()) === 0, 'Minimal hides chat controls');
  await page.session.call('Page.reload');
  await reach(`return ${chat};`, 'chat after reload');
  assert.equal(await visible(), 0, 'Minimal survives reload');
  await click("id('cc-copilot-overlay-trigger')");
  const reveals = await reach(
    "const r=all.filter(e=>e.dataset?.testid?.startsWith('quick-action-reveal-')).map(text);return r.length&&r;",
    'hidden controls in Quick Actions',
  );
  assert.equal(reveals.length, 6, reveals.join());
  await key('Escape', 'Escape', 27);
  await choose('direct');
  await until(async () => (await visible()) > 0, 'Direct Access shows chat controls');
  assert.equal(await read("return Boolean(id('sidebar-secondary-shortcuts'));"), true);
  assert.equal(
    await read("return blocked(id('sidebar-settings'));"),
    '',
    'Settings still reachable',
  );
  await shot(`${name}-8-direct-access`);
  await choose('standard');
}

const WORKSPACE = "tag('NATIVE-WORKSPACE')";
const CONVERSATION = "all.find(e=>e.classList?.contains('conversation')&&shown(e))";

async function split({ read, reach, click, key, route, shot }, page, chatHash) {
  const share = () =>
    read(`const c=box(${CONVERSATION}),w=box(${WORKSPACE});
      return Math.round((c.right-c.left)/(w.right-c.left)*100);`);
  const openWorkspace = async () => {
    await key('D', 'KeyD', 68, 12);
    await reach("return Boolean(id('chat-workspace-divider'));", 'split');
  };
  await route(chatHash, `Boolean(${CONVERSATION})`);
  await openWorkspace();
  assert.equal(await share(), 50);
  await click("id('chat-workspace-divider')");
  for (let step = 0; step < 2; step += 1) await key('ArrowLeft', 'ArrowLeft', 37);
  await until(async () => (await share()) === 40, 'arrow keys resize');
  // Workspace keeps at least 350px, so 55% is about as far right as this window allows.
  const grab = await read(`const d=box(id('chat-workspace-divider')),c=box(${CONVERSATION}),
    w=box(${WORKSPACE}),x=(d.left+d.right)/2;
    return {x,y:(d.top+d.bottom)/2,dx:c.left+(w.right-c.left)*.55-x};`);
  for (const event of pointerGestureEvents(grab, { kind: 'drag', dx: grab.dx, dy: 0 }))
    await page.session.call('Input.dispatchMouseEvent', event);
  await until(async () => (await share()) === 55, 'dragging the divider resizes');
  await page.session.call('Page.reload');
  await reach(`return Boolean(${CONVERSATION});`, 'chat after reload');
  await openWorkspace();
  assert.equal(await share(), 55, 'the split survives reload');
  await click("id('workspace-expand-toggle')");
  await reach(`return !(${CONVERSATION});`, 'expanded');
  await shot('desktop-9-expanded');
  await click("id('workspace-expand-toggle')");
  await reach(`return Boolean(${CONVERSATION});`, 'restored');
  assert.equal(await share(), 55, 'Restore returns to the saved split');
  await key('D', 'KeyD', 68, 12);
}

/** A drop beside the chat has the Workspace's own Expand and Fullscreen. */
async function dropPreview({ read, reach, click, key, route, shot }, name, chatHash) {
  const link = "all.find(e=>e.tagName==='A'&&e.textContent.includes('drop=proof-board')&&shown(e))";
  await route(chatHash, `Boolean(${link})`);
  await click(link);
  await reach("return Boolean(id('workspace-drop-frame'));", 'drop preview');
  for (const control of ['workspace-drop-fullscreen', 'workspace-drop-close'])
    assert.equal(await read(`return blocked(id('${control}'));`), '', `${name} ${control}`);
  if (name === 'desktop') {
    await click("id('workspace-expand-toggle')");
    await reach(`return !(${CONVERSATION})&&Boolean(id('workspace-drop-frame'));`, 'drop expanded');
    await shot('desktop-10-drop-expanded');
    await click("id('workspace-expand-toggle')");
    await reach(`return Boolean(${CONVERSATION});`, 'drop restored');
  } else {
    assert.equal(await read("return Boolean(id('workspace-expand-toggle'));"), false, 'no split');
  }
  await click("id('workspace-drop-fullscreen')");
  await reach(
    `const b=box(id('workspace-drop-frame'));const f=tag('PREVIEW-FULLSCREEN-FRAME');
      return f?.fullscreen&&b.left===0&&b.right===innerWidth&&b.bottom===innerHeight;`,
    'drop fills the viewport',
  );
  await delay(300); // The sandboxed page paints in its own process.
  await shot(`${name}-11-drop-fullscreen`);
  await key('Escape', 'Escape', 27);
  await reach(
    "return !all.some(e=>e.tagName==='PREVIEW-FULLSCREEN-FRAME'&&e.fullscreen)&&Boolean(id('workspace-drop-frame'));",
    'Escape leaves the drop open',
  );
  // Keys pressed inside the sandboxed board stay there; Close is always on screen.
  await click("id('workspace-drop-fullscreen')");
  await click("id('workspace-drop-frame')");
  await click("id('preview-fullscreen-close')");
  await reach(
    "return !all.some(e=>e.tagName==='PREVIEW-FULLSCREEN-FRAME'&&e.fullscreen)&&Boolean(id('workspace-drop-frame'));",
    'Close after using the board',
  );
  await click("id('workspace-drop-close')");
  await reach("return !id('workspace-drop-frame');", 'drop closed');
}

async function main() {
  const { client, token } = await startStack();
  log('gateway and UI up');
  const chatHash = await seed(client);
  log('sessions, drops and Co-Pilot ready');

  const { page, errors } = await openBrowser();
  const drive = driver(page);
  await page.waitForSelector('.auth-secret', { timeoutMs: 60_000 });
  await page.setInput('.auth-secret', token);
  await page.click('.auth-submit');
  await until(() => page.evaluate("!!document.querySelector('.fa-main')"), 'authenticated UI');
  // A new browser profile gets the What's New notice once, over the whole page.
  await drive.click("all.find(e=>e.tagName==='BUTTON'&&e.textContent.trim()==='Got it')");
  for (const [name, width, height, mobile] of [
    ['desktop', 1280, 860, false],
    ['phone', 375, 812, true],
  ]) {
    await page.session.call('Emulation.setDeviceMetricsOverride', {
      width,
      height,
      deviceScaleFactor: 1,
      mobile,
    });
    await barAndFilters(drive, name, chatHash);
    await launchers(drive, name);
    await copilotDrawer(drive, name, client);
    await presets(drive, page, name, chatHash);
    if (name === 'desktop') await split(drive, page, chatHash);
    await dropPreview(drive, name, chatHash);
    log(`${name} passed`);
  }
  writeFileSync(path.join(output, 'results.json'), JSON.stringify({ errors }, null, 2));
  assert.deepEqual(errors, [], 'no console or page errors');
}

try {
  await Promise.race([main(), interrupted]);
  log('PASS', output);
} finally {
  try {
    await closeBrowser?.();
  } finally {
    await stopStack();
  }
}
