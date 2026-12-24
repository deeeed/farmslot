// Links inside an HTML drop, on the Drops page and beside Chat, end to end on the built bundle: a
// private gateway and real clicks in the sandboxed frame. None of the links has a target. Farmslot
// and same-gateway `/drops/` links go there in Command Center, with Back; a web link opens a tab;
// an `#anchor` scrolls. A drop's own scripts, forged addresses and other frames open nothing, also
// right after a click elsewhere on the page, and a frame that did leave the drop offers it again.
// Run: yarn --cwd apps/command-center/ui build
//      FARMSLOT_CDP_PORT=<port> node --import tsx apps/command-center/scripts/prove-drop-links.mjs
// WORKBENCH_PROOF_OUTPUT keeps screenshots and results; DROP_LINKS_PROOF_SOURCES=1 serves the UI
// from its sources instead.
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';

import { CdpSession } from '../../../packages/recipe-runner/src/runtime/cdp.ts';

import { input } from './lib/drop-proof-input.mjs';
import { cdpPort, log, open, resize, runProof, ui, until } from './lib/sessions-proof-stack.mjs';

const SANDBOX = 'allow-scripts allow-popups allow-popups-to-escape-sandbox';
const WEB = 'https://example.com/';
/** The in-app links. */
const LINKS = {
  view: 'farmslot://view/#drops?drop=links-target',
  gateway: `${ui}/drops/links-target`,
  path: '/drops/links-target',
  fleet: 'farmslot://view/#fleet',
};

const BOARD = `<!doctype html><html><head><meta name="viewport" content="width=device-width"><style>
body{margin:0;font:16px/1.5 system-ui;color:#222;background:#eef6ee}a,button{display:block;margin:6px;padding:6px}</style></head><body>
${Object.entries(LINKS)
  .map(([id, href]) => `<a id="${id}" href="${href}"><b>${id}</b></a>`)
  .join('')}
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

const STATE = `const host=all.find(e=>/^(CLIPBOARD-PANEL|WORKSPACE-DROP-PREVIEW)$/.test(e.tagName)&&shown(e));
  const r=host?.shadowRoot;const f=r?.querySelector('iframe.frame');
  return {host:host?.tagName??'',title:text(r?.querySelector('.preview-title')),src:f?.src??'',
    sandbox:f?.getAttribute('sandbox')??'',left:Boolean(id('drop-frame-left')),back:Boolean(id('drops-back')),
    path:location.pathname};`;

const targets = async () => (await fetch(`http://127.0.0.1:${cdpPort}/json/list`)).json();

/** A session inside the previewed drop, which is a process of its own. */
async function dropFrame(drive, errors) {
  const { src } = await drive.reach((s) => s.src, 'drop frame');
  const target = await until(
    async () => (await targets()).find((entry) => entry.type === 'iframe' && entry.url === src),
    'drop frame target',
  );
  const session = await CdpSession.connect(target.webSocketDebuggerUrl);
  session.on('Log.entryAdded', ({ entry }) => {
    // The drop's policy lists IPv6 hosts, which Chrome does not support and logs on every load.
    if (entry.level === 'error' && !/frame-ancestors.*\[::1\]/.test(entry.text))
      errors.push(`frame: ${entry.text}`);
  });
  session.on('Runtime.exceptionThrown', ({ exceptionDetails }) =>
    errors.push(`frame: ${exceptionDetails.exception?.description ?? exceptionDetails.text}`),
  );
  await session.call('Log.enable');
  await session.call('Runtime.enable');
  const read = async (expression) => {
    const { result, exceptionDetails } = await session.call('Runtime.evaluate', {
      expression,
      returnByValue: true,
    });
    assert.equal(exceptionDetails, undefined, expression);
    return result.value;
  };
  await until(() => read(`document.readyState==='complete'`), 'drop loaded');
  const measure = async (id) => {
    const at = await read(
      `(()=>{const b=document.getElementById('${id}').getBoundingClientRect();return {x:b.left+30,y:b.top+b.height/2}})()`,
    );
    const frame = await drive.read(
      `const h=all.find(e=>e.shadowRoot?.querySelector('iframe.frame')&&shown(e));
       const b=h.shadowRoot.querySelector('iframe.frame').getBoundingClientRect();return {x:b.left,y:b.top};`,
    );
    return { x: Math.round(frame.x + at.x), y: Math.round(frame.y + at.y) };
  };
  /** Where the link is, once the page around the frame holds still. */
  const point = async (id) => {
    let last = await measure(id);
    return until(async () => {
      await delay(150);
      const next = await measure(id);
      const still = next.x === last.x && next.y === last.y;
      last = next;
      return still && next;
    }, `${id} holds still`);
  };
  return { read, point, close: () => session.close() };
}

