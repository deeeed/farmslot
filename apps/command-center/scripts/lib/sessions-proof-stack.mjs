// Shared stack for the `#sessions` proofs: a private gateway, a local native host on the fixture
// runner, a node daemon with its own tmux server, the served UI and one browser page driven by
// real pointer and key input. Never touches the operator gateway or tmux.
// WORKBENCH_PROOF_OUTPUT keeps screenshots and results.
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import {
  closeSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { hostname } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

import {
  setup,
  stopNativeStack,
} from '../../../../packages/agent-runtime/src/native/durability.test-support.ts';
import { GatewayClient } from '../../../../packages/cli/src/gateway-client.ts';
import { CdpSession, CdpWebPage } from '../../../../packages/recipe-runner/src/runtime/cdp.ts';
import { sandboxGatewayIdentity } from '../../../../scripts/lib/test-gateway-identity-source.mts';
import { pointerGestureEvents } from '../cdp-pointer.mjs';

export const source = fileURLToPath(new URL('../../../../', import.meta.url));
const port = Number(process.env.WORKBENCH_PROOF_GATEWAY_PORT ?? 8851);
const uiPort = Number(process.env.WORKBENCH_PROOF_UI_PORT ?? 5851);
export const cdpPort = Number(process.env.FARMSLOT_CDP_PORT ?? 9323);
export const url = `ws://127.0.0.1:${port}`;
export const ui = `http://127.0.0.1:${uiPort}`;
// tmux refuses socket paths over 104 bytes, so this root stays short.
export const temporary = realpathSync(mkdtempSync('/tmp/wbp-'));
const home = path.join(temporary, 'home');
export const output = process.env.WORKBENCH_PROOF_OUTPUT ?? path.join(temporary, 'browser');
for (const dir of [home, output, path.join(temporary, 'pool'), path.join(temporary, 'tmux')])
  mkdirSync(dir, { recursive: true });
export const fixture = setup();
const machine = hostname();
const started = Date.now();
export const log = (step, detail = '') =>
  console.log(`[${((Date.now() - started) / 1000).toFixed(1)}s] ${step} ${detail}`.trimEnd());

// A shell started by a farm's gateway carries its settings, the run archive among them. None of
// them may reach this one, nor the app served from this process.
for (const name of Object.keys(process.env))
  if (/^(VITE_)?FARMSLOT_|^(TMUX|TMUX_PANE|GW_URL|GATEWAY_.*)$/.test(name))
    delete process.env[name];
export const base = { ...process.env, TMUX_TMPDIR: path.join(temporary, 'tmux') };
export const env = {
  ...base,
  FARMSLOT_HOME: home,
  FARMSLOT_POOL_DIR: path.join(temporary, 'pool'),
  FARMSLOT_RUNS_DIR: path.join(temporary, 'runs'),
  FARMSLOT_EVAL_DATASET_STORE_DIR: path.join(temporary, 'eval-datasets'),
  FARMSLOT_EVAL_SUITE_CAP_FILE: path.join(temporary, 'eval-suite-caps.json'),
  FARMSLOT_DISPATCH_QUEUE_FILE: path.join(temporary, 'dispatch-queue.json'),
  FARMSLOT_NATIVE_STATE_DIR: fixture.root,
  FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID: 'test-automation',
  FARMSLOT_DISABLE_ORCHESTRATION: '1',
  FARMSLOT_DISABLE_RUN_ENGINE_START: '1',
  FARMSLOT_GATEWAY_PROFILE: 'proof',
  // It writes a few megabytes to a directory it removes, not a run archive.
  FARMSLOT_HEAVY_WRITE_FLOOR_GB: '10',
  GATEWAY_HOST: '127.0.0.1',
  GATEWAY_PORT: String(port),
  TSX_TSCONFIG_PATH: path.join(source, 'services/gateway/tsconfig.json'),
};

export async function until(read, label, timeout = 30_000) {
  const deadline = Date.now() + timeout;
  for (;;) {
    const value = await read();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`Timed out: ${label}`);
    await delay(50);
  }
}

const children = [];
function start(name, entry, childEnv) {
  const fd = openSync(path.join(output, `${name}.log`), 'w');
  const child = spawn(process.execPath, ['--import', 'tsx', entry], {
    cwd: source,
    env: childEnv,
    stdio: ['ignore', fd, fd],
  });
  closeSync(fd);
  children.push(child);
  return child;
}
async function stopChild(child) {
  if (child.exitCode !== null || child.signalCode) return;
  const exited = new Promise((resolve) => child.once('exit', resolve));
  child.kill('SIGTERM');
  await Promise.race([exited, delay(15_000)]);
  if (child.exitCode === null && !child.signalCode) child.kill('SIGKILL');
}
async function stopChildren() {
  for (const child of children.reverse()) await stopChild(child);
}
let gatewayProcess;
/** For a proof of what a page does without its gateway. */
export const stopGateway = () => stopChild(gatewayProcess);
/** Holds the gateway's answers until released, as a slow connection would. */
export const holdGateway = (held) => gatewayProcess.kill(held ? 'SIGSTOP' : 'SIGCONT');
export const tmux = (...args) => execFileSync('tmux', args, { env: base, encoding: 'utf8' });

