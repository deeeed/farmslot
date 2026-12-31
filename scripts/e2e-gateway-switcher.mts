#!/usr/bin/env tsx
// Switches between two real gateways: in Command Center in headless Chrome (`web`), and in two
// windows of the real Desktop app (`desktop`). No network, no model calls.
// `desktop` needs `yarn workspace @farmslot/command-center-desktop build` first.
//   node --import tsx scripts/e2e-gateway-switcher.mts web|desktop [evidence-dir]
import assert from 'node:assert/strict';
import { type ChildProcess, spawn } from 'node:child_process';
import { once } from 'node:events';
import {
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  realpathSync,
  rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import WebSocket from 'ws';

import { checkout, stepLog } from './lib/project-import-fixture.mts';
import { type Gateway, isolatedEnv, realGateways } from './lib/gateway-pair-fixture.mts';
import { attachProofPage, openProofPage, type ProofPage } from './lib/proof-page.mts';
import { freePort } from './runner-validation/lib/isolated-stack.mts';

const mode = process.argv[2];
assert(mode === 'web' || mode === 'desktop', 'Choose web or desktop.');
const evidence = path.resolve(
  process.argv[3] ?? path.join(checkout, 'temp/gateway-switcher', mode),
);
mkdirSync(evidence, { recursive: true });
const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'gateway-switcher-')));
const step = stepLog();
const DEV = 'macpro dev';
const MINI = 'mini demo';

const { gateways, startGateway } = realGateways(root);

const connected = (view: ProofPage) =>
  view.until(
    'a connected shell',
    () =>
      view.evaluate(
        `const app=document.querySelector('farm-app');return app?.connection==='connected'&&app.hydrated&&Boolean(find('gateway-pill-name'));`,
      ),
    40_000,
  );

/** Storage that never saw Command Center shows the release notes once, over everything else. */
const closeReleaseNotes = (view: ProofPage) =>
  view.until('release notes', () =>
    view.evaluate(
      `const shell=document.querySelector('farm-app');const modal=(shell?.shadowRoot??document).querySelector('whats-new-modal');const button=modal?.shadowRoot?.querySelector('button.primary');button?.click();return Boolean(button);`,
    ),
  );

async function signIn(view: ProofPage, { token }: Gateway, storage: 'new' | 'used') {
  await view.until(
    'the sign-in form',
    () => view.evaluate(`return Boolean(find('.auth-secret'));`),
    40_000,
  );
  await view.type('.auth-secret', token);
  await view.press('Enter');
  if (storage === 'new') await closeReleaseNotes(view);
  await connected(view);
}

const pillShows = (view: ProofPage, name: string) =>
  view.until(
    `the pill naming ${name}`,
    async () => (await view.text('gateway-pill-name')) === name,
  );

async function addGateway(view: ProofPage, name: string, url: string): Promise<void> {
  if ((await view.text('gateway-add')) === null) await view.click('gateway-manage');
  await view.click('gateway-add');
  await view.type('gateway-name-input', name);
  await view.type('gateway-url-input', url);
  await view.click('gateway-save');
  await view.until(`${name} in the list`, () =>
    view.evaluate(`return Boolean(walk('[data-gateway-url="${url}"]'));`),
  );
}

/** Names the current gateway: its row is the first one, and so is its Rename button. */
async function renameCurrent(view: ProofPage, name: string): Promise<void> {
  if ((await view.text('gateway-rename')) === null) await view.click('gateway-manage');
  await view.click('gateway-rename');
  await view.type('gateway-name-input', name);
  await view.click('gateway-save');
  await pillShows(view, name);
  await view.click('gateway-manage');
}

/** Clicks a control of one gateway's row with the mouse, by marking it with a class first. */
async function clickInRow(view: ProofPage, url: string, testId: string): Promise<void> {
  await view.until(`${testId} of ${url}`, () =>
    view.evaluate(
      `const row=walk('[data-gateway-url="${url}"]');row?.getRootNode().querySelectorAll('.proof-target').forEach(e=>e.classList.remove('proof-target'));const target=row?.querySelector('[data-testid="${testId}"]');target?.classList.add('proof-target');return Boolean(target);`,
    ),
  );
  await view.click('.proof-target');
}

const storage = (view: ProofPage) =>
  view.evaluate<string>('return JSON.stringify({...localStorage});');

