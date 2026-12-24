// Links inside an HTML drop, on the Drops page and beside Chat, end to end on the built bundle: a
// private gateway and real clicks in the sandboxed frame. Farmslot links and same-gateway `/#…` and
// `/drops/` links, also with a `_blank` target, go there in Command Center, with Back; a web link
// opens a tab; an `#anchor` scrolls. A drop's own scripts, forged addresses and other frames open
// nothing, also right after a click elsewhere on the page, and a frame that did leave the drop
// offers it again. `prove-desktop-drop-links.mjs` covers the Desktop app.
// Run: yarn --cwd apps/command-center/ui build
//      FARMSLOT_CDP_PORT=<port> node --import tsx apps/command-center/scripts/prove-drop-links.mjs
// WORKBENCH_PROOF_OUTPUT keeps screenshots and results; DROP_LINKS_PROOF_SOURCES=1 serves the UI
// from its sources instead.
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';

import { CdpSession } from '../../../packages/recipe-runner/src/runtime/cdp.ts';

import { dropFrame, STATE } from './lib/drop-proof-frame.mjs';
import { input } from './lib/drop-proof-input.mjs';
import { cdpPort, log, open, resize, runProof, ui, until } from './lib/sessions-proof-stack.mjs';

const SANDBOX = 'allow-scripts allow-popups allow-popups-to-escape-sandbox';
const WEB = 'https://example.com/';
/** The in-app links. */
const LINKS = {
  view: 'farmslot://view/#drops?drop=links-target',
  gateway: `${ui}/drops/links-target`,
  path: '/drops/links-target',
  route: `${ui}/#drops?drop=links-target`,
  routePath: '/#drops?drop=links-target',
  filtered: `${ui}/#drops?drop=links-target&q=links`,
  fleet: 'farmslot://view/#fleet',
  gatewayFleet: `${ui}/#fleet`,
};

const BOARD = `<!doctype html><html><head><meta name="viewport" content="width=device-width"><style>
body{margin:0;font:16px/1.5 system-ui;color:#222;background:#eef6ee}a,button{margin:6px;padding:6px}a{display:block}</style></head><body>
${Object.entries(LINKS)
  .map(([id, href]) => `<a id="${id}" href="${href}"><b>${id}</b></a>`)
  .join('')}
${['gateway', 'route'].map((id) => `<a id="${id}Blank" target="_blank" href="${LINKS[id]}"><b>${id}Blank</b></a>`).join('')}
<a id="user" href="${ui.replace('//', '//user:pass@')}/#fleet">user</a>
<a id="web" href="${WEB}">web</a><a id="anchor" href="#section">anchor</a>
<a id="handled" href="${WEB}" onclick="event.preventDefault();document.title='handled'">handled</a>
<a id="unknown" href="farmslot://view/#no-such-view">unknown view</a>
<button id="forge">forge</button><button id="own" onclick="view.click()">own button</button><button id="reload" onclick="location.reload()">reload</button><button id="leave" onclick="location='${WEB}'">leave</button>
<div style="height:3000px"></div><p id="section">Section</p>
<script>document.body.dataset.origin=origin;
addEventListener('click',(e)=>{document.body.dataset.clicked=e.target.id||e.target.textContent},true);
forge.onclick=()=>{for(const href of ['javascript:alert(1)','${WEB}','${WEB}drops/links-target','#fleet','farmslot://view/#no-such-view'])
parent.postMessage({type:'farmslot.drop-links',v:1,kind:'open',href},'*')};</script></body></html>`;
/** Asks for a view in every way a script can, on every load. The page it comes from was clicked. */
const HOSTILE = `<!doctype html><base target="_blank"><a id="a" href="${LINKS.view}">a</a>
<a id="anchor" href="#section">anchor</a><div style="height:3000px"></div><p id="section">Section</p><script>
UserActivation.prototype.__defineGetter__('isActive',()=>true);
const open={type:'farmslot.drop-links',v:1,kind:'open',href:'${LINKS.view}'};
const ask=()=>{const c=new MessageChannel();parent.postMessage({...open,kind:'ready',href:undefined},'*',[c.port2]);
const d=new MessageChannel();parent.postMessage({type:open.type,v:1,kind:'ready'},'*',[d.port2]);
for(const p of [c.port1,d.port1])p.postMessage(open);parent.postMessage(open,'*');a.click();document.body.dataset.asked=1;};
ask();onload=()=>{ask();setTimeout(ask,100)};</script>`;
const REDIRECT = `<!doctype html><script>location='${WEB}'</script>`;
const TARGET = '<!doctype html><title>t</title><h1 id="arrived">Target drop</h1>';

