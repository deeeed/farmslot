// Drop links in Chat, end to end: a private gateway, a local native host on the fixture runner,
// and real clicks in a browser at 1280x860 and 375x812. Never touches the operator gateway.
// Run: FARMSLOT_CDP_PORT=<port> node --import tsx apps/command-center/scripts/prove-drop-preview.mjs
// DROP_PROOF_OUTPUT keeps screenshots and results.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import {
  closeSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

import {
  setup,
  stopNativeStack,
} from '../../../packages/agent-runtime/src/native/durability.test-support.ts';
import { GatewayClient } from '../../../packages/cli/src/gateway-client.ts';
import { CdpSession, CdpWebPage } from '../../../packages/recipe-runner/src/runtime/cdp.ts';
import { sandboxGatewayIdentity } from '../../../scripts/lib/test-gateway-identity-source.mts';

const source = fileURLToPath(new URL('../../../', import.meta.url));
const port = Number(process.env.DROP_PROOF_GATEWAY_PORT ?? 8849);
const uiPort = Number(process.env.DROP_PROOF_UI_PORT ?? 5299);
const cdpPort = Number(process.env.FARMSLOT_CDP_PORT ?? 9323);
const url = `ws://127.0.0.1:${port}`;
const ui = `http://127.0.0.1:${uiPort}`;
const temporary = realpathSync(mkdtempSync(path.join(tmpdir(), 'drop-preview-proof-')));
const home = path.join(temporary, 'home');
const output = process.env.DROP_PROOF_OUTPUT ?? path.join(temporary, 'browser');
mkdirSync(home, { recursive: true });
mkdirSync(output, { recursive: true });
const started = Date.now();
const log = (step, detail = '') =>
  console.log(`[${((Date.now() - started) / 1000).toFixed(1)}s] ${step} ${detail}`.trimEnd());

const REPLY =
  'The board is ready: [Proof board](farmslot://view/#drops?drop=proof-board). Notes: [Proof notes](farmslot://view/#drops?drop=proof-notes). File: [proof-file.md](proof-file.md)';
const fixture = setup();
// The fixture runner answers with REPLY instead of its filler text.
const [runnerId] = readdirSync(fixture.cwd);
const runner = path.join(fixture.cwd, runnerId);
const filler = /for\(let i=0;i<300;i\+\+\) (send\(.*delta:)'x'(\}\}\);)/;
const script = readFileSync(runner, 'utf8');
assert.match(script, filler, 'fixture runner reply');
// It records its input in its working directory, which can be this checkout.
writeFileSync(
  runner,
  script
    .replace(filler, `$1${JSON.stringify(REPLY)}$2`)
    .replace('\n', '\nprocess.chdir(__dirname);\n'),
);

writeFileSync(path.join(fixture.cwd, 'proof-file.md'), 'Workspace file\n');
const outside = path.join(temporary, 'outside.md');
writeFileSync(outside, 'Outside file\n');

const env = {
  ...process.env,
  FARMSLOT_HOME: home,
  FARMSLOT_RUNS_DIR: path.join(temporary, 'runs'),
  FARMSLOT_NATIVE_STATE_DIR: fixture.root,
  FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID: 'test-automation',
  FARMSLOT_DISABLE_ORCHESTRATION: '1',
  FARMSLOT_DISABLE_RUN_ENGINE_START: '1',
  FARMSLOT_GATEWAY_PROFILE: 'proof',
  GATEWAY_HOST: '127.0.0.1',
  GATEWAY_PORT: String(port),
  TSX_TSCONFIG_PATH: path.join(source, 'services/gateway/tsconfig.json'),
};
for (const name of ['FARMSLOT_GATEWAY', 'GW_URL', 'FARMSLOT_URL']) delete env[name];

async function until(read, label, timeout = 30_000) {
  const deadline = Date.now() + timeout;
  for (;;) {
    const value = await read();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`Timed out: ${label}`);
    await delay(50);
  }
}