async function web(): Promise<void> {
  const [dev, mini] = await Promise.all([startGateway('dev'), startGateway('mini')]);
  step('two gateways are up');
  const cdpPort = await freePort();
  const view = await openProofPage({ checkout, root, evidence, cdpPort, url: dev.uiUrl });
  const capture = async (name: string) => {
    for (const [width, height] of [
      [1440, 900],
      [390, 844],
    ]) {
      await view.resize(width, height);
      await delay(200);
      await view.shot(`${name}-${width}x${height}`);
      assert.deepEqual(await view.clipped('fleet-summary-bar'), [], `${name} at ${width}`);
    }
    await view.resize(1440, 900);
  };
  try {
    await view.resize(1440, 900);
    await signIn(view, dev, 'new');
    await view.click('connection-host-pill');
    await addGateway(view, MINI, mini.url);
    await renameCurrent(view, DEV);
    assert.equal(await view.text('gateway-open-window'), null, 'a browser has no app windows');
    await capture('switcher-open');
    step('the pill names the gateway, and the dropdown lists both');

    await clickInRow(view, mini.url, 'gateway-switch');
    await signIn(view, mini, 'used');
    await pillShows(view, MINI);
    await view.until('Home', async () =>
      /^#home/.test(await view.evaluate('return location.hash;')),
    );
    await capture('switched');
    step('one click switches; the other gateway asks for its own sign-in');

    await view.click('connection-host-pill');
    await clickInRow(view, dev.url, 'gateway-switch');
    await pillShows(view, DEV);
    await connected(view);
    step('switching back needs no new sign-in');
    assert.deepEqual(view.errors, [], 'console or page errors');
  } finally {
    await view.close();
  }
}

/** Runs an expression in the app's main process, where \`electron\` is the module. */
async function native<T>(inspector: number, expression: string): Promise<T> {
  const [target] = (await (
    await fetch(`http://127.0.0.1:${inspector}/json/list`)
  ).json()) as Array<{
    webSocketDebuggerUrl: string;
  }>;
  const socket = new WebSocket(target.webSocketDebuggerUrl);
  await once(socket, 'open');
  try {
    socket.send(
      JSON.stringify({
        id: 1,
        method: 'Runtime.evaluate',
        params: {
          expression: `(async()=>{const electron=process.getBuiltinModule('node:module').createRequire(process.cwd()+'/')('electron');${expression}})()`,
          awaitPromise: true,
          returnByValue: true,
        },
      }),
    );
    const [data] = await once(socket, 'message');
    const { result } = JSON.parse(String(data));
    assert(!result.exceptionDetails, JSON.stringify(result.exceptionDetails));
    return result.result.value as T;
  } finally {
    socket.close();
  }
}