/** Also starts it again after `stopGateway`, over the same state. */
export async function startGateway() {
  const gateway = start('gateway', 'services/gateway/src/index.ts', env);
  gatewayProcess = gateway;
  const healthy = async () => {
    assert.equal(gateway.exitCode, null, `gateway exited, see ${output}/gateway.log`);
    try {
      return (await fetch(`http://127.0.0.1:${port}/health`)).ok;
    } catch (error) {
      if (error instanceof TypeError) return false; // Not listening yet.
      throw error;
    }
  };
  await until(healthy, 'gateway health', 180_000);
}

function startNode() {
  start('node', 'services/node/src/index.ts', {
    ...base,
    FARMSLOT_HOME: path.join(temporary, 'node-home'),
    FARMSLOT_POOL_DIR: path.join(temporary, 'pool'),
    FARMSLOT_NATIVE_STATE_DIR: path.join(temporary, 'node-native'),
    FARMSLOT_NODE_TOKEN: readFileSync(path.join(home, 'node.secret'), 'utf8').trim(),
    FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID: 'test-automation',
    SCREEN_CONTROL_SOCKET: path.join(temporary, 'screen.sock'),
    GATEWAY_URL: url,
    MACHINE_NAME: machine,
    TSX_TSCONFIG_PATH: path.join(source, 'services/node/tsconfig.json'),
  });
}

// Runs in the page: every element, through shadow roots, that is actually shown.
const PAGE_HELPERS = `
  const walk=r=>[...r.querySelectorAll('*')].flatMap(e=>e.shadowRoot?[e,...walk(e.shadowRoot)]:[e]);
  const all=walk(document);
  const shown=e=>{const b=e.getBoundingClientRect();return b.width>0&&b.height>0;};
  const ids=n=>all.filter(e=>e.dataset?.testid===n&&shown(e));
  const id=n=>ids(n)[0];
  const text=e=>(e?.shadowRoot??e)?.textContent.replace(/\\s+/g,' ').trim()??'';
  // What a press at this point would reach instead of \`e\`, if anything.
  const hit=(x,y,e)=>{let t=document.elementFromPoint(x,y);
    while(t?.shadowRoot){const n=t.shadowRoot.elementFromPoint(x,y);if(!n||n===t)break;t=n;}
    return t&&(e.contains(t)||t.contains(e))?'':(t?.tagName??'nothing')+' '+(t?.className??'');};
  const named=(t,n)=>all.find(e=>e.tagName===t&&e.textContent.trim().startsWith(n)&&shown(e));`;
export const inPage = (body) => `(()=>{${PAGE_HELPERS}${body}})()`;

async function openBrowser() {
  const version = await (await fetch(`http://127.0.0.1:${cdpPort}/json/version`)).json();
  const browser = await CdpSession.connect(version.webSocketDebuggerUrl);
  const { browserContextId } = await browser.call('Target.createBrowserContext');
  const { targetId } = await browser.call('Target.createTarget', {
    url: `${ui}/#sessions`,
    browserContextId,
  });
  const targets = await (await fetch(`http://127.0.0.1:${cdpPort}/json/list`)).json();
  const page = await CdpWebPage.connectToTarget(targets.find((target) => target.id === targetId));
  const errors = [];
  // Chrome hides a window that others cover, and the app sends no reads while it is hidden, so a
  // proof's second browser could wait forever for data. A page with emulated focus stays visible.
  await page.session.call('Emulation.setFocusEmulationEnabled', { enabled: true });
  await page.session.call('Runtime.enable');
  page.session.on('Runtime.exceptionThrown', (event) =>
    errors.push(event.exceptionDetails?.exception?.description ?? event.exceptionDetails?.text),
  );
  page.session.on('Runtime.consoleAPICalled', (event) => {
    // The proof server runs without Vite's reload socket; its notice is not the app's.
    const message = event.args?.map((arg) => arg.value ?? arg.description).join(' ') ?? '';
    if (event.type === 'error' && !message.startsWith('[vite]')) errors.push(message);
  });
  const close = async () => {
    await browser.call('Target.disposeBrowserContext', { browserContextId });
    page.session.close();
    browser.close();
  };
  return { page, errors, close };
}

