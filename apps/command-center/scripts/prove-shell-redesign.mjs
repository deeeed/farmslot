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

import { pointerGestureEvents } from './cdp-pointer.mjs';
import { closeBrowser, driver, openBrowser } from './shell-redesign-proof-browser.mjs';
import {
  interrupted,
  output,
  readPrimaryNotes,
  seed,
  startStack,
  stopStack,
  until,
  writePrimaryNotes,
} from './shell-redesign-proof-fixture.mjs';

const started = Date.now();
const log = (step, detail = '') =>
  console.log(`[${((Date.now() - started) / 1000).toFixed(1)}s] ${step} ${detail}`.trimEnd());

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
    ['runs', '#sessions?kind=run'],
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

// The menu loads on first use. However that goes, focus ends on its first item, and Escape gives it back.
async function quickActionsLoad({ reach, click, key, block, reload }, name) {
  const trigger = "id('cc-copilot-overlay-trigger')";
  if (name === 'phone') {
    // A page that cannot load the menu says so and offers Retry.
    await reload();
    await reach(`return Boolean(${trigger});`, 'reloaded');
    await block('*quick-actions-menu*');
    await click(trigger);
    const retry = "all.find(e=>e.dataset?.lazyViewRetry==='quick-actions-menu')";
    await reach(`return Boolean(${retry});`, 'a failed menu offers Retry');
    await block();
    await click(retry);
  } else await click(trigger);
  await reach(
    "const e=focused();return Boolean(e)&&e===id('quick-actions-menu')?.querySelector('[role=menuitem]');",
    'the first quick action has focus',
  );
  await key('Escape', 'Escape', 27);
  await reach(
    `return !id('quick-actions-menu')&&focused()===${trigger};`,
    'Escape closes the menu',
  );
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
  assert.deepEqual(sidebar.primary, ['fleet', 'terminal', 'plan', 'prs', 'drops']);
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
  if (name === 'phone') {
    const collapsed = "!text(id('sidebar-settings')).includes('Settings')";
    await reach("return blocked(id('settings-tab-interface'))==='';", 'the page is uncovered');
    // So does Quick Jump, opened from the sidebar itself.
    await click(toggle);
    await click("id('cc-command-palette-trigger')");
    await reach(
      `return ${collapsed}&&all.some(e=>e.getAttribute?.('role')==='option'&&shown(e));`,
      'Quick Jump closes it',
    );
    await key('Escape', 'Escape', 27);
    // And so does tabbing past its last control, which would otherwise focus something covered.
    await click(toggle);
    await reach("return text(id('sidebar-settings')).includes('Settings');", 'expanded again');
    const inSidebar = "document.activeElement.closest('farm-app > nav')";
    for (let tab = 0; tab < 40 && (await read(`return Boolean(${inSidebar});`)); tab += 1)
      await key('Tab', 'Tab', 9);
    const pageFocus = `return ${collapsed}&&document.querySelector('.fa-main')
      .contains(document.activeElement)&&blocked(focused())==='';`;
    await reach(pageFocus, 'tabbing out closes it');
    await delay(300); // The width transition.
    assert.equal(await read(pageFocus), true, 'focus stays on a visible page control');
  }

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
    read(`return ids('native-workspace-toggle').length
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
    // The shortcut works once the session allows a Workspace, which is when this button appears.
    await reach("return Boolean(id('native-workspace-toggle'));", 'Workspace available');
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
    await quickActionsLoad(drive, name);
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
    await closeBrowser();
  } finally {
    await stopStack();
  }
}