async function desktop(): Promise<void> {
  const [dev, mini] = await Promise.all([startGateway('dev'), startGateway('mini')]);
  step('two gateways are up');
  // The first gateway under a second address: a third profile without a third server.
  const droplet = dev.url.replace('127.0.0.1', 'localhost');
  const [cdpPort, inspector] = [await freePort(), await freePort()];
  const electron = path.join(
    checkout,
    'node_modules/electron/dist/Electron.app/Contents/MacOS/Electron',
  );
  const run = (flags: string[], links: string[], env: NodeJS.ProcessEnv = {}): ChildProcess => {
    const log = openSync(path.join(evidence, 'electron.log'), 'a', 0o600);
    // The mock keychain keeps the proof out of the operator's login keychain.
    const child = spawn(
      electron,
      // Electron runs the first argument that is no flag, so a link comes after the app.
      [
        ...flags,
        path.join(checkout, 'apps/command-center-desktop'),
        '--use-mock-keychain',
        ...links,
      ],
      {
        stdio: ['ignore', log, log],
        env: isolatedEnv({ FARMSLOT_DESKTOP_USER_DATA: path.join(root, 'desktop'), ...env }),
      },
    );
    closeSync(log);
    return child;
  };
  const pages = async () => {
    const response = await fetch(`http://127.0.0.1:${cdpPort}/json`).catch(() => null); // Not up yet.
    const targets = ((await response?.json()) ?? []) as Array<{ type: string; url: string }>;
    return targets.filter(({ type, url }) => type === 'page' && url.startsWith('http'));
  };
  const waitFor = async (what: string, check: () => Promise<unknown>) => {
    for (const deadline = Date.now() + 40_000; Date.now() < deadline; await delay(150))
      if (await check()) return;
    throw new Error(`${what} did not happen`);
  };
  const attach = async (match: (url: string) => boolean) => {
    // Attaching to a loading window makes Electron run the preload in its empty first document,
    // which logs an error no user sees.
    await waitFor('the loaded page', async () =>
      (
        await native<string[]>(
          inspector,
          `return electron.BrowserWindow.getAllWindows().map(({webContents})=>webContents).filter((page)=>!page.isLoading()).map((page)=>page.getURL());`,
        )
      ).some((url) => url.startsWith('http') && match(url)),
    );
    return attachProofPage({ evidence, cdpPort, match });
  };
  let child: ChildProcess | undefined;
  const launch = async () => {
    // Owned before it is ready, so a failed start is cleaned up too.
    const started = run([`--inspect=127.0.0.1:${inspector}`], [], {
      FARMSLOT_DESKTOP_CDP_PORT: String(cdpPort),
    });
    child = started;
    await waitFor('the app window', async () => {
      assert.equal(started.exitCode, null, `the app exited; see ${evidence}/electron.log`);
      return (await pages()).length > 0;
    });
  };
  const exitCode = async (child: ChildProcess): Promise<number | null> => {
    try {
      const [code] = await once(child, 'exit', { signal: AbortSignal.timeout(20_000) });
      return code;
    } catch (error) {
      child.kill('SIGKILL');
      throw new Error('the app did not exit within 20s', { cause: error });
    }
  };
  const quit = async (child: ChildProcess) => {
    const stopped = exitCode(child);
    child.kill('SIGTERM');
    assert.equal(await stopped, 0, 'the app quits cleanly');
  };
  const titles = () =>
    native<string[]>(
      inspector,
      `return electron.BrowserWindow.getAllWindows().map((window)=>window.getTitle()).sort();`,
    );
  /** Fails when the saved login did not survive: a page without one asks for it. */
  const signedInAlready = async (view: ProofPage, name: string) => {
    await connected(view);
    await pillShows(view, name);
    const session = await view.evaluate<string | undefined>(
      'return (await window.farmslotDesktop.loadConnection()).personSession?.session.id;',
    );
    assert(session, `${name} is on a device session`);
    return session;
  };
  const pickGateway = async (view: ProofPage, url: string, control: string) => {
    // Opening a window leaves the menu open.
    if ((await view.text('gateway-manage')) === null) await view.click('connection-host-pill');
    await clickInRow(view, url, control);
  };
  const closeWindow = (name: string, left: number) =>
    native(
      inspector,
      `electron.BrowserWindow.getAllWindows().find((window)=>window.getTitle().startsWith('${name}')).close();`,
    ).then(() => waitFor(`${left} window(s)`, async () => (await titles()).length === left));
  const gatewayOf = (view: ProofPage) =>
    view.evaluate<string>('return (await window.farmslotDesktop.loadConnection()).url;');
  const views: ProofPage[] = [];

  try {
    await launch();
    const first = await attach((url) => url.includes('/settings'));
    views.push(first);
    await first.type('#gateway-url', dev.url);
    await first.press('Enter');
    await signIn(first, dev, 'new');
    await first.click('connection-host-pill');
    await addGateway(first, MINI, mini.url);
    await addGateway(first, 'Droplet', droplet);
    await renameCurrent(first, DEV);
    const origin = await first.evaluate<string>('return location.origin;');
    await first.shot('switcher-open');
    step('the first window is on macpro dev');

    // Sign in to both from the first window, so the new one meets a login it has no key for.
    const devSession = await signedInAlready(first, DEV);
    await clickInRow(first, mini.url, 'gateway-switch');
    await signIn(first, mini, 'used');
    const miniSession = await signedInAlready(first, MINI);
    await pickGateway(first, dev.url, 'gateway-switch');
    assert.equal(await signedInAlready(first, DEV), devSession);
    step('the first window switches between two signed-in gateways');

    await pickGateway(first, mini.url, 'gateway-open-window');
    let second = await attach((url) => !url.startsWith(origin));
    views.push(second);
    await signIn(second, mini, 'new');
    const secondSession = await signedInAlready(second, MINI);
    assert.notEqual(secondSession, miniSession, 'the new window has a login of its own');

    await closeWindow(MINI, 1);
    await pickGateway(first, mini.url, 'gateway-switch');
    assert.equal(await signedInAlready(first, MINI), miniSession, 'the first login still works');
    await pickGateway(first, dev.url, 'gateway-switch');
    assert.equal(await signedInAlready(first, DEV), devSession);
    await pickGateway(first, mini.url, 'gateway-open-window');
    assert.deepEqual(second.errors, [], 'console or page errors');
    second.detach();
    second = await attach((url) => !url.startsWith(origin));
    views[1] = second;
    assert.equal(await signedInAlready(second, MINI), secondSession, 'its own login came back');
    step('each window keeps its own login of a gateway, also after it closed');

    const saved = path.join(root, 'download.txt');
    await native(
      inspector,
      `electron.session.fromPartition('persist:command-center-window-2',{cache:false}).once('will-download',(_event,item)=>item.setSavePath('${saved}'));`,
    );
    await second.evaluate(
      `const link=document.createElement('a');link.href=URL.createObjectURL(new Blob(['kept']));link.download='download.txt';link.click();`,
    );
    await waitFor('the download', async () => existsSync(saved));
    step('a window on storage used before still downloads');
    await connected(first);
    await waitFor('a title with each gateway name', async () => {
      const [a, b] = await titles();
      return a?.startsWith(DEV) && b?.startsWith(MINI);
    });
    assert.deepEqual([await gatewayOf(first), await gatewayOf(second)], [dev.url, mini.url]);
    const [inFirst, inSecond] = [await storage(first), await storage(second)];
    assert(!inSecond.includes(new URL(dev.url).host), 'the second window stores nothing of dev');
    assert(!inFirst.includes(mini.token) && !inSecond.includes(dev.token), 'no foreign credential');
    await first.shot('window-dev');
    await second.shot('window-mini');
    step('both windows stay connected, each with its own origin, storage and title');

    // Opening it again shows the window it has.
    await clickInRow(first, mini.url, 'gateway-switch');
    await delay(500);
    assert.equal((await titles()).length, 2);
    assert.deepEqual([await gatewayOf(first), await gatewayOf(second)], [dev.url, mini.url]);
    step('a gateway that is open is shown, not taken over');

    // A real second launch with a link: the lock hands it to the running app.
    const before = await first.evaluate<string>('return location.hash;');
    await native(
      inspector,
      `electron.app.focus({steal:true});electron.BrowserWindow.getAllWindows().find((window)=>window.getTitle().startsWith('${MINI}')).focus();`,
    );
    await delay(300);
    assert.equal(await exitCode(run([], ['farmslot://runs'])), 0);
    await second.until('Runs', async () =>
      /^#sessions\?kind=run/.test(await second.evaluate('return location.hash;')),
    );
    assert.equal(await first.evaluate('return location.hash;'), before);
    assert.deepEqual([await gatewayOf(first), await gatewayOf(second)], [dev.url, mini.url]);
    step('a link opens in the window used last and changes no gateway');

    await native(
      inspector,
      `electron.Menu.getApplicationMenu().items.find(({label})=>label==='Gateway').submenu.items[0].submenu.items.find(({label})=>label==='Droplet').click();`,
    );
    await signIn(second, dev, 'used');
    await pillShows(second, 'Droplet');
    assert.deepEqual([await gatewayOf(first), await gatewayOf(second)], [dev.url, droplet]);
    await pillShows(first, DEV);
    assert.equal(await first.evaluate('return location.hash;'), before);
    step('Switch Gateway in the menu moves only the window used last');

    await closeWindow('Droplet', 1);
    assert.deepEqual([...first.errors, ...second.errors], [], 'console or page errors');
    second.detach();
    first.detach();
    views.length = 0;
    assert(child);
    await quit(child);
    await launch();
    const again = await attach((url) => url.startsWith(origin));
    views.push(again);
    await connected(again);
    await pillShows(again, DEV);
    assert.equal((await titles()).length, 1);
    step('the next launch opens the gateway of the first window, signed in');
  } catch (error) {
    await Promise.allSettled(views.map((view, index) => view.shot(`failure-${index}`)));
    throw error;
  } finally {
    for (const view of views) view.detach();
    if (child?.exitCode === null) await quit(child);
  }
}

try {
  await (mode === 'web' ? web() : desktop());
  console.log(`gateway switcher ${mode} canary passed: ${evidence}`);
} finally {
  await Promise.all(gateways.map(({ servers }) => servers.stop()));
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
