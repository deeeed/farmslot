/**
 * Synced pins and Quick Asks proof: two separate headless Chromes (own profiles, different gateway
 * URLs) signed in as one person on an isolated in-process gateway, driven over CDP.
 *   hand-over  pins and a Quick Ask saved in the first browser before syncing reach the gateway;
 *   merge      the second browser's older pins are added and nothing saved is replaced;
 *   live       unpinning in one browser updates the other and a second tab, without a reload;
 *   session    a chat pinned through the RPC, as Companion does, shows under both gateway URLs;
 *   quick-ask  hiding a built-in in Settings hides it in the other browser;
 *   offline    an edit made while the gateway is down is kept, then merged on reconnect;
 *   cli        `farmslot pins --json` lists the same pins;
 *   private    another admin's client hears nothing and reads an empty list.
 *   TSX_TSCONFIG_PATH=services/gateway/tsconfig.json node --import tsx \
 *     scripts/runner-validation/gateway/synced-bookmarks.mts --out <dir>
 */
import assert from 'node:assert/strict';
import { type ChildProcess, execFile, spawn } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs, promisify } from 'node:util';

import { startProofBrowser, walk } from '../lib/command-center-proof-browser.mts';
import { freePort, startReaper } from '../lib/isolated-stack.mts';

const { values } = parseArgs({
  options: { out: { type: 'string', default: path.join(tmpdir(), 'synced-bookmarks') } },
});
const repo = fileURLToPath(new URL('../../../', import.meta.url));
const output = path.resolve(values.out);
await mkdir(output, { recursive: true });
const root = await mkdtemp(path.join(tmpdir(), 'synced-bookmarks-'));
for (const directory of ['scripts', 'services/gateway', 'pool', 'projects', 'home'])
  await mkdir(path.join(root, directory), { recursive: true });
await writeFile(path.join(root, 'CLAUDE.md'), '# Isolated synced bookmarks proof\n');
await writeFile(path.join(root, 'services/gateway/package.json'), '{}');
await writeFile(path.join(root, 'scripts/dev.sh'), '');
await writeFile(path.join(root, 'status.json'), JSON.stringify({ slots: [], summary: {} }));
Object.assign(process.env, {
  NODE_TEST_CONTEXT: '1',
  FARMSLOT_ROOT: root,
  FARMSLOT_HOME: path.join(root, 'home'),
  FARMSLOT_POOL_DIR: path.join(root, 'pool'),
  FARMSLOT_PROJECTS_DIR: path.join(root, 'projects'),
  FARMSLOT_NATIVE_STATE_DIR: path.join(root, 'native'),
  FARMSLOT_DISABLE_ORCHESTRATION: '1',
  FARMSLOT_DISABLE_RUN_ENGINE_START: '1',
  FARMSLOT_RUNS_DIR: path.join(root, 'runs'),
  FARMSLOT_TEST_STATUS_FILE: path.join(root, 'status.json'),
});

const { createGatewayAuthRuntime } = await import('../../../services/gateway/src/security/auth.js');
const { createWebSocketServer, initServerGlobals, resetServerGlobalsForTests } =
  await import('../../../services/gateway/src/server.js');
const { GatewayClient } = await import('../../../packages/cli/src/gateway-client.js');

const auth = createGatewayAuthRuntime({ FARMSLOT_HOME: process.env.FARMSLOT_HOME });
const roles = [{ role: 'admin' as const, scope: { kind: 'global' as const } }];
const person = (name: string) => {
  const principal = auth.writer.createPrincipal({ type: 'person', displayName: name }, roles, name);
  return auth.writer.issueCredential(principal.id, name).secret;
};
const mine = person('pin-operator');
const theirs = person('other-admin');

const children: ChildProcess[] = [];
const reaper = startReaper();
const results: Record<string, unknown> = {};
const gatewayPort = await freePort();
let server: Server | undefined;
let sockets: ReturnType<typeof createWebSocketServer> | undefined;

