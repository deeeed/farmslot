// The browser half of prove-shell-redesign.mjs: one private tab, and real clicks and keys in it.
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import { CdpSession, CdpWebPage } from '../../../packages/recipe-runner/src/runtime/cdp.ts';

import { pointerGestureEvents } from './cdp-pointer.mjs';
import { assertRunning, cdpPort, output, ui, until } from './shell-redesign-proof-fixture.mjs';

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
  const focused=()=>{let e=document.activeElement;while(e?.shadowRoot?.activeElement)e=e.shadowRoot.activeElement;return e;};
  // Why a press in the middle of \`e\` (its first line, when it wraps) would not reach it, or '' when it would.
  const blocked=e=>{if(!e)return 'missing';const b=e.getClientRects()[0];if(!b)return 'hidden';
    if(b.left<0||b.right>innerWidth+1||b.top<0||b.bottom>innerHeight+1)return 'off screen';
    const x=b.left+b.width/2,y=b.top+b.height/2;let t=document.elementFromPoint(x,y);
    while(t?.shadowRoot){const n=t.shadowRoot.elementFromPoint(x,y);if(!n||n===t)break;t=n;}
    return t&&(e.contains(t)||t.contains(e))?'':'under '+t?.tagName+' '+(t?.className??'');};`;
const inPage = (body) => `(()=>{${PAGE_HELPERS}${body}})()`;

let disconnect;
/** Closes the proof's tab. Bounded, so a browser that stopped answering cannot hold up the rest. */
export const closeBrowser = () => disconnect?.();

export async function openBrowser() {
  const version = await (await fetch(`http://127.0.0.1:${cdpPort}/json/version`)).json();
  const bounded = { timeoutMs: 15_000 };
  const browser = await CdpSession.connect(version.webSocketDebuggerUrl, bounded);
  assertRunning(() => browser.close());
  // Ends with this connection, even when Chrome is too slow to say which context it made.
  const context = browser.call('Target.createBrowserContext', { disposeOnDetach: true }, bounded);
  disconnect = async () => {
    const disposed = context.then(({ browserContextId }) =>
      browser.call('Target.disposeBrowserContext', { browserContextId }),
    );
    try {
      await Promise.race([disposed, delay(5_000, undefined, { ref: false })]);
    } finally {
      browser.close();
    }
  };
  const { browserContextId } = await context;
  const { targetId } = await browser.call('Target.createTarget', {
    url: 'about:blank',
    browserContextId,
  });
  const targets = await (await fetch(`http://127.0.0.1:${cdpPort}/json/list`)).json();
  const page = await CdpWebPage.connectToTarget(targets.find((target) => target.id === targetId));
  const errors = [];
  page.session.on('Runtime.exceptionThrown', (event) =>
    errors.push(event.exceptionDetails?.exception?.description ?? event.exceptionDetails?.text),
  );
  page.session.on('Runtime.consoleAPICalled', (event) => {
    // The proof server runs without Vite's reload socket; its notice is not the app's.
    const message = event.args?.map((arg) => arg.value ?? arg.description).join(' ') ?? '';
    if (event.type === 'error' && !message.startsWith('[vite]')) errors.push(message);
  });
  // Only now, so errors from the first load are caught too.
  await page.navigate(`${ui}/#fleet`, 60_000);
  return { page, errors };
}

export const VIEWPORTS = [
  ['desktop', 1280, 860, false],
  ['phone', 375, 812, true],
];

export const setViewport = (page, [, width, height, mobile]) =>
  page.session.call('Emulation.setDeviceMetricsOverride', {
    width,
    height,
    deviceScaleFactor: 1,
    mobile,
  });

/** Signs in with the gateway token and dismisses the What's New notice a new profile gets once. */
export async function signIn(page, drive, token) {
  await page.waitForSelector('.auth-secret', { timeoutMs: 60_000 });
  await page.setInput('.auth-secret', token);
  await page.click('.auth-submit');
  await until(() => page.evaluate("!!document.querySelector('.fa-main')"), 'authenticated UI');
  await drive.click("all.find(e=>e.tagName==='BUTTON'&&e.textContent.trim()==='Got it')");
}

export function driver(page) {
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
  /** Fails every request for a URL matching one of `urls`, until called again without it. */
  const block = async (...urls) => {
    await page.session.call('Network.enable');
    await page.session.call('Network.setBlockedURLs', { urls });
  };
  const reload = () => page.session.call('Page.reload');
  return { read, reach, click, key, route, shot, block, reload };
}