let gateway;
async function startGateway() {
  const logFile = path.join(output, 'gateway.log');
  const fd = openSync(logFile, 'w');
  gateway = spawn(process.execPath, ['--import', 'tsx', 'services/gateway/src/index.ts'], {
    cwd: source,
    env,
    stdio: ['ignore', fd, fd],
  });
  closeSync(fd);
  const healthy = async () => {
    assert.equal(gateway.exitCode, null, `gateway exited, see ${logFile}`);
    try {
      return (await fetch(`http://127.0.0.1:${port}/health`)).ok;
    } catch (error) {
      if (error instanceof TypeError) return false; // Not listening yet.
      throw error;
    }
  };
  await until(healthy, 'gateway health', 180_000);
}

async function stopGateway() {
  if (!gateway || gateway.exitCode !== null) return;
  const exited = new Promise((resolve) => gateway.once('exit', resolve));
  gateway.kill('SIGTERM');
  await Promise.race([exited, delay(15_000)]);
  if (gateway.exitCode === null) gateway.kill('SIGKILL');
}

const PIXEL =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
const base64 = (text) => Buffer.from(text).toString('base64');
const BOARD = `<!doctype html><meta name="viewport" content="width=device-width"><body style="margin:0;font:16px system-ui;background:#eef6ee"><a href="#more" style="display:block;padding:30px 20px;background:#bfe3c0">Jump inside the board</a><h1 style="padding:0 20px">Board content</h1><div style="height:1500px"></div><p id="more">More</p></body>`;
const DROPS = [
  { slug: 'proof-board', label: 'Proof board', contentType: 'text/html', body: base64(BOARD) },
  {
    slug: 'proof-notes',
    label: 'Proof notes',
    contentType: 'text/markdown',
    body: base64('# Notes heading\n\n- first point\n'),
  },
  { slug: 'proof-shot', label: 'Proof shot', contentType: 'image/png', body: PIXEL },
  { slug: 'proof-link', label: 'Proof link', kind: 'link', text: 'https://example.com/proof' },
  { slug: 'proof-text', label: 'Proof text', kind: 'text', text: 'Plain proof text' },
];

async function pushDrops(client) {
  const ids = {};
  for (const { body, contentType, ...drop } of DROPS) {
    const artifact = body && { contentBase64: body, contentType };
    const params = artifact ? { ...drop, kind: 'artifact', artifact } : drop;
    ids[drop.slug] = (await client.call('drop.push', params)).drop.id;
  }
  return ids;
}

// Runs in the page: every element, through shadow roots, that is actually shown.
const PAGE_HELPERS = `
  const walk=r=>[...r.querySelectorAll('*')].flatMap(e=>e.shadowRoot?[e,...walk(e.shadowRoot)]:[e]);
  const all=walk(document);
  const shown=e=>{const b=e.getBoundingClientRect();return b.width>0&&b.height>0;};
  const id=n=>all.find(e=>e.dataset?.testid===n&&shown(e));
  const link=t=>all.find(e=>e.tagName==='A'&&e.textContent.trim().endsWith(t)&&shown(e));`;
const inPage = (body) => `(()=>{${PAGE_HELPERS}${body}})()`;

async function openBrowser() {
  const version = await (await fetch(`http://127.0.0.1:${cdpPort}/json/version`)).json();
  const browser = await CdpSession.connect(version.webSocketDebuggerUrl);
  const { browserContextId } = await browser.call('Target.createBrowserContext');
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
    const text = event.args?.map((arg) => arg.value ?? arg.description).join(' ') ?? '';
    if (event.type === 'error' && !text.startsWith('[vite]')) errors.push(text);
  });
  const contextTargets = async () =>
    (await browser.call('Target.getTargets')).targetInfos.filter(
      (target) => target.type === 'page' && target.browserContextId === browserContextId,
    );
  const close = async () => {
    await browser.call('Target.disposeBrowserContext', { browserContextId });
    page.session.close();
    browser.close();
  };
  return { browser, page, errors, contextTargets, close, targetId };
}