async function startGateway(): Promise<void> {
  const next = createServer();
  sockets = createWebSocketServer(next, auth);
  await new Promise<void>((resolve) => next.listen(gatewayPort, '127.0.0.1', resolve));
  server = next;
}

async function stopGateway(): Promise<void> {
  const [oldServer, oldSockets] = [server, sockets];
  [server, sockets] = [undefined, undefined];
  for (const socket of oldSockets?.clients ?? []) socket.terminate();
  if (oldSockets) await new Promise<void>((resolve) => oldSockets.close(() => resolve()));
  if (oldServer) await new Promise<void>((resolve) => oldServer.close(() => resolve()));
}

async function connect(secret: string) {
  const grant = await auth.writer.exchangePersonCredential(secret, {
    deviceName: 'Pins RPC',
    deviceKind: 'cli',
  });
  const url = `ws://127.0.0.1:${gatewayPort}/ws`;
  const credential = { token: grant.accessToken };
  return new GatewayClient({ url, credential, timeout: 60_000 }).connect();
}

/** A Chrome with its own profile, so only the gateway connects it to the other one. */
async function startChrome(name: string): Promise<number> {
  const port = await freePort();
  const chrome = spawn(
    process.env.FARMSLOT_CHROME ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    [
      '--headless=new',
      `--remote-debugging-port=${port}`,
      `--user-data-dir=${path.join(root, name)}`,
      '--window-size=1400,900',
      '--no-first-run',
      '--disable-extensions',
      'about:blank',
    ],
    { stdio: 'ignore', detached: true },
  );
  children.push(chrome);
  assert.ok(chrome.pid);
  reaper.group(chrome.pid);
  const deadline = Date.now() + 30_000;
  for (;;) {
    try {
      if ((await fetch(`http://127.0.0.1:${port}/json/version`)).ok) return port;
    } catch (error) {
      if (!(error instanceof TypeError)) throw error;
    }
    assert.ok(Date.now() < deadline, 'Chrome must start');
    await delay(200);
  }
}

const createdAt = '2026-12-01T08:00:00.000Z';
const PIN_ROUTE = 'slot/proof-1';
const ASKS_ROUTE = 'config/settings?section=quick-asks';
const SHORTCUTS = `return all.filter(e=>e.matches('.fa-active-run-wrap')).map(e=>e.querySelector('.fa-active-run-ticket')?.textContent.trim()).filter(Boolean);`;

/** Signs one browser in after giving it the storage an earlier Farmslot version left behind. */
async function openBrowser(name: string, host: string, legacy: Record<string, unknown>) {
  const cdpPort = await startChrome(name);
  const gatewayUrl = `ws://${host}:${gatewayPort}/ws`;
  const options = { repo, root, output, gatewayUrl, secret: mine, route: PIN_ROUTE, children };
  const browser = await startProofBrowser({ ...options, cdpPort });
  const { cdp, waitFor } = browser;
  // A cold Vite server can outlast the helper's own wait; the page keeps loading.
  await cdp('goto', PIN_ROUTE, '--new').catch((error: unknown) => console.warn(String(error)));
  await waitFor<boolean>(
    "return !!document.querySelector('.auth-card,#connection-form,.onboarding-connect,farm-app');",
    Boolean,
    'app shell',
  );
  for (const [key, value] of Object.entries(legacy))
    await cdp(
      'eval',
      PIN_ROUTE,
      `localStorage.setItem(${JSON.stringify(key)},${JSON.stringify(JSON.stringify(value))});return true;`,
    );
  await cdp('login', PIN_ROUTE);
  await cdp('goto', PIN_ROUTE).catch((error: unknown) => console.warn(String(error)));
  // The pinned shortcuts are in the sidebar, which is collapsed after each load. The What's-new card
  // may open over the button between two probes.
  const sidebar = `return document.querySelector("farm-app .fa-nav-toggle")?.title ?? '';`;
  const expandSidebar = async () => {
    await waitFor<string>(sidebar, Boolean, `${name}: signed in`);
    for (let tries = 0; (await browser.probe(sidebar)) === 'Expand sidebar'; tries += 1) {
      await browser.dismissNews();
      await cdp('click', PIN_ROUTE, 'farm-app .fa-nav-toggle').catch((error: unknown) => {
        if (tries >= 5) throw error;
      });
    }
  };
  const shows = async (labels: string[], absent: string[], label: string) => {
    await expandSidebar();
    return waitFor<string[]>(
      SHORTCUTS,
      (shown) =>
        labels.every((item) => shown.includes(item)) &&
        absent.every((item) => !shown.includes(item)),
      `${name}: ${label}`,
    );
  };
  return { ...browser, shows };
}