/** `stateBody` returns what the proof waits on; every state also carries overflow and clipping. */
export function driver(page, stateBody) {
  const read = (body) => page.evaluate(inPage(body));
  const state = async () => ({
    hash: await page.evaluate('location.hash'),
    ...(await read(stateBody)),
    ...(await read(`return {overflow:document.documentElement.scrollWidth-document.documentElement.clientWidth,
      clipped:!all.some(e=>e.tagName==='SESSIONS-WORKBENCH')?[]:all.filter(e=>shown(e)&&e.closest?.('.wb-inspector-head,.wb-card,section,form')
        &&e.getBoundingClientRect().right>innerWidth+1).map(e=>e.tagName+':'+text(e).slice(0,40))};`)),
  });
  // A real pointer click on the element's first line box, once it has held still for 300 ms: the
  // header above keeps growing while a page loads, and a click on a moving button misses it.
  const click = async (find, modifiers = 0) => {
    let last;
    let since = 0;
    let covered = '';
    const point = await until(async () => {
      const next = await page.evaluate(
        inPage(`const e=${find};if(!e||e.disabled)return null;e.scrollIntoView({block:'center'});
          const b=e.getClientRects()[0];
          const x=b.left+Math.min(b.width/2,120),y=b.top+b.height/2;
          return {x,y,over:hit(x,y,e)};`),
      );
      covered = next?.over ?? '';
      if (covered) return null;
      if (!next || last?.x !== next.x || last.y !== next.y) since = Date.now();
      last = next;
      return next && Date.now() - since >= 300 ? next : null;
    }, find).catch(async (error) => {
      await capture('failure');
      throw new Error(`${error.message}${covered && `, covered by ${covered}`}`);
    });
    for (const event of pointerGestureEvents(point))
      await page.session.call('Input.dispatchMouseEvent', { ...event, modifiers });
  };
  const type = async (find, value) => {
    await click(find);
    await page.session.call('Input.insertText', { text: value });
  };
  const capture = async (name) => {
    const { data } = await page.session.call('Page.captureScreenshot', { format: 'png' });
    writeFileSync(path.join(output, `${name}.png`), Buffer.from(data, 'base64'));
  };
  const reach = (check, label, timeout) =>
    until(
      async () => {
        const current = await state();
        return check(current) ? current : null;
      },
      label,
      timeout,
    ).catch(async (error) => {
      await capture('failure');
      const { page: _all, ...seen } = await state();
      throw new Error(`${error.message}: ${JSON.stringify(seen)}`);
    });
  const shot = async (name) => {
    await capture(name);
    const { overflow, clipped } = await state();
    assert.deepEqual([overflow, clipped], [0, []], `${name} overflow`);
  };
  return { read, state, click, type, reach, shot };
}

export async function resize(page, width, height, mobile) {
  await page.session.call('Emulation.setDeviceMetricsOverride', {
    width,
    height,
    deviceScaleFactor: 1,
    mobile,
  });
}

/** Sends a navigation and waits for the page it loads, never reading the one it replaces. */
async function load(page, method, params) {
  let loaded = false;
  const unsubscribe = page.session.on('Page.loadEventFired', () => (loaded = true));
  await page.session.call(method, params);
  await until(() => loaded, 'page load', 60_000);
  unsubscribe();
  await until(() => page.evaluate("!!document.querySelector('.fa-main')"), 'shell', 60_000);
}

let opened = 0;
/** A fresh page at `route`: without a new query, only the hash would change. */
export const open = ({ page }, route) =>
  load(page, 'Page.navigate', { url: `${ui}/?open=${++opened}${route}` });
export const reload = ({ page }) => load(page, 'Page.reload', {});

/**
 * Boots the stack over the runs and records `seedScript` writes, signs a browser in, and hands the
 * proof `{ client, create, page, errors, runs }`. Any console or page error fails it. `built` serves
 * `ui/dist` as it was last built, or the build at that path, instead of the sources. `slots` join this machine's pool.
 */
export async function runProof(seedScript, stateBody, prove, { built = false, slots = [] } = {}) {
  let passed = false;
  let stopping;
  const teardown = () => (stopping ??= stopStack(() => passed));
  // tmux and the native hosts outlive this process. Not SIGTERM: Vite exits on it at once.
  process.once('SIGINT', () => void teardown().finally(() => process.exit(1)));
  try {
    await withStack(seedScript, stateBody, prove, built, slots);
    passed = true;
    log('PASS', output);
  } finally {
    await teardown();
  }
}

