// Session watches, end to end: a private gateway process, a local native host on the fixture
// runner, and the real `farmslot` CLI. Never touches the operator gateway, runs, or home.
// Run: node --import tsx apps/command-center/scripts/prove-session-watches.mjs [--keep]
// --keep leaves the gateway up with a running turn, a queued message and active watches, and
// serves the Command Center UI for the browser proof; Ctrl-C tears everything down.
import assert from 'node:assert/strict';
import { execFile, spawn, spawnSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import {
  setup,
  stopNativeStack,
} from '../../../packages/agent-runtime/src/native/durability.test-support.ts';
import { GatewayClient } from '../../../packages/cli/src/gateway-client.ts';
import { sandboxGatewayIdentity } from '../../../scripts/lib/test-gateway-identity-source.mts';

const source = fileURLToPath(new URL('../../../', import.meta.url));
const keep = process.argv.includes('--keep');
const port = Number(process.env.WATCH_PROOF_GATEWAY_PORT ?? 8848);
const uiPort = Number(process.env.WATCH_PROOF_UI_PORT ?? 5298);
const url = `ws://127.0.0.1:${port}`;
const temporary = realpathSync(mkdtempSync(path.join(tmpdir(), 'session-watches-proof-')));
const home = path.join(temporary, 'home');
const runsDir = path.join(temporary, 'runs');
mkdirSync(home, { recursive: true });
const fixture = setup({ manualTurns: true });
const started = Date.now();
const log = (step, detail = '') =>
  console.log(
    `[${((Date.now() - started) / 1000).toFixed(1)}s] ${step}${detail ? ` ${detail}` : ''}`,
  );

const env = {
  ...process.env,
  FARMSLOT_HOME: home,
  FARMSLOT_RUNS_DIR: runsDir,
  FARMSLOT_NATIVE_STATE_DIR: fixture.root,
  FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID: 'test-automation',
  FARMSLOT_DISABLE_ORCHESTRATION: '1',
  FARMSLOT_DISABLE_RUN_ENGINE_START: '1',
  FARMSLOT_GATEWAY_PROFILE: 'proof',
  GATEWAY_HOST: '127.0.0.1',
  GATEWAY_PORT: String(port),
  NODE_TEST_CONTEXT: '',
};
delete env.FARMSLOT_GATEWAY;
delete env.GW_URL;
delete env.FARMSLOT_URL;

const until = async (read, label, timeout = 60_000) => {
  const deadline = Date.now() + timeout;
  for (;;) {
    const value = await read();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`Timed out: ${label}`);
    await delay(100);
  }
};
const inputs = () => {
  try {
    return readFileSync(path.join(fixture.cwd, 'inputs'), 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return '';
    throw error;
  }
};

let gateway;
async function startGateway(label) {
  const out = path.join(temporary, `gateway-${label}.log`);
  const { openSync, closeSync } = await import('node:fs');
  const fd = openSync(out, 'w');
  gateway = spawn(process.execPath, ['--import', 'tsx', 'services/gateway/src/index.ts'], {
    cwd: source,
    env: { ...env, TSX_TSCONFIG_PATH: path.join(source, 'services/gateway/tsconfig.json') },
    stdio: ['ignore', fd, fd],
  });
  closeSync(fd);
  await until(
    async () => {
      assert.equal(gateway.exitCode, null, `gateway exited, see ${out}`);
      try {
        return (await fetch(`http://127.0.0.1:${port}/health`)).ok;
      } catch (error) {
        if (!(error instanceof TypeError)) throw error;
        return false;
      }
    },
    'gateway health',
    180_000,
  );
  log('gateway up', label);
}
async function stopGateway() {
  if (!gateway || gateway.exitCode !== null) return;
  const exited = new Promise((resolve) => gateway.once('exit', resolve));
  gateway.kill('SIGTERM');
  await Promise.race([exited, delay(15_000)]);
  if (gateway.exitCode === null) gateway.kill('SIGKILL');
}

const run = promisify(execFile);
/** The real CLI binary entry, in JSON mode, against the private gateway profile. */
async function cli(...args) {
  const { stdout } = await run(
    process.execPath,
    ['--import', 'tsx', 'packages/cli/src/entry.ts', '--json', '--gateway', 'proof', ...args],
    {
      cwd: source,
      env: { ...env, TSX_TSCONFIG_PATH: path.join(source, 'packages/cli/tsconfig.json') },
      maxBuffer: 8 * 1024 * 1024,
    },
  );
  const parsed = JSON.parse(stdout);
  assert.equal(parsed.status, 'ok', stdout);
  return parsed.data;
}

let client;
async function connect() {
  const token = JSON.parse(readFileSync(path.join(home, 'gateways.json'), 'utf8')).gateways.proof
    .secret;
  client = await new GatewayClient({ url, credential: { token }, timeout: 60_000 }).connect();
  return token;
}
const read = (sessionId) =>
  client.call('native.session.read', { sessionId, executionNodeId: 'local', limit: 50 });
const idle = (sessionId) =>
  until(async () => (await read(sessionId)).session.state === 'idle', `session ${sessionId} idle`);

async function seedRun() {
  const out = path.join(temporary, 'seed.json');
  await run(
    process.execPath,
    [
      '--import',
      'tsx',
      '-e',
      `const s = await import(${JSON.stringify(path.join(source, 'services/gateway/src/runs/store.ts'))});
       const r = s.createRun({ flowType: 'dev', project: 'watch-proof', ticketOrPr: 'WATCH-PROOF-1' });
       await s.persistRunNow(s.getRun(r.id), 'session watch proof seed');
       (await import('node:fs')).writeFileSync(${JSON.stringify(out)}, JSON.stringify({ id: r.id }));
       process.exit(0);`,
    ],
    {
      cwd: source,
      env: { ...env, TSX_TSCONFIG_PATH: path.join(source, 'services/gateway/tsconfig.json') },
    },
  );
  return JSON.parse(readFileSync(out, 'utf8')).id;
}

async function main() {
  sandboxGatewayIdentity(home, url, hostname());
  const runId = await seedRun();
  log('seeded run', runId);
  await startGateway('first');
  await connect();
  const { session } = await client.call('native.session.create', {
    runner: 'codex',
    cwd: fixture.cwd,
    name: 'watch-proof',
  });
  await idle(session.id);
  log('session idle', session.id);

  // 1. --after 2s wakes the idle session through its queue.
  const timer = await cli('chat', 'watch', session.id, '--after', '2s', '--label', 'canary-timer');
  assert.equal(timer.created, true);
  log('timer watch', timer.watch.id);
  await until(() => inputs().includes('[watch:timer] canary-timer: timer elapsed'), 'timer wake');
  log('timer wake delivered', JSON.stringify(inputs().trim().split('\n').at(-1)));
  await fixture.completeTurn();
  await idle(session.id);

  // 2. --run wakes the session when the run reaches a terminal state.
  const runWatch = await cli('chat', 'watch', session.id, '--run', runId, '--prompt', 'Check it.');
  log('run watch', runWatch.watch.id);
  await delay(500);
  assert.ok(!inputs().includes('[watch:run]'), 'run watch must not fire before the transition');
  await client.call('run.cancel', { runId, reason: 'session watch proof' });
  await until(() => inputs().includes(`[watch:run] run ${runId} reached cancelled`), 'run wake');
  log('run wake delivered', JSON.stringify(inputs().trim().split('\n').at(-1)));
  await fixture.completeTurn();
  await idle(session.id);

  // 3. unwatch cancels; it never fires.
  const later = await cli('chat', 'watch', session.id, '--after', '1h', '--label', 'never');
  const cancelled = await cli('chat', 'unwatch', later.watch.id);
  assert.equal(cancelled.watch.state, 'cancelled');
  log('unwatch', `${later.watch.id} -> ${cancelled.watch.state}`);

  // 4. Restart persistence: a pending timer survives a gateway restart and fires after it.
  const durable = await cli('chat', 'watch', session.id, '--after', '45s', '--label', 'durable');
  client.close?.();
  await stopGateway();
  log('gateway stopped with pending watch', durable.watch.id);
  await startGateway('second');
  await connect();
  const listed = await cli('chat', 'watches', session.id);
  assert.ok(
    listed.watches.some((w) => w.id === durable.watch.id),
    'watch persisted',
  );
  log('watch listed after restart', durable.watch.id);
  await until(
    () => inputs().includes('[watch:timer] durable: timer elapsed'),
    'durable wake',
    90_000,
  );
  log('durable wake delivered after restart');
  await fixture.completeTurn();
  await idle(session.id);
  const all = await cli('chat', 'watches', session.id, '--all');
  const states = Object.fromEntries(all.watches.map((w) => [w.label ?? w.spec.kind, w.state]));
  log('final watch states', JSON.stringify(states));
  const wakes = inputs()
    .split('\n')
    .filter((line) => line.startsWith('[watch:'));
  assert.equal(wakes.length, 3, `exactly three wakes: ${JSON.stringify(wakes)}`);

  if (keep) await holdForBrowser(session.id);
}

async function holdForBrowser(sessionId) {
  // A running turn with its tool in flight, one queued follow-up, and two active watches.
  await client.call('native.session.send', {
    sessionId,
    executionNodeId: 'local',
    commandId: crypto.randomUUID(),
    text: 'long running proof turn',
  });
  await until(async () => (await read(sessionId)).session.state === 'running', 'running turn');
  await client.call('native.session.send', {
    sessionId,
    executionNodeId: 'local',
    commandId: crypto.randomUUID(),
    text: 'queued follow-up while the tool runs',
  });
  await cli('chat', 'watch', sessionId, '--after', '2h', '--label', 'recheck CI later');
  await cli(
    'chat',
    'watch',
    sessionId,
    '--every',
    '30m',
    '--max-ticks',
    '4',
    '--label',
    'hourly pulse',
  );
  const { createServer } = await import('vite');
  process.env.FARMSLOT_DEV_UI_HMR = '0';
  process.env.GATEWAY_PORT = String(port);
  const vite = await createServer({
    configFile: path.join(source, 'apps/command-center/ui/vite.config.ts'),
    cacheDir: path.join(temporary, 'vite-cache'),
    logLevel: 'error',
    define: { 'import.meta.env.VITE_FARMSLOT_DEV_GATEWAY_PORT': JSON.stringify('') },
    server: { host: '127.0.0.1', port: uiPort, strictPort: true, hmr: false },
  });
  await vite.listen();
  try {
    const token = await connect();
    if (process.env.FARMSLOT_CDP_PORT) await browserProof(sessionId, token, vite);
    else {
      log('holding for a browser', `http://127.0.0.1:${uiPort}/ (Ctrl-C to stop)`);
      await new Promise((resolve) => process.once('SIGINT', resolve));
    }
  } finally {
    await vite.close();
  }
}

const walk =
  "const walk=r=>[...r.querySelectorAll('*')].flatMap(e=>e.shadowRoot?[e,...walk(e.shadowRoot)]:[e]);const all=walk(document);const q=id=>all.filter(e=>e.dataset?.testid===id);";

/** Real clicks in Agent Chrome at desktop and phone sizes: pill opens the lazy drawer, Cancel watch works. */
async function browserProof(sessionId, token, vite) {
  const drawerFile = path.join(
    source,
    'apps/command-center/ui/src/components/chat/native-session-activity-drawer.ts',
  );
  const drawerRequested = () =>
    Boolean(vite.moduleGraph.getModuleById(drawerFile)?.transformResult);
  const { CdpSession, CdpWebPage } =
    await import('../../../packages/recipe-runner/src/runtime/cdp.ts');
  const cdpPort = Number(process.env.FARMSLOT_CDP_PORT);
  const output = process.env.WATCH_PROOF_OUTPUT ?? path.join(temporary, 'browser');
  mkdirSync(output, { recursive: true });
  const version = await (await fetch(`http://127.0.0.1:${cdpPort}/json/version`)).json();
  const browser = await CdpSession.connect(version.webSocketDebuggerUrl);
  const { browserContextId } = await browser.call('Target.createBrowserContext');
  const { targetId } = await browser.call('Target.createTarget', {
    url: `http://127.0.0.1:${uiPort}/#fleet`,
    browserContextId,
  });
  const targets = await (await fetch(`http://127.0.0.1:${cdpPort}/json/list`)).json();
  const page = await CdpWebPage.connectToTarget(targets.find((t) => t.id === targetId));
  const errors = [];
  await page.session.call('Runtime.enable');
  page.session.on('Runtime.exceptionThrown', (e) => errors.push(e.exceptionDetails?.text));
  page.session.on('Runtime.consoleAPICalled', (e) => {
    // Vite's dev HMR socket is disabled for the proof server; its reconnect notice is not the app.
    if (e.type === 'error' && !String(e.args?.[0]?.value ?? '').startsWith('[vite]'))
      errors.push(e.args?.map((a) => a.value ?? a.description).join(' '));
  });
  const shot = async (name) => {
    const { data } = await page.session.call('Page.captureScreenshot', { format: 'png' });
    writeFileSync(path.join(output, `${name}.png`), Buffer.from(data, 'base64'));
  };
  const probe = () =>
    page.evaluate(`(()=>{${walk}
      const drawer=q('native-session-activity-drawer')[0];
      const pill=q('native-session-liveness')[0];
      return {pill:pill?.textContent.replace(/\\s+/g,' ').trim(),
        expanded:(pill?.closest('[aria-expanded]')??pill)?.getAttribute('aria-expanded'),
        drawer:Boolean(drawer),
        tools:q('native-activity-tool').map(e=>e.textContent.replace(/\\s+/g,' ').trim().slice(0,160)),
        queued:q('native-activity-queued').length,
        watches:q('native-activity-watch').map(e=>e.textContent.replace(/\\s+/g,' ').trim().slice(0,120)),
        overflow:document.documentElement.scrollWidth-document.documentElement.clientWidth,
        drawerOverflow:drawer?Math.max(0,drawer.getBoundingClientRect().right-innerWidth,-drawer.getBoundingClientRect().left):0};})()`);
  await page.waitForSelector('.auth-secret', { timeoutMs: 60_000 });
  await page.setInput('.auth-secret', token);
  await page.click('.auth-submit');
  await until(() => page.evaluate("!!document.querySelector('.fa-main')"), 'authenticated UI');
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
    await page.navigate(
      `http://127.0.0.1:${uiPort}/#native?sessionId=${sessionId}&executionNodeId=local`,
    );
    await until(async () => (await probe()).pill?.includes('active'), `${name} activity pill`);
    const before = drawerRequested();
    if (
      await page.evaluate(
        `(()=>{${walk}return all.some(e=>e.tagName==='BUTTON'&&e.textContent.trim()==='Got it');})()`,
      )
    )
      await page.clickText('Got it');
    await page.click('[data-testid="native-session-liveness"]');
    await until(
      async () => (await probe()).drawer && (await probe()).tools.length > 0,
      `${name} drawer`,
    );
    const opened = await probe();
    const lazy = drawerRequested();
    await shot(`${name}-drawer`);
    results[name] = { lazyBeforeOpen: before, lazyAfterOpen: lazy, opened };
    log(`${name} drawer`, JSON.stringify(results[name]));
    assert.equal(opened.queued, 1, 'queued follow-up shown');
    assert.equal(opened.watches.length >= 1, true, 'watch shown');
    assert.ok(opened.tools[0].includes('fixture tool'), 'active command shown');
    assert.equal(opened.overflow, 0, `${name} page overflow`);
    assert.equal(opened.drawerOverflow, 0, `${name} drawer overflow`);
    if (name === 'desktop')
      assert.deepEqual([before, lazy], [false, true], 'drawer module loads only on first open');
    if (name === 'desktop') {
      const count = opened.watches.length;
      await page.click('[data-testid="native-activity-cancel-watch"]');
      await until(async () => (await probe()).watches.length === count - 1, 'watch cancelled live');
      const listed = await client.call('native.session.watch.list', {
        sessionId,
        executionNodeId: 'local',
      });
      assert.equal(listed.watches.length, count - 1, 'gateway agrees the watch is gone');
      await shot('desktop-after-cancel');
      // The owner-scoped change notice refreshes the open drawer; no reload, no polling.
      await cli('chat', 'watch', sessionId, '--after', '3h', '--label', 'pushed from the CLI');
      await until(
        async () => (await probe()).watches.some((w) => w.includes('pushed from the CLI')),
        'watch created elsewhere appears live',
      );
      log('push refresh', 'CLI-created watch appeared in the open drawer');
      log('cancel watch', `${count} -> ${count - 1} (gateway ${listed.watches.length})`);
    }
    await page.session.call('Input.dispatchKeyEvent', {
      type: 'keyDown',
      key: 'Escape',
      code: 'Escape',
      windowsVirtualKeyCode: 27,
    });
    await page.session.call('Input.dispatchKeyEvent', {
      type: 'keyUp',
      key: 'Escape',
      code: 'Escape',
      windowsVirtualKeyCode: 27,
    });
    await until(async () => !(await probe()).drawer, `${name} drawer closes on Escape`);
  }
  results.errors = errors;
  writeFileSync(path.join(output, 'browser-proof.json'), JSON.stringify(results, null, 2));
  assert.deepEqual(errors, [], 'no console or page errors');
  await browser.call('Target.disposeBrowserContext', { browserContextId });
  page.session.close();
  browser.close();
  log('browser proof', output);
}

try {
  await main();
  log('PASS');
} finally {
  try {
    client?.close?.();
    await stopGateway();
    // Keep the native host log only when artifacts are retained.
    const hostLog = path.join(fixture.root, 'host.log');
    if (keep && existsSync(hostLog)) copyFileSync(hostLog, path.join(temporary, 'host.log'));
  } finally {
    // Process teardown runs even when stopping the gateway or copying the log failed. The fixture
    // runner runs from its own directory, outside the native state root the stack stop scans.
    spawnSync('pkill', ['-f', fixture.cwd]);
    await stopNativeStack(fixture);
    if (!keep) rmSync(temporary, { recursive: true, force: true });
  }
}