async function linksOn(ctx, name, route) {
  const { page, drive, keys, errors, tabs } = ctx;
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
  await keys.tap(await frame.point('anchor'));
  await until(() => frame.read('scrollY>1000'), `${name} anchor scrolled`);
  await still(at, 'anchor');
  await frame.read('scrollTo(0,0)');

  await keys.tap(await frame.point('handled'));
  await until(() => frame.read(`document.title==='handled'`), 'own handler');
  await keys.tap(await frame.point('unknown'));
  await keys.tap(await frame.point('forge'));
  await still(at, 'handled, unknown and forged links');
  assert.equal((await tabs()).length, 1, 'and no tab');

  await keys.tap(await frame.point('own'));
  await drive.reach((s) => s.title === 'links-target', `${name} link clicked by the drop's button`);
  await drive.click("id('drops-back')");
  await drive.reach((s) => s.title === 'links-board' && s.src, `${name} Back from it`);
  frame.close();
  ({ at, frame } = await visit());
  await keys.tap(await frame.point('forge'));

  // The same request from a frame that is not the drop's, while the click is fresh.
  await page.evaluate(`(()=>{const f=document.createElement('iframe');f.id='other';f.sandbox='allow-scripts';
    f.srcdoc=${JSON.stringify(`<script>parent.postMessage({type:'farmslot.drop-links',v:1,kind:'open',href:'${LINKS.view}'},'*')</script>`)};
    document.body.append(f)})()`);
  await still(at, 'another frame');
  await page.evaluate(`document.getElementById('other').remove()`);

  // A web link opens a tab that cannot reach back, and leaves the drop where it was.
  await keys.tap(await frame.point('web'));
  const tab = await until(
    async () => (await tabs()).find((entry) => entry.url === WEB),
    `${name} web tab`,
  );
  assert.equal(tab.canAccessOpener, false);
  assert.equal(await frame.read(`document.getElementById('web').rel`), 'noopener noreferrer');
  await ctx.closeTab(tab);
  await page.session.call('Page.bringToFront');
  await still(at, 'web link');
  await drive.shot(`${name}-1-board`);
  frame.close();

  // Links to another drop go there in this page, and Back returns to the board.
  const arrived = {};
  for (const id of ['view', 'gateway', 'path']) {
    ({ at, frame } = await visit());
    await keys.tap(await frame.point(id));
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
  // A drop that reloads itself is still the drop, and its links still work.
  ({ at, frame } = await visit());
  await keys.tap(await frame.point('reload'));
  await until(
    () =>
      frame.read(
        `performance.getEntriesByType('navigation')[0].type==='reload'&&document.readyState==='complete'`,
      ),
    `${name} drop reloaded`,
  );
  await delay(700);
  assert.equal((await drive.state()).left, false, 'a reloaded drop has not left');
  await keys.tap(await frame.point('view'));
  frame.close();
  await drive.reach((s) => s.title === 'links-target' && s.src, `${name} link after a reload`);

  // Any other view opens the same way.
  ({ at, frame } = await visit());
  await keys.tap(await frame.point('fleet'));
  frame.close();
  arrived.fleet = (await drive.reach((s) => /^#fleet\b/.test(s.hash), `${name} fleet link`)).hash;
  await page.evaluate('history.back()');
  await drive.reach((s) => s.hash === at.hash && s.title === 'links-board', `${name} fleet Back`);
  assert.equal((await tabs()).length, 1, 'in-app links open no tab');

  // A script can still take the frame elsewhere; the drop is one click away.
  ({ at, frame } = await visit());
  await keys.tap(await frame.point('leave'));
  frame.close();
  await drive.reach((s) => s.left, `${name} frame left`);
  await drive.shot(`${name}-3-left`);
  await drive.click("id('drop-frame-reload')");
  await drive.reach((s) => s.src && !s.left, `${name} drop again`);
  frame = await dropFrame(drive, errors);
  await keys.tap(await frame.point('anchor'));
  await until(() => frame.read('scrollY>1000'), `${name} works again`);
  frame.close();
  assert.equal((await drive.state()).hash, at.hash);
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
  await keys.tap(await frame.point('anchor'));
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
  const ctx = { page, drive, errors, tabs, closeTab, keys: input(page) };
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
