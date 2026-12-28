// What a browser gets from a hosted gateway on a slow link: skeletons while views, chats and files
// load, the app's files from the service worker on reload, and /api and /ws left alone. Then both ends
// of the node connection notice a frozen peer in under 40 seconds at the default interval.
// End to end: a private gateway serving the built UI, a real node and a headless Chrome.
// Run: node scripts/build-ui-atomic.mjs, then
//   FARMSLOT_CDP_PORT=<port> node --import tsx apps/command-center/scripts/prove-hosted-shell.mjs
// WORKBENCH_PROOF_OUTPUT keeps screenshots and results.
import assert from 'node:assert/strict';
import { cpSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import { CdpSession, CdpWebPage } from '../../../packages/recipe-runner/src/runtime/cdp.ts';
import { serveStaticUi } from '../../../services/gateway/src/methods/static-ui.ts';

import {
  cdpPort,
  driver,
  holdGateway,
  inPage,
  log,
  output,
  resize,
  runProof,
  source,
  temporary,
  until,
  url,
} from './lib/sessions-proof-stack.mjs';
import { activity } from './lib/slot-workbench-page.mjs';

const origin = url.replace('ws:', 'http:');
const LIMIT_MS = 40_000;
const SIZES = [
  ['1440x900', 1440, 900, false],
  ['390x844', 390, 844, true],
];

/** A page in its own profile, with everything it logged as an error and every response it got. */
async function openPage(address) {
  const version = await (await fetch(`http://127.0.0.1:${cdpPort}/json/version`)).json();
  const browser = await CdpSession.connect(version.webSocketDebuggerUrl);
  const { browserContextId } = await browser.call('Target.createBrowserContext');
  const { targetId } = await browser.call('Target.createTarget', {
    url: 'about:blank',
    browserContextId,
  });
  const targets = await (await fetch(`http://127.0.0.1:${cdpPort}/json/list`)).json();
  const page = await CdpWebPage.connectToTarget(targets.find((target) => target.id === targetId));
  const errors = [];
  const responses = [];
  const sockets = [];
  for (const domain of ['Runtime', 'Log', 'Network', 'Page'])
    await page.session.call(`${domain}.enable`);
  page.session.on('Runtime.exceptionThrown', (event) =>
    errors.push(event.exceptionDetails?.exception?.description ?? event.exceptionDetails?.text),
  );
  page.session.on('Runtime.consoleAPICalled', (event) => {
    if (event.type === 'error')
      errors.push(event.args.map((a) => a.value ?? a.description).join(' '));
  });
  page.session.on('Log.entryAdded', ({ entry }) => {
    if (entry.level === 'error') errors.push(`${entry.text} ${entry.url ?? ''}`);
  });
  page.session.on('Network.responseReceived', ({ response }) =>
    responses.push({
      path: new URL(response.url).pathname,
      worker: response.fromServiceWorker,
      source: response.serviceWorkerResponseSource,
    }),
  );
  page.session.on('Network.webSocketCreated', (event) => sockets.push(event.url));
  await page.session.call('Page.navigate', { url: address });
  const close = async () => {
    await browser.call('Target.disposeBrowserContext', { browserContextId });
    page.session.close();
    browser.close();
  };
  return { page, errors, responses, sockets, close, drive: driver(page, 'return {};') };
}

const shell = (page) =>
  until(
    () => page.evaluate("!!document.querySelector('.fa-main')").catch(() => false),
    'shell',
    60_000,
  );
async function reload(page) {
  await page.evaluate('window.proofOld=true');
  await page.session.call('Page.reload');
  // The old page can go away between the question and its answer.
  await until(() => page.evaluate('!window.proofOld').catch(() => false), 'a new page');
}
const hash = (page, route) => page.evaluate(`void (location.hash=${JSON.stringify(route)})`);
const skeleton = (page, kind) =>
  until(
    () =>
      page.evaluate(
        inPage(`const e=all.find(e=>e.tagName==='FARM-HYDRATING'&&e.dataset.skeleton===${JSON.stringify(kind)}&&shown(e));
          return e?{label:e.message,shapes:all.filter(s=>s.tagName==='FARM-SKELETON'&&shown(s)).length}:null;`),
      ),
    `the ${kind} skeleton`,
    10_000,
  );
const gone = (page) =>
  until(
    () => page.evaluate(inPage("return !all.some(e=>e.tagName==='FARM-HYDRATING'&&shown(e));")),
    'loaded content',
    20_000,
  ).catch(async (error) => {
    throw new Error(`${error.message}: ${await page.evaluate('location.hash')}`);
  });

async function skeletons({ page, drive }, size, session) {
  const seen = {};
  const throttle = (latency, downloadThroughput) =>
    page.session.call('Network.emulateNetworkConditions', {
      offline: false,
      latency,
      downloadThroughput,
      uploadThroughput: downloadThroughput,
    });
  await throttle(900, 120_000);
  await hash(page, '#native');
  seen.view = await skeleton(page, 'view');
  await drive.shot(`${size}-1-view-skeleton`);
  await throttle(0, -1);
  await until(
    () => page.evaluate(inPage("return all.some(e=>e.tagName==='NATIVE-SESSION-VIEW'&&shown(e));")),
    'the chat view',
  );

  // The gateway holds its answers, as a very slow link would.
  holdGateway(true);
  try {
    await hash(page, `#native?sessionId=${session.id}&executionNodeId=${session.executionNodeId}`);
    seen.chat = await skeleton(page, 'chat');
    await drive.shot(`${size}-2-chat-skeleton`);
  } finally {
    holdGateway(false);
  }
  await gone(page);

  await hash(page, '#slot/proof-1');
  const file =
    "all.filter(e=>shown(e)&&!e.children.length&&e.textContent.trim()==='notes.txt').at(-1)";
  // A phone shows one part of the slot at a time.
  if (size.startsWith('390')) await drive.click(activity('files'));
  await until(() => page.evaluate(inPage(`return !!${file};`)), 'the slot files', 15_000);
  holdGateway(true);
  try {
    await drive.click(file);
    seen.file = await skeleton(page, 'file');
    await drive.shot(`${size}-3-file-skeleton`);
  } finally {
    holdGateway(false);
  }
  await gone(page);
  return seen;
}

async function workerCache({ page, responses, sockets, drive }, size) {
  await page.evaluate("localStorage.setItem('farmslot.cc.shellWorker','on')");
  await reload(page);
  await shell(page);
  await until(() => page.evaluate('!!navigator.serviceWorker.controller'), 'the shell worker');
  // The first controlled visit fills the cache with the views it opens; the next one reads it.
  await reload(page);
  await shell(page);
  await delay(1_000);
  // Without the browser's own cache, a file the worker did not keep would come from the network.
  await page.session.call('Network.clearBrowserCache');
  responses.length = sockets.length = 0;
  await reload(page);
  await shell(page);
  await page.evaluate(
    "Promise.all([fetch('/api/health'),fetch('/api/ui-bundle/manifest')]).then(()=>true)",
  );
  await until(() => sockets.length > 0, 'the gateway socket');
  await delay(500);
  const assets = responses.filter(({ path: name }) => name.startsWith('/assets/'));
  const others = responses.filter(({ path: name }) => name.startsWith('/api/'));
  assert.ok(
    assets.length > 5 && assets.every(({ worker }) => worker),
    'every asset from the worker',
  );
  // The worker also relays files it has not cached; these came from its cache.
  assert.deepEqual(
    assets.filter(({ source }) => source !== 'cache-storage'),
    [],
    'no asset from the network',
  );
  assert.equal(others.length, 2);
  assert.ok(
    others.every(({ worker }) => !worker),
    'the API goes to the network',
  );
  const cached = await page.evaluate(
    `(async()=>{const names=await caches.keys();const urls=[];
      for(const n of names)urls.push(...(await (await caches.open(n)).keys()).map(r=>new URL(r.url).pathname));
      return {names,other:urls.filter(u=>u!=='/'&&!u.startsWith('/assets/')),assets:urls.length};})()`,
  );
  assert.equal(cached.names.length, 1);
  assert.deepEqual(cached.other, [], 'only the shell and its assets are cached');
  await drive.shot(`${size}-4-from-worker`);
  return {
    assetsFromWorker: assets.length,
    apiFromNetwork: others.length,
    sockets: sockets.length,
    cached,
  };
}

/** A second build of the same site: the new worker takes over and the old cache is gone. */
async function deploy() {
  const dist = path.join(temporary, 'dist');
  cpSync(path.join(source, 'apps/command-center/ui/dist'), dist, { recursive: true });
  const server = createServer((req, res) => {
    if (!serveStaticUi(req, res, { uiDistDir: dist })) res.writeHead(404).end();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { page, close } = await openPage(`http://127.0.0.1:${server.address().port}/index.html`);
  try {
    const caches = () => page.evaluate('caches.keys()');
    const register =
      "navigator.serviceWorker.register('/sw.js',{updateViaCache:'none'}).then(()=>true)";
    await until(() => page.evaluate(register).catch(() => false), 'registration');
    const [before] = await until(
      async () => ((await caches()).length ? caches() : null),
      'a cache',
    );
    await until(() => page.evaluate('!!navigator.serviceWorker.controller'), 'control');
    const file = path.join(dist, 'sw.js');
    const build = (name) =>
      writeFileSync(
        file,
        readFileSync(file, 'utf8').replace(/VERSION = '\w+'/, `VERSION = '${name}'`),
      );
    // A deploy whose files cannot all be read leaves the working cache alone.
    const index = path.join(dist, 'index.html');
    const html = readFileSync(index, 'utf8');
    writeFileSync(index, html.replace(/assets\/index-/, 'assets/missing-'));
    build('broken');
    await page.evaluate(
      `navigator.serviceWorker.getRegistration().then(r=>r.update()).then(r=>new Promise(done=>{
        const w=r.installing;if(!w||w.state==='redundant')done(true);
        else w.addEventListener('statechange',()=>w.state==='redundant'&&done(true));}))`,
    );
    assert.deepEqual(await caches(), [before], 'a failed install keeps the previous build');
    writeFileSync(index, html);
    build('next');
    await page.evaluate(
      'navigator.serviceWorker.getRegistration().then(r=>r.update()).then(()=>true)',
    );
    const after = await until(async () => {
      const names = await caches();
      return names.length === 1 && names[0] !== before ? names : null;
    }, 'the old cache to go');
    // With the server gone, the page still opens from the cache.
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await reload(page);
    await until(
      () => page.evaluate("!!customElements.get('farm-app')"),
      'the app without a server',
    );
    return { before, after: after[0], opensOffline: true };
  } finally {
    await close();
    server.closeAllConnections();
    server.close();
  }
}

const logged = (name, text) =>
  readFileSync(path.join(output, `${name}.log`), 'utf8').split(text).length - 1;
/** Freezes a process and times how long the other end takes to say so. */
async function frozen(freeze, name, text) {
  const before = logged(name, text);
  const since = Date.now();
  freeze(true);
  try {
    await until(() => logged(name, text) > before, `${name} noticing`, LIMIT_MS);
    return Date.now() - since;
  } finally {
    freeze(false);
  }
}

const fixture = path.join(import.meta.dirname, 'badge-contrast-proof-fixture.mts');
await runProof(
  process.env.HOSTED_SHELL_SEED ?? fixture,
  'return {};',
  async ({ create, token }) => {
    writeFileSync(path.join(temporary, 'slot', 'notes.txt'), 'remote file\n'.repeat(40));
    const { session } = await until(() => create({}), 'a chat session');
    log('session', `${session.id} on ${session.executionNodeId}`);
    const connected = /Node connected: .* \(pid (\d+)\)/;
    const pid = Number(
      (
        await until(
          () => connected.exec(readFileSync(path.join(output, 'gateway.log'), 'utf8')),
          'the node',
        )
      )[1],
    );
    const results = { sizes: {} };
    for (const [size, width, height, mobile] of SIZES) {
      const context = await openPage('about:blank');
      const { page, errors, drive, close } = context;
      try {
        await resize(page, width, height, mobile);
        await page.session.call('Page.navigate', { url: `${origin}/#fleet` });
        await page.waitForSelector('.auth-secret', { timeoutMs: 60_000 });
        await page.setInput('.auth-secret', token);
        await page.click('.auth-submit');
        await shell(page);
        await drive.click("named('BUTTON','Got it')");
        const seen = await skeletons(context, size, session);
        log(`${size} skeletons`, JSON.stringify(seen));
        const worker = await workerCache(context, size);
        log(`${size} worker`, JSON.stringify(worker));
        assert.deepEqual(errors, [], `${size}: no console errors`);
        results.sizes[size] = { seen, worker, errors };
      } finally {
        await close();
      }
    }
    results.deploy = await deploy();
    log('deploy', JSON.stringify(results.deploy));
    results.nodeFrozenMs = await frozen(
      (on) => process.kill(pid, on ? 'SIGSTOP' : 'SIGCONT'),
      'gateway',
      'closing the node connection',
    );
    log('gateway noticed a frozen node', `${results.nodeFrozenMs}ms`);
    await until(() => logged('gateway', 'Node connected:') > 1, 'the node reconnecting', 30_000);
    results.gatewayFrozenMs = await frozen(holdGateway, 'node', 'No answer from the gateway');
    log('node noticed a frozen gateway', `${results.gatewayFrozenMs}ms`);
    return results;
  },
);