function driver({ page }) {
  const state = () =>
    page.evaluate(
      inPage(`const preview=id('workspace-drop-preview');
        const frame=all.find(e=>e.tagName==='IFRAME'&&shown(e));
        const conversation=all.find(e=>e.classList?.contains('conversation'));
        const box=preview?.getBoundingClientRect();
        return {hash:location.hash,route:location.hash.slice(1).split('?')[0],
          preview:Boolean(preview),title:id('workspace-drop-title')?.textContent.trim(),
          frame:frame?{sandbox:frame.getAttribute('sandbox'),content:frame.src.includes('/content')}:null,
          chat:Boolean(conversation&&shown(conversation)),
          right:box?box.left>innerWidth/3:null,
          back:Boolean(id('drops-back')),history:history.length,drawer:all.some(e=>e.tagName==='NATIVE-WORKSPACE'),
          overflow:document.documentElement.scrollWidth-document.documentElement.clientWidth,
          panelOverflow:box?Math.max(0,Math.round(box.right-innerWidth),preview.scrollWidth-preview.clientWidth):0};`),
    );
  const pointer = async (x, y, modifiers = 0) => {
    for (const type of ['mousePressed', 'mouseReleased'])
      await page.session.call('Input.dispatchMouseEvent', {
        type,
        x,
        y,
        button: 'left',
        clickCount: 1,
        modifiers,
      });
  };
  // A real pointer click in the middle of the element's first line box, once it stops moving.
  const click = async (find, { modifiers, dy } = {}) => {
    let last;
    const point = await until(async () => {
      const next = await page.evaluate(
        inPage(`const e=${find};if(!e)return null;e.scrollIntoView({block:'nearest'});
          const b=e.getClientRects()[0];return {x:b.left+Math.min(b.width/2,120),y:b.top+${dy ?? 'b.height/2'}};`),
      );
      const settled = next && last?.x === next.x && last.y === next.y;
      last = next;
      return settled ? next : null;
    }, find);
    await pointer(point.x, point.y, modifiers);
  };
  const reach = (check, label) =>
    until(async () => {
      const current = await state();
      return check(current) ? current : null;
    }, label).catch(async (error) => {
      throw new Error(`${error.message}: ${JSON.stringify(await state())}`);
    });
  const shot = async (name) => {
    const { data } = await page.session.call('Page.captureScreenshot', { format: 'png' });
    writeFileSync(path.join(output, `${name}.png`), Buffer.from(data, 'base64'));
  };
  return { state, click, reach, shot };
}

const SANDBOX = 'allow-scripts allow-popups allow-popups-to-escape-sandbox';

/** A fresh page at `url`: a hash change alone would keep whatever the view had open. */
async function load(page, url) {
  await page.session.call('Page.navigate', { url });
  let loaded = false;
  const unsubscribe = page.session.on('Page.loadEventFired', () => (loaded = true));
  await page.session.call('Page.reload');
  await until(() => loaded, 'page load', 60_000);
  unsubscribe();
}

/** Chat link -> panel -> full page -> follow a link inside the drop -> Back -> Close. */
async function roundTrip(page, { state, click, reach, shot }, name, boardId) {
  const boardFrame = (s) => s.frame?.content && s.frame.sandbox === SANDBOX;
  const before = await state();
  await click("link('Proof board')");
  await reach((s) => s.preview, `${name} first open`);
  await page.evaluate('history.back()');
  const undone = await reach((s) => !s.preview && !s.drawer, `${name} browser Back`);
  assert.deepEqual([undone.hash, undone.chat], [before.hash, true]);
  await page.evaluate('history.forward()');
  const opened = await reach((s) => s.preview && boardFrame(s), `${name} panel`);
  await delay(300); // The sandboxed page paints in its own process.
  await shot(`${name}-1-panel`);
  assert.equal(opened.title, 'Proof board');
  assert.equal(opened.route, 'native');
  assert.deepEqual([opened.overflow, opened.panelOverflow], [0, 0], `${name} overflow`);
  if (name === 'desktop')
    assert.deepEqual([opened.chat, opened.right], [true, true], 'chat stays beside the panel');

  await click("id('workspace-drop-full-page')");
  const full = await reach((s) => s.route === 'drops' && boardFrame(s), `${name} full page`);
  assert.ok(full.hash.includes(`drop=${boardId}`), full.hash);
  assert.equal(full.back, true);
  assert.equal(full.overflow, 0, `${name} full page overflow`);
  await delay(300);
  // Following a link inside the drop puts focus and a history entry in the frame.
  await click("all.find(e=>e.tagName==='IFRAME'&&shown(e))", { dy: 30 });
  await reach((s) => s.history === full.history + 1, `${name} link inside the drop`);
  await shot(`${name}-2-full-page`);

  await click("id('drops-back')");
  const back = await reach((s) => s.route === 'native' && s.preview, `${name} back to chat`);
  assert.ok(back.hash.includes('nativeDrop=proof-board'), back.hash);
  await reach(boardFrame, `${name} restored preview`);
  await shot(`${name}-3-back`);
  await click("id('workspace-drop-close')");
  const closed = await reach((s) => !s.preview && s.chat, `${name} closed`);
  assert.ok(!closed.hash.includes('nativeDrop'), closed.hash);
  assert.equal(closed.overflow, 0);
  log(`${name} round trip`, JSON.stringify({ opened, full, back: back.hash }));
  return { opened, full, back, closed };
}

