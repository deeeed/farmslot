// One real Chrome with a separate profile per person, driven by pointer and keyboard input.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import { isRecord } from '@farmslot/protocol';

import { CdpSession, CdpWebPage } from '../../../../packages/recipe-runner/src/runtime/cdp.js';

import { cdpPort, children, output, root, ui, until } from './stack.mjs';

const PAGE = `const walk=r=>[...r.querySelectorAll('*')].flatMap(e=>e.shadowRoot?[e,...walk(e.shadowRoot)]:[e]);
  const all=walk(document);
  const shown=e=>{const b=e.getBoundingClientRect();return b.width>0&&b.height>0;};
  const id=n=>all.find(e=>e.dataset?.testid===n&&shown(e));
  const css=s=>all.find(e=>e.matches(s)&&shown(e));`;

export interface Browser {
  page: CdpWebPage;
  errors: string[];
}
let browserSession: CdpSession;

export async function startChrome(): Promise<void> {
  const chrome =
    process.env.CHROME_PATH ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
  const child = spawn(
    chrome,
    [
      '--headless=new',
      `--remote-debugging-port=${cdpPort}`,
      `--user-data-dir=${path.join(root, 'chrome')}`,
      '--no-first-run',
      // Every person's window covers the others, and Command Center loads nothing while hidden.
      '--disable-features=MacWebContentsOcclusion,CalculateNativeWinOcclusion',
      '--disable-backgrounding-occluded-windows',
      'about:blank',
    ],
    { stdio: 'ignore' },
  );
  children.push(child);
  const version = await until(async () => {
    try {
      return await (await fetch(`http://127.0.0.1:${cdpPort}/json/version`)).json();
    } catch (error) {
      if (error instanceof TypeError) return null; // Chrome is not listening yet.
      throw error;
    }
  }, 'Chrome');
  browserSession = await CdpSession.connect(version.webSocketDebuggerUrl);
}

/** One person's own browser profile. */
export async function openBrowser(): Promise<Browser> {
  const context = await browserSession.call('Target.createBrowserContext');
  const target = await browserSession.call('Target.createTarget', {
    url: 'about:blank',
    browserContextId: isRecord(context) ? context.browserContextId : undefined,
  });
  const targets = await (await fetch(`http://127.0.0.1:${cdpPort}/json/list`)).json();
  assert.ok(Array.isArray(targets) && isRecord(target));
  const page = await CdpWebPage.connectToTarget(
    targets.find((entry) => entry.id === target.targetId),
  );
  await page.session.call('Runtime.enable');
  await page.session.call('Emulation.setDeviceMetricsOverride', {
    width: 1440,
    height: 1000,
    deviceScaleFactor: 1,
    mobile: false,
  });
  const errors: string[] = [];
  page.session.on('Runtime.exceptionThrown', (event) => errors.push(JSON.stringify(event)));
  await page.session.call('Page.navigate', { url: ui });
  return { page, errors };
}

export const read = (browser: Browser, body: string): Promise<unknown> =>
  browser.page.evaluate(`(()=>{${PAGE}${body}})()`);

/** A real pointer click, once the element holds still and nothing covers it. */
export async function click(browser: Browser, find: string): Promise<void> {
  let last = '';
  const point = await until(async () => {
    const next = await read(
      browser,
      `const e=${find};if(!e||e.disabled)return null;e.scrollIntoView({block:'center'});
       const b=e.getBoundingClientRect(),x=b.left+b.width/2,y=b.top+b.height/2;
       let t=document.elementFromPoint(x,y);
       while(t?.shadowRoot){const n=t.shadowRoot.elementFromPoint(x,y);if(!n||n===t)break;t=n;}
       return t&&(e.contains(t)||t.contains(e))?{x,y}:null;`,
    );
    const same = next !== null && JSON.stringify(next) === last;
    last = JSON.stringify(next);
    return same ? next : null;
  }, `click ${find}`).catch(async (error: unknown) => {
    await shot(browser, 'failure');
    throw error;
  });
  assert.ok(isRecord(point));
  await browser.page.clickPoint(Number(point.x), Number(point.y));
}

export async function type(browser: Browser, find: string, text: string): Promise<void> {
  await click(browser, find);
  await browser.page.session.call('Input.insertText', { text });
}

export async function shot({ page }: Browser, name: string): Promise<void> {
  const image = await page.session.call('Page.captureScreenshot', { format: 'png' });
  assert.ok(isRecord(image));
  fs.writeFileSync(path.join(output, `${name}.png`), Buffer.from(String(image.data), 'base64'));
}

export const shows = (browser: Browser, body: string, label: string, timeout = 30_000) =>
  until(() => read(browser, body), label, timeout).catch(async (error: unknown) => {
    await shot(browser, 'failure');
    throw error;
  });

const inShell = (browser: Browser) => shows(browser, "return !!css('.fa-main')", 'signed-in shell');

export async function reload({ page }: Browser): Promise<void> {
  await page.session.call('Page.reload', {});
}

export async function dismissNews(browser: Browser): Promise<void> {
  // A new profile gets What's New once, over the whole page.
  await click(
    browser,
    "all.find(e=>e.tagName==='BUTTON'&&e.textContent.trim()==='Got it'&&shown(e))",
  );
}

export async function linkAccount(
  browser: Browser,
  credential: string,
  password: string,
  login: string,
) {
  await shows(browser, "return !!id('github-sign-in')", 'GitHub offered first');
  const order = await read(
    browser,
    "return id('github-sign-in').getBoundingClientRect().top<css('.auth-secret').getBoundingClientRect().top",
  );
  assert.equal(order, true, 'Sign in with GitHub comes before the password field');
  await shot(browser, `sign-in-${login}`);
  await type(browser, "css('.auth-secret')", credential);
  await click(browser, "css('.auth-submit[type=submit]')");
  await inShell(browser);
  await dismissNews(browser);
  await click(browser, "id('account-menu')");
  await click(browser, "id('github-link')");
  await type(browser, "id('github-link-secret')", password);
  await click(browser, "id('github-link-continue')");
  await shows(browser, `return id('github-linked')?.textContent.includes('@${login}')`, 'linked');
  assert.doesNotMatch(String(await browser.page.evaluate('location.href')), /farmslot_github/u);
  await shot(browser, `linked-${login}`);
}

export async function signInWithGitHub(browser: Browser): Promise<void> {
  await click(browser, "id('github-sign-in')");
  await inShell(browser);
  assert.doesNotMatch(String(await browser.page.evaluate('location.href')), /farmslot_github/u);
}

export async function minePRs(browser: Browser, expected: number[]): Promise<void> {
  const rows =
    "all.filter(e=>e.dataset?.prKey&&shown(e)).map(e=>Number(e.dataset.prKey.split('#')[1])).sort()";
  await shows(
    browser,
    `return JSON.stringify([...new Set(${rows})])===${JSON.stringify(JSON.stringify(expected))}`,
    `Mine shows ${expected.join(', ')}`,
    60_000,
  ).catch(async (error: unknown) => {
    throw new Error(`Mine showed ${JSON.stringify(await read(browser, `return ${rows}`))}`, {
      cause: error,
    });
  });
}

export const openMine = async (browser: Browser) => {
  await browser.page.evaluate("location.hash='#prs'");
};