async function stopStack(passed) {
  try {
    await stopChildren();
  } finally {
    spawnSync('tmux', ['kill-server'], { env: base });
    // The fixture runner runs from its own directory, outside the state root the stack stop scans.
    spawnSync('pkill', ['-f', fixture.cwd]);
    spawnSync('pkill', ['-f', path.join(temporary, 'node-native')]);
    await stopNativeStack(fixture);
    // Kept only for a failure whose evidence is kept too.
    if (passed() || !process.env.WORKBENCH_PROOF_OUTPUT)
      rmSync(temporary, { recursive: true, force: true });
  }
}

/** The app from its sources, or the built bundle, proxying the private gateway either way. */
async function serveUi(built) {
  const vite = await import('vite');
  const shared = {
    configFile: path.join(source, 'apps/command-center/ui/vite.config.ts'),
    logLevel: 'error',
  };
  const listen = { host: '127.0.0.1', port: uiPort, strictPort: true };
  if (built)
    return vite.preview({
      ...shared,
      preview: listen,
      ...(typeof built === 'string' ? { build: { outDir: path.resolve(built) } } : {}),
    });
  const server = await vite.createServer({
    ...shared,
    cacheDir: path.join(temporary, 'vite-cache'),
    define: { 'import.meta.env.VITE_FARMSLOT_DEV_GATEWAY_PORT': JSON.stringify('') },
    server: { ...listen, hmr: false },
  });
  return server.listen();
}

async function withStack(seedScript, stateBody, prove, built, slots) {
  sandboxGatewayIdentity(home, url, machine);
  const seeded = path.join(temporary, 'seed.json');
  execFileSync(process.execPath, ['--import', 'tsx', seedScript, seeded], {
    cwd: source,
    env: { ...env, NODE_TEST_CONTEXT: '', FARMSLOT_TEST_STATUS_FILE: '' },
    stdio: 'inherit',
  });
  const runs = JSON.parse(readFileSync(seeded, 'utf8'));
  // The pool names this machine with an enabled slot, as on any farm: local chats and the machine's
  // tmux inventory share its id, and panes are only read on machines that have slots.
  const slot = { id: 'proof-1', enabled: true, mode: 'manual', session: 'proof-1' };
  const repo = path.join(temporary, 'slot');
  mkdirSync(repo);
  writeFileSync(
    path.join(temporary, 'pool', 'proof.json'),
    JSON.stringify({ machine, host: 'localhost', slots: [{ ...slot, repo }, ...slots] }),
  );
  tmux('new-session', '-d', '-s', 'wb-metro', 'sleep 600');
  tmux('set-option', '-t', 'wb-metro', 'remain-on-exit', 'on');

  process.env.FARMSLOT_DEV_UI_HMR = '0';
  process.env.GATEWAY_PORT = String(port);
  const [vite] = await Promise.all([serveUi(built), startGateway()]);
  // A closing page can reset its proxied gateway socket; unhandled, that would skip the cleanup.
  vite.httpServer.on('connection', (socket) =>
    socket.on('error', (error) => {
      if (error.code !== 'ECONNRESET' && error.code !== 'EPIPE') throw error;
    }),
  );
  startNode();
  log('gateway and UI up');
  let client;
  const browsers = [];
  const signIn = async (secret) => {
    const browser = await openBrowser();
    browsers.push(browser);
    const { page } = browser;
    const drive = driver(page, stateBody);
    await page.waitForSelector('.auth-secret', { timeoutMs: 60_000 });
    await page.setInput('.auth-secret', secret);
    await page.click('.auth-submit');
    await until(() => page.evaluate("!!document.querySelector('.fa-main')"), 'authenticated UI');
    // A new browser profile gets the What's New notice once, over the whole page.
    await drive.click("named('BUTTON','Got it')");
    return { page, drive };
  };
  try {
    const token = JSON.parse(readFileSync(path.join(home, 'gateways.json'), 'utf8')).gateways.proof
      .secret;
    client = await new GatewayClient({ url, credential: { token }, timeout: 60_000 }).connect();
    const create = (extra) =>
      client
        .call('native.session.create', {
          runner: 'codex',
          cwd: fixture.cwd,
          approvalMode: 'ask',
          ...extra,
        })
        .catch((error) => {
          // A busy machine can miss the host's start window; nothing was created, so ask again.
          if (/^NATIVE_(HOST|SOURCE)_UNAVAILABLE$/.test(error.code)) return null;
          throw error;
        });
    const call = (method, params) => client.call(method, params);
    const { page, drive } = await signIn(token);
    const results = await prove({ client, call, create, page, drive, runs, signIn, token });
    const errors = browsers.flatMap((browser) => browser.errors);
    writeFileSync(
      path.join(output, 'results.json'),
      JSON.stringify({ errors, ...results }, null, 2),
    );
    assert.deepEqual(errors, [], 'no console or page errors');
  } finally {
    for (const browser of browsers) await browser.close();
    client?.close?.();
    await vite.close();
  }
}