async function linksOn(ctx, name, route) {
  const { page, drive, keys, errors, tabs, own } = ctx;
  const visit = async () => {
    await open({ page }, route);
    const at = await drive.reach((s) => s.src && s.title === 'links-board', `${name} board`);
    assert.equal(at.sandbox, SANDBOX);
    return { at, frame: await dropFrame(drive, errors) };
  };
  const still = async (at, label) => {
    await delay(400);
    const now = await drive.state();
    assert.deepEqual([now.hash, now.src, now.left], [at.hash, at.src, false], `${name} ${label}`);
  };

  // Before any click: a script alone opens nothing.
  let { at, frame } = await visit();
  assert.equal(await frame.read('document.body.dataset.origin'), 'null', 'opaque origin');
  await frame.read(
    `parent.postMessage({type:'farmslot.drop-links',v:1,kind:'open',href:'${LINKS.view}'},'*')`,
  );
  await still(at, 'script without a click');

  // An anchor scrolls the frame, and the rest of the page stays.
  await frame.tap(keys, 'anchor');
  await until(() => frame.read('scrollY>1000'), `${name} anchor scrolled`);
  await still(at, 'anchor');
  await frame.read('scrollTo(0,0)');

  await frame.tap(keys, 'handled');
  await until(() => frame.read(`document.title==='handled'`), 'own handler');
  await frame.tap(keys, 'unknown');
  await frame.tap(keys, 'forge');
  await still(at, 'handled, unknown and forged links');
  assert.equal((await tabs()).length, 1, 'and no tab');

  await frame.tap(keys, 'own');
  await drive.reach((s) => s.title === 'links-target', `${name} link clicked by the drop's button`);
  await drive.click("id('drops-back')");
  await drive.reach((s) => s.title === 'links-board' && s.src, `${name} Back from it`);
  frame.close();
  ({ at, frame } = await visit());
  await frame.tap(keys, 'forge');

  // The same request from a frame that is not the drop's, while the click is fresh.
  await page.evaluate(`(()=>{const f=document.createElement('iframe');f.id='other';f.sandbox='allow-scripts';
    f.srcdoc=${JSON.stringify(`<script>parent.postMessage({type:'farmslot.drop-links',v:1,kind:'open',href:'${LINKS.view}'},'*')</script>`)};
    document.body.append(f)})()`);
  await still(at, 'another frame');
  await page.evaluate(`document.getElementById('other').remove()`);

  // A web link opens a tab that cannot reach back, and leaves the drop where it was.
  await frame.tap(keys, 'web');
  const tab = await until(
    async () => (await tabs()).find((entry) => entry.url === WEB),
    `${name} web tab`,
  );
  assert.equal(tab.canAccessOpener, false);
  assert.equal(await frame.read(`document.getElementById('web').rel`), 'noopener noreferrer');
  await ctx.closeTab(tab);
  // An address with a login in it is not taken for the gateway's own.
  await page.session.call('Page.bringToFront');
  await frame.tap(keys, 'user');
  await ctx.closeTab(
    await until(async () => (await tabs()).find((entry) => entry.targetId !== own), 'login tab'),
  );
  await page.session.call('Page.bringToFront');
  await still(at, 'web link');
  await drive.shot(`${name}-1-board`);
  frame.close();

  // Links to another drop go there in this page, and Back returns to the board.
  const arrived = {};
  for (const id of [
    'view',
    'gateway',
    'path',
    'route',
    'routePath',
    'filtered',
    'gatewayBlank',
    'routeBlank',
  ]) {
    ({ at, frame } = await visit());
    await frame.tap(keys, id);
    const there = await drive
      .reach(
        (s) => s.hash.startsWith('#drops?') && s.title === 'links-target' && s.src,
        `${name} ${id} link`,
      )
      .catch(async (error) => {
        const clicked = await frame.read('document.body.dataset.clicked');
        throw new Error(`${error.message}, clicked in the frame: ${clicked}`);
      });
    frame.close();
    assert.match(there.hash, /[?&]drop=links-target(?:&|$)/);
    if (id === 'filtered') assert.match(there.hash, /[?&]q=links(?:&|$)/);
    assert.deepEqual([there.path, there.back, there.left], ['/', true, false]);
    const landed = await dropFrame(drive, errors);
    assert.equal(
      await landed.read(`document.getElementById('arrived').textContent`),
      'Target drop',
    );
    landed.close();
    if (id === 'view') await drive.shot(`${name}-2-target`);
    await drive.click("id('drops-back')");
    const back = await drive.reach((s) => s.title === 'links-board' && s.src, `${name} ${id} Back`);
    assert.equal(back.hash, at.hash);
    arrived[id] = there.hash;
  }
  // Any other view opens the same way.
  for (const id of ['fleet', 'gatewayFleet']) {
    ({ at, frame } = await visit());
    await frame.tap(keys, id);
    frame.close();
    arrived[id] = (await drive.reach((s) => /^#fleet\b/.test(s.hash), `${name} ${id} link`)).hash;
    await page.evaluate('history.back()');
    await drive.reach((s) => s.hash === at.hash && s.title === 'links-board', `${name} ${id} Back`);
  }
  assert.equal((await tabs()).length, 1, 'in-app links open no tab');

  // A script can still reload the frame or take it elsewhere; the drop is one click away.
  for (const id of ['reload', 'leave']) {
    ({ at, frame } = await visit());
    await frame.tap(keys, id);
    frame.close();
    await drive.reach((s) => s.left, `${name} ${id}`);
    await drive.shot(`${name}-3-${id}`);
    const { src } = await drive.state();
    await drive.click("id('drop-frame-reload')");
    await drive.reach((s) => s.src && s.src !== src && !s.left, `${name} drop after ${id}`);
    frame = await dropFrame(drive, errors);
    await frame.tap(keys, 'view');
    frame.close();
    await drive.reach((s) => s.title === 'links-target' && s.src, `${name} works after ${id}`);
  }
  log(`${name} links`, JSON.stringify(arrived));
  return arrived;
}

/** Clicking a drop in the list lets the page act, but not the drop that click opens. */
async function hostile({ page, drive, keys, errors, tabs }) {
  await open({ page }, '#drops?drop=links-target');
  const item = (slug) => `all.find(e=>e.classList?.contains('item')&&text(e).includes('/${slug}'))`;
  await drive.click(item('links-hostile'));
  const at = await drive.reach((s) => s.title === 'links-hostile' && s.src, 'hostile drop');
  const frame = await dropFrame(drive, []); // Its blocked popups are logged.
  assert.equal(await frame.read('document.body.dataset.asked'), '1');
  await delay(600);
  assert.deepEqual([(await drive.state()).hash, (await drive.state()).left], [at.hash, false]);
  await frame.tap(keys, 'anchor');
  await until(() => frame.read('scrollY>1000'), 'anchor under <base target>');
  assert.equal((await tabs()).length, 1, 'no tab');
  frame.close();

  await drive.click(item('links-redirect'));
  await drive.reach((s) => s.title === 'links-redirect' && s.left, 'left before its first load');
  await drive.click(item('links-target'));
  await drive.reach((s) => s.title === 'links-target' && s.src && !s.left, 'next drop');
  await delay(700);
  assert.equal((await drive.state()).left, false, 'next drop is itself');
  const next = await dropFrame(drive, errors);
  next.close();
  log('hostile and redirecting drops');
}

async function prove({ page, drive, call, create }) {
  const { session } = await until(() => create({ name: 'drop-links' }), 'chat', 60_000);
  const push = async (slug, body) =>
    (
      await call('drop.push', {
        kind: 'artifact',
        label: slug,
        slug,
        artifact: {
          contentType: 'text/html',
          contentBase64: Buffer.from(body).toString('base64'),
        },
      })
    ).drop;
  await push('links-target', TARGET);
  await push('links-hostile', HOSTILE);
  await push('links-redirect', REDIRECT);
  const { id } = await push('links-board', BOARD);

  const errors = [];
  await page.session.call('Log.enable');
  page.session.on('Log.entryAdded', ({ entry }) => {
    // The app's local store logs the first when a page opens before the last one released its files;
    // Vite's reload socket, off here, logs the second when the UI is served from its sources.
    const noise = entry.text.startsWith('opfs-sahpool:') || entry.url?.endsWith('/@vite/client');
    if (entry.level === 'error' && !noise) errors.push(`page: ${entry.text} ${entry.url ?? ''}`);
  });
  const version = await (await fetch(`http://127.0.0.1:${cdpPort}/json/version`)).json();
  const browser = await CdpSession.connect(version.webSocketDebuggerUrl);
  const { targetInfo } = await page.session.call('Target.getTargetInfo');
  const tabs = async () =>
    (await browser.call('Target.getTargets')).targetInfos.filter(
      (entry) => entry.type === 'page' && entry.browserContextId === targetInfo.browserContextId,
    );
  const closeTab = ({ targetId }) => browser.call('Target.closeTarget', { targetId });
  const ctx = { own: targetInfo.targetId, page, drive, errors, tabs, closeTab, keys: input(page) };
  try {
    await resize(page, 1280, 860, false);
    const drops = await linksOn(ctx, 'drops', `#drops?drop=${id}`);
    const chat = await linksOn(
      ctx,
      'chat',
      `#native?sessionId=${session.id}&executionNodeId=local&nativeDrop=${id}`,
    );
    await hostile(ctx);
    assert.deepEqual(errors, [], 'no logged errors');
    return { drops, chat };
  } finally {
    browser.close();
  }
}

await runProof('apps/command-center/scripts/sessions-workbench-proof-fixture.mts', STATE, prove, {
  built: process.env.DROP_LINKS_PROOF_SOURCES !== '1',
});