async function otherKinds({ page, contextTargets }, { click, reach, shot, state }) {
  const text = () =>
    page.evaluate(
      inPage(
        `return all.find(e=>e.tagName==='WORKSPACE-DROP-PREVIEW')?.shadowRoot.textContent.replace(/\\s+/g,' ')??'';`,
      ),
    );
  // These links are in the reader's own message.
  for (const [slug, expected] of [
    ['proof-notes', 'Notes heading'],
    ['proof-link', 'Open link'],
    ['proof-text', 'Plain proof text'],
  ]) {
    await click(`link('drop=${slug}')`);
    await until(async () => (await text()).includes(expected), `${slug} preview`);
    if (slug === 'proof-notes') await shot('desktop-4-markdown');
  }
  await click("link('drop=proof-shot')");
  await until(
    () =>
      page.evaluate(
        inPage(
          `return all.find(e=>e.tagName==='WORKSPACE-DROP-PREVIEW')?.shadowRoot.querySelector('img')?.naturalWidth===1;`,
        ),
      ),
    'image preview',
  );
  await click("id('workspace-drop-close')");
  await reach((s) => !s.preview, 'closed after several drops');

  // Cmd-click leaves this tab alone and opens another.
  const before = await state();
  const tabs = (await contextTargets()).length;
  await click("link('Proof board')", { modifiers: 4 });
  await until(async () => (await contextTargets()).length === tabs + 1, 'new tab');
  const after = await state();
  assert.deepEqual([after.hash, after.preview], [before.hash, false]);

  // A drawer that was open keeps its workspace under the drop.
  await page.session.call('Input.dispatchKeyEvent', {
    type: 'keyDown',
    key: 'D',
    code: 'KeyD',
    windowsVirtualKeyCode: 68,
    modifiers: 12,
  });
  await until(
    () => page.evaluate(inPage("return Boolean(id('workspace-toggle-sidebar'));")),
    'workspace drawer',
  );
  await page.evaluate(inPage("id('workspace-toggle-sidebar').closest('.ws-shell').proof=1;"));
  await click("link('Proof board')");
  await reach((s) => s.preview, 'drop over the workspace');
  await click("id('workspace-drop-close')");
  await reach((s) => !s.preview, 'workspace uncovered');
  assert.equal(
    await page.evaluate(
      inPage("return id('workspace-toggle-sidebar')?.closest('.ws-shell').proof;"),
    ),
    1,
    'the same workspace is still there',
  );
  await click("link('Proof board')");
  await reach((s) => s.preview, 'drop before a file link');
  await click("link('proof-file.md')");
  await reach((s) => !s.preview && s.drawer, 'a file link uncovers the workspace');
  log('other kinds, new tab, open workspace and file link');
}

/** A reload with both a file outside the workspace and a drop shows the drop over the file. */
async function reloadWithFile(page, { click, reach, state }, sessionUrl) {
  const file = encodeURIComponent(outside);
  await load(page, `${sessionUrl}&nativeFile=${file}&nativeDrop=proof-board`);
  await reach((s) => s.preview && s.frame, 'reloaded drop');
  const workspace = "all.find(e=>e.tagName==='NATIVE-WORKSPACE')";
  const read = await until(
    () =>
      page.evaluate(
        inPage(`const w=${workspace};
          return w?.externalPath&&!w.loading?{file:w.externalPath,content:w.source?.content,error:w.error}:null;`),
      ),
    'file under the drop',
  );
  assert.equal((await state()).preview, true, 'reading the file leaves the drop open');
  await click("id('workspace-drop-close')");
  await reach((s) => !s.preview && s.drawer, 'file uncovered');
  log('reload with a file and a drop', JSON.stringify(read));
}