const slotPin = (slotId: string) => ({ slotId, createdAt, updatedAt: createdAt });
const ask = { id: 'custom-ship', label: 'Ship', prompt: 'Ship it.', contexts: ['copilot'] };

async function run(): Promise<void> {
  await startGateway();
  initServerGlobals();
  const operator = await connect(mine);
  const other = await connect(theirs);
  const heard: string[] = [];
  other.onEvent(({ event }: { event: string }) => {
    if (event.startsWith('operator.')) heard.push(event);
  });
  type Saved = { entries: Record<string, unknown>[] };
  const pins = async (client = operator) =>
    ((await client.call('operator.pins.get', {})) as Saved).entries;
  const ids = async (client = operator) =>
    (await pins(client)).map((pin) => pin.slotId ?? pin.nativeSessionId ?? pin.kind);

  const first = await openBrowser('first', '127.0.0.1', {
    'farmslot:pinned-slots:v1': [slotPin('proof-1'), slotPin('proof-2')],
    'farmslot.quickAsks.v1': { hiddenBuiltInIds: [], editedBuiltIns: {}, customPresets: [ask] },
  });
  await first.shows(['proof-1', 'proof-2'], [], 'its own pins');
  const until = async (check: () => Promise<boolean>, label: string) => {
    const deadline = Date.now() + 30_000;
    while (!(await check())) {
      assert.ok(Date.now() < deadline, label);
      await delay(100);
    }
  };
  await until(async () => (await ids()).length === 2, 'the pins reach the gateway');
  const asks = (await operator.call('operator.quickAsks.get', {})) as Saved;
  assert.deepEqual(asks.entries, [{ kind: 'custom', ...ask }]);
  results['hand-over'] = await ids();

  const second = await openBrowser('second', 'localhost', {
    'farmslot:pinned-slots:v1': [{ ...slotPin('proof-2'), label: 'Old label' }, slotPin('proof-3')],
  });
  await second.shows(['proof-1', 'proof-2', 'proof-3'], ['Old label'], 'both lists');
  await first.shows(['proof-1', 'proof-2', 'proof-3'], ['Old label'], 'the added pin');
  results.merge = await ids();

  // The second tab of the first browser stays on Settings.
  await first
    .cdp('goto', ASKS_ROUTE, '--new')
    .catch((error: unknown) => console.warn(String(error)));
  await second.dismissNews();
  // Both pages stamp the change themselves, so starting the CDP helper is not part of the time.
  const stamp = `window.addEventListener('farmslot-pinned-slots-changed',()=>{window.pinChangedAt??=Date.now()});return true;`;
  const changedAt = 'return window.pinChangedAt;';
  await Promise.all([first.probe(stamp), second.probe(stamp)]);
  await second.cdp('click', PIN_ROUTE, "workspace-pin >>> button[aria-pressed='true']");
  await first.shows(['proof-2', 'proof-3'], ['proof-1'], 'unpinned elsewhere');
  const elapsed = Number(await first.probe(changedAt)) - Number(await second.probe(changedAt));
  assert.ok(elapsed >= 0 && elapsed < 5_000, `the other browser follows at once: ${elapsed} ms`);
  const tab = (body: string) => first.cdp('eval', ASKS_ROUTE, `${walk}${body}`);
  await until(
    async () => !((await tab(SHORTCUTS)) as string[]).includes('proof-1'),
    'the second tab follows',
  );
  await first.shot('live-first');
  results.live = { pins: await ids(), otherBrowserMs: elapsed };

  await operator.call('operator.pins.set', {
    entries: [
      {
        kind: 'native',
        nativeSessionId: 'chat-1',
        executionNodeId: 'local',
        label: 'Phone chat',
        createdAt,
      },
    ],
  });
  await first.shows(['Phone chat'], [], 'the chat pin');
  await second.shows(['Phone chat'], [], 'the chat pin');
  await second.shot('session-second');
  results.session = await ids();

  const toggle = "[data-testid='cc-quick-ask-toggle-copilot-blocked']";
  await second.cdp('goto', ASKS_ROUTE).catch((error: unknown) => console.warn(String(error)));
  await until(
    async () =>
      (await second.cdp(
        'eval',
        ASKS_ROUTE,
        `${walk}return all.some(e=>e.matches(${JSON.stringify(toggle)}));`,
      )) === true,
    'Quick Asks settings open',
  );
  await second.cdp('click', ASKS_ROUTE, toggle);
  await until(
    async () =>
      (await tab(`return all.find(e=>e.matches(${JSON.stringify(toggle)}))?.checked;`)) === false,
    'the other browser hides the Quick Ask',
  );
  await first.cdp('screenshot', ASKS_ROUTE, path.join(output, 'quick-ask-first.png'));
  await second.cdp('goto', PIN_ROUTE).catch((error: unknown) => console.warn(String(error)));
  results['quick-ask'] = (
    (await operator.call('operator.quickAsks.get', {})) as Saved
  ).entries.length;

  assert.deepEqual(heard, [], "another admin's client hears nothing");
  assert.deepEqual(await pins(other), []);
  results.private = { events: heard.length };

  operator.close();
  other.close();
  await stopGateway();
  await first.dismissNews();
  await first.cdp('click', PIN_ROUTE, "workspace-pin >>> button[aria-pressed='false']");
  await first.shows(['proof-1'], [], 'the offline pin');
  await second.shows(['proof-2'], ['proof-1'], 'nothing while offline');
  await startGateway();
  await second.shows(['proof-1', 'proof-2', 'proof-3', 'Phone chat'], [], 'the offline pin');
  const again = await connect(mine);
  const merged = await ids(again);
  again.close();
  assert.deepEqual([...merged].sort(), ['chat-1', 'proof-1', 'proof-2', 'proof-3']);
  await second.shot('offline-second');
  results.offline = merged;

  const cli = async (...args: string[]) => {
    const { stdout } = await promisify(execFile)(
      process.execPath,
      [path.join(repo, 'packages/cli/bin/farmslot.mjs'), '--json', ...args],
      { env: process.env, encoding: 'utf8', timeout: 60_000 },
    );
    return JSON.parse(stdout) as unknown;
  };
  await cli('login', 'proof', '--token', mine);
  results.cli = await cli('--gateway', 'proof', 'pins');
  const listed = JSON.stringify(results.cli);
  for (const id of merged) assert.ok(listed.includes(String(id)), `the CLI lists ${String(id)}`);
}

let failure: unknown;
try {
  await run();
} catch (error) {
  failure = error;
} finally {
  for (const child of children) child.kill('SIGTERM');
  await stopGateway();
  resetServerGlobalsForTests();
  await Promise.all(
    children.map(async (child) => {
      const deadline = Date.now() + 10_000;
      while (child.exitCode === null && child.signalCode === null && Date.now() < deadline)
        await delay(50);
    }),
  );
  reaper.done();
  const error = failure === undefined ? undefined : String(failure);
  await writeFile(path.join(output, 'result.json'), JSON.stringify({ results, error }, null, 2));
  console.log(JSON.stringify({ results, error, output }, null, 2));
  if (failure === undefined) await rm(root, { recursive: true, force: true, maxRetries: 5 });
  else console.error(`kept ${root} for inspection`);
}
if (failure !== undefined) throw failure;
process.exit(0);