async function main() {
  sandboxGatewayIdentity(home, url, hostname());
  const { createServer } = await import('vite');
  process.env.FARMSLOT_DEV_UI_HMR = '0';
  process.env.GATEWAY_PORT = String(port);
  const [vite] = await Promise.all([
    createServer({
      configFile: path.join(source, 'apps/command-center/ui/vite.config.ts'),
      cacheDir: path.join(temporary, 'vite-cache'),
      logLevel: 'error',
      define: { 'import.meta.env.VITE_FARMSLOT_DEV_GATEWAY_PORT': JSON.stringify('') },
      server: { host: '127.0.0.1', port: uiPort, strictPort: true, hmr: false },
    }).then((server) => server.listen()),
    startGateway(),
  ]);
  // A closing page can reset its proxied gateway socket; unhandled, that would skip the cleanup.
  vite.httpServer.on('connection', (socket) =>
    socket.on('error', (error) => {
      if (error.code !== 'ECONNRESET' && error.code !== 'EPIPE') throw error;
    }),
  );
  log('gateway and UI up');
  let client;
  let tab;
  try {
    const token = JSON.parse(readFileSync(path.join(home, 'gateways.json'), 'utf8')).gateways.proof
      .secret;
    client = await new GatewayClient({ url, credential: { token }, timeout: 60_000 }).connect();
    const ids = await pushDrops(client);
    const create = () =>
      client
        .call('native.session.create', {
          runner: runnerId,
          cwd: fixture.cwd,
          name: 'drop-proof',
        })
        .catch((error) => {
          // A busy machine can miss the host's start window; nothing was created, so ask again.
          if (/^NATIVE_(HOST|SOURCE)_UNAVAILABLE$/.test(error.code)) return null;
          throw error;
        });
    const { session } = await until(create, 'native host', 60_000);
    const read = () =>
      client.call('native.session.read', {
        sessionId: session.id,
        executionNodeId: 'local',
        limit: 50,
      });
    await until(async () => (await read()).session.state === 'idle', 'session idle');
    await client.call('native.session.send', {
      sessionId: session.id,
      executionNodeId: 'local',
      commandId: crypto.randomUUID(),
      text: DROPS.slice(1)
        .map(({ slug }) => `farmslot://view/#drops?drop=${slug}`)
        .join('\n'),
    });
    await until(async () => JSON.stringify(await read()).includes('Proof board'), 'reply');
    log('session has drop links');

    tab = await openBrowser();
    const { page, errors } = tab;
    await page.waitForSelector('.auth-secret', { timeoutMs: 60_000 });
    await page.setInput('.auth-secret', token);
    await page.click('.auth-submit');
    await until(() => page.evaluate("!!document.querySelector('.fa-main')"), 'authenticated UI');
    const drive = driver(tab);
    const sessionUrl = `${ui}/#native?sessionId=${session.id}&executionNodeId=local`;
    const results = {};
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
      await load(page, sessionUrl);
      await until(
        () => page.evaluate(inPage("return Boolean(link('Proof board'));")),
        `${name} chat`,
        60_000,
      );
      const notice = "all.find(e=>e.tagName==='BUTTON'&&e.textContent.trim()==='Got it'&&shown(e))";
      if (await page.evaluate(inPage(`return Boolean(${notice});`))) await drive.click(notice);
      results[name] = await roundTrip(page, drive, name, ids['proof-board']);
      if (name === 'desktop') {
        await otherKinds(tab, drive);
        await reloadWithFile(page, drive, sessionUrl);
      }
    }
    writeFileSync(
      path.join(output, 'results.json'),
      JSON.stringify({ ...results, errors }, null, 2),
    );
    assert.deepEqual(errors, [], 'no console or page errors');
  } finally {
    await tab?.close();
    client?.close?.();
    await vite.close();
  }
}

try {
  await main();
  log('PASS', output);
} finally {
  try {
    await stopGateway();
  } finally {
    // The fixture runner runs from its own directory, outside the state root the stack stop scans.
    spawnSync('pkill', ['-f', fixture.cwd]);
    await stopNativeStack(fixture);
    if (!process.env.DROP_PROOF_OUTPUT) rmSync(temporary, { recursive: true, force: true });
  }
}
