// The `#sessions` workbench layers (ADR-080 A2), end to end: a private gateway, a local native
// host on the fixture runner, a node daemon with its own tmux server, and real pointer and key
// input in a browser at 1280x860 and 375x812. Never touches the operator gateway or tmux.
// Run: FARMSLOT_CDP_PORT=<port> node --import tsx apps/command-center/scripts/prove-sessions-workbench.mjs
// WORKBENCH_PROOF_OUTPUT keeps screenshots and results.
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import {
  closeSync,
  existsSync,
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
} from '../../../packages/agent-runtime/src/native/durability.test-support.ts';
import { GatewayClient } from '../../../packages/cli/src/gateway-client.ts';
import { CdpSession, CdpWebPage } from '../../../packages/recipe-runner/src/runtime/cdp.ts';
import { sandboxGatewayIdentity } from '../../../scripts/lib/test-gateway-identity-source.mts';

import { pointerGestureEvents } from './cdp-pointer.mjs';

const source = fileURLToPath(new URL('../../../', import.meta.url));
const port = Number(process.env.WORKBENCH_PROOF_GATEWAY_PORT ?? 8851);
const uiPort = Number(process.env.WORKBENCH_PROOF_UI_PORT ?? 5851);
const cdpPort = Number(process.env.FARMSLOT_CDP_PORT ?? 9323);
const url = `ws://127.0.0.1:${port}`;
const ui = `http://127.0.0.1:${uiPort}`;
// tmux refuses socket paths over 104 bytes, so this root stays short.
const temporary = realpathSync(mkdtempSync('/tmp/wbp-'));
const home = path.join(temporary, 'home');
const output = process.env.WORKBENCH_PROOF_OUTPUT ?? path.join(temporary, 'browser');
for (const dir of [home, output, path.join(temporary, 'pool'), path.join(temporary, 'tmux')])
  mkdirSync(dir, { recursive: true });
const fixture = setup();
const machine = hostname();
const started = Date.now();
const log = (step, detail = '') =>
  console.log(`[${((Date.now() - started) / 1000).toFixed(1)}s] ${step} ${detail}`.trimEnd());

// A shell started by a farm's gateway carries its settings, the run archive among them. None of
// them may reach this one, nor the app served from this process.
for (const name of Object.keys(process.env))
  if (/^(VITE_)?FARMSLOT_|^(TMUX|TMUX_PANE|GW_URL|GATEWAY_.*)$/.test(name))
    delete process.env[name];
const base = { ...process.env, TMUX_TMPDIR: path.join(temporary, 'tmux') };
const env = {
  ...base,
  FARMSLOT_HOME: home,
  FARMSLOT_POOL_DIR: path.join(temporary, 'pool'),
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

async function until(read, label, timeout = 30_000) {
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
async function stopChildren() {
  for (const child of children.reverse()) {
    if (child.exitCode !== null || child.signalCode) continue;
    const exited = new Promise((resolve) => child.once('exit', resolve));
    child.kill('SIGTERM');
    await Promise.race([exited, delay(15_000)]);
    if (child.exitCode === null && !child.signalCode) child.kill('SIGKILL');
  }
}
const tmux = (...args) => execFileSync('tmux', args, { env: base, encoding: 'utf8' });

async function startGateway() {
  const gateway = start('gateway', 'services/gateway/src/index.ts', env);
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
const inPage = (body) => `(()=>{${PAGE_HELPERS}${body}})()`;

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

function driver(page) {
  const state = () =>
    page.evaluate(
      inPage(`const banner=id('workbench-attention-banner');
        return {hash:location.hash,on:localStorage.getItem('farmslot:sessions-workbench'),title:text(id('workbench-inspector-title')),banner:text(banner),
          links:ids('workbench-tmux-link').map(text),
          task:text(id('workbench-chat-task')),checklist:text(id('workbench-pane-checklist')),
          ledger:text(id('workbench-pane-ac-ledger')),
          approve:id('native-approve')?.disabled===false,openRun:id('workbench-open-run')?.getAttribute('href'),
          tabs:all.filter(e=>e.getAttribute('role')==='tab'&&shown(e)).map(text),
          overflow:document.documentElement.scrollWidth-document.documentElement.clientWidth,
          clipped:all.filter(e=>shown(e)&&e.closest?.('.wb-inspector-head,.wb-card,section,form')
            &&e.getBoundingClientRect().right>innerWidth+1).map(e=>e.tagName+':'+text(e).slice(0,40))};`),
    );
  // A real pointer click on the element's first line box, once it has held still for 300 ms: the
  // header above keeps growing while a page loads, and a click on a moving button misses it.
  const click = async (find) => {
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
      await page.session.call('Input.dispatchMouseEvent', event);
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
      throw new Error(`${error.message}: ${JSON.stringify(await state())}`);
    });
  const shot = async (name) => {
    await capture(name);
    const { overflow, clipped } = await state();
    assert.deepEqual([overflow, clipped], [0, []], `${name} overflow`);
  };
  const tab = (pane) => click(`id('workbench-tab-${pane}')`);
  return { state, click, type, reach, shot, tab };
}

async function resize(page, width, height, mobile) {
  await page.session.call('Emulation.setDeviceMetricsOverride', {
    width,
    height,
    deviceScaleFactor: 1,
    mobile,
  });
}

/** A fresh page at `route`, with the workbench on. */
async function open({ page }, route) {
  await page.session.call('Page.navigate', { url: `${ui}/${route}` });
  let loaded = false;
  const unsubscribe = page.session.on('Page.loadEventFired', () => (loaded = true));
  await page.session.call('Page.reload');
  await until(() => loaded, 'page load', 60_000);
  unsubscribe();
  await until(() => page.evaluate("!!document.querySelector('.fa-main')"), 'shell', 60_000);
}

const decisions = () => {
  const file = path.join(fixture.cwd, 'decisions');
  return existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n') : [];
};

/** Passive chat -> Task layer, linked pane, and a live approval. */
async function chatLayers({ drive, chat, call, resume }, name) {
  const { click, type, reach, shot, tab } = drive;
  await reach((s) => s.title === 'workbench-proof' && s.tabs.length > 0, `${name} chat`);
  if (name === 'desktop') {
    await click("named('SUMMARY','Attach a checklist')");
    await type("all.find(e=>e.name==='checklist')", '- [ ] Reproduce\n- [ ] Fix\n');
    await type("all.find(e=>e.name==='criteria')", 'The total is right');
    await click("named('BUTTON','Attach checklist')");
    await reach((s) => s.tabs.includes('Checklist'), 'checklist tab');
    await tab('checklist');
    const waiting = await reach((s) => s.task.includes('attaches on next resume'), 'not bound yet');
    assert.match(waiting.checklist, /Checklist \(0\/2\)/);
    await shot('desktop-1-attaches-on-next-resume');

    await resume();
    await reach((s) => s.task.startsWith('attached'), 'bound after resume');
    const dir = path.join(fixture.cwd, '.farmslot/session-task', chat.id);
    for (const step of ['start', '1'])
      execFileSync(path.join(dir, 'mark'), [step], {
        cwd: fixture.cwd,
        env: { ...base, FARMSLOT_TASK_DIR: dir },
        stdio: 'pipe',
      });
    await call('native.session.send', { text: 'go on', commandId: crypto.randomUUID() });
    await reach((s) => s.checklist.includes('Checklist (1/2)'), 'marked step shows by itself');
    await shot('desktop-2-marked');
    await tab('ac-ledger');
    await reach((s) => s.ledger.includes('no verdict'), 'criteria wait for the engine');

    await tab('chat');
    await click("named('SUMMARY','Link a tmux pane')");
    await type("all.find(e=>e.name==='tmuxSession')", 'wb-metro');
    await type("all.find(e=>e.name==='label')", 'Metro');
    await click("named('BUTTON','Link pane')");
    await reach((s) => s.links[0]?.includes('live'), 'linked pane is live');
    await shot('desktop-3-linked-live');
    tmux('respawn-pane', '-k', '-t', 'wb-metro', 'true');
    await reach((s) => s.links[0]?.includes('dead'), 'ended pane shows dead');
  } else {
    await tab('chat');
    const shown = await reach((s) => s.links.length === 1, 'phone linked pane');
    assert.match(shown.links[0], /Metro dead/);
    await shot('phone-1-linked-dead');
    await tab('checklist');
    await reach((s) => s.checklist.includes('(1/2)'), 'phone checklist');
    await shot('phone-2-checklist');
  }

  const before = decisions().length;
  await call('native.session.send', { text: 'approval', commandId: crypto.randomUUID() });
  const asked = await reach((s) => s.approve, `${name} approval`);
  assert.match(asked.banner, /fixture tool/, 'the proposed action is shown');
  await shot(`${name}-4-approval`);
  await click(name === 'desktop' ? "id('native-approve')" : "id('native-deny')");
  await until(() => decisions().length === before + 1, 'answer reached the runner');
  await reach((s) => !s.approve && !s.banner, `${name} banner gone`);
  log(`${name} chat layers`, decisions().at(-1));
}

async function runAttention({ page, drive, runs, client }, name) {
  const { click, reach, shot } = drive;
  const visit = (id) => open({ page }, `#sessions?sel=${encodeURIComponent(`run:${id}`)}`);

  await visit(runs.gate);
  const gate = await reach((s) => s.banner.includes('Wrong app'), `${name} gate`);
  assert.equal(gate.openRun, `#run/${runs.gate}`);
  assert.match(gate.banner, /material to review/);
  await shot(`${name}-5-gate`);

  await visit(runs.quarantined);
  await reach((s) => s.banner.includes('is quarantined'), `${name} quarantine`);
  await shot(`${name}-6-quarantine`);
  if (name === 'desktop') {
    // No such device exists here, so a real cleanup cannot succeed and must not claim to.
    await click("id('workbench-retry-clean')");
    const still = await reach((s) => /Still waiting|Not answered/.test(s.banner), 'cleanup fails');
    log('quarantine answer', still.banner.slice(-160));
  }

  await visit(runs.decision);
  if (name === 'desktop') {
    await reach((s) => s.banner.includes('The worker stopped'), 'decision');
    await shot('desktop-7-decision');
    await click("id('workbench-decision-dismiss')");
    await reach((s) => !s.banner, 'decision answered');
    const { run } = await client.call('run.get', { runId: runs.decision });
    assert.equal(run.decisions[0].resolvedAction, 'dismiss');
  } else await reach((s) => s.title !== '' && !s.banner, 'answered decision stays answered');
  log(`${name} run attention`);
}

async function main() {
  sandboxGatewayIdentity(home, url, machine);
  const seeded = path.join(temporary, 'seed.json');
  execFileSync(
    process.execPath,
    ['--import', 'tsx', 'apps/command-center/scripts/sessions-workbench-proof-fixture.mts', seeded],
    { cwd: source, env: { ...env, NODE_TEST_CONTEXT: '' }, stdio: 'inherit' },
  );
  const runs = JSON.parse(readFileSync(seeded, 'utf8'));
  // The pool names this machine with an enabled slot, as on any farm: local chats and the machine's
  // tmux inventory share its id, and panes are only read on machines that have slots.
  const slot = { id: 'proof-1', enabled: true, mode: 'manual', session: 'proof-1' };
  const repo = path.join(temporary, 'slot');
  mkdirSync(repo);
  writeFileSync(
    path.join(temporary, 'pool', 'proof.json'),
    JSON.stringify({ machine, host: 'localhost', slots: [{ ...slot, repo }] }),
  );
  tmux('new-session', '-d', '-s', 'wb-metro', 'sleep 600');
  tmux('set-option', '-t', 'wb-metro', 'remain-on-exit', 'on');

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
  startNode();
  log('gateway and UI up');
  let client;
  let browser;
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
    const named = { name: 'workbench-proof' };
    const { session: chat } = await until(() => create(named), 'native host', 90_000);
    const call = (method, params) =>
      client.call(method, { sessionId: chat.id, executionNodeId: 'local', ...params });
    const resume = async () => {
      await call('native.session.close', {});
      const { session } = await create({ resumeSessionId: chat.nativeSessionId });
      assert.equal(session.id, chat.id);
      assert.notEqual(session.generation, chat.generation);
    };

    browser = await openBrowser();
    const { page, errors } = browser;
    const drive = driver(page);
    await page.waitForSelector('.auth-secret', { timeoutMs: 60_000 });
    await page.setInput('.auth-secret', token);
    await page.click('.auth-submit');
    await until(() => page.evaluate("!!document.querySelector('.fa-main')"), 'authenticated UI');
    // A new browser profile gets the What's New notice once, over the whole page.
    await drive.click("named('BUTTON','Got it')");
    const key = `native:local/${chat.id}`;
    for (const [name, width, height, mobile] of [
      ['desktop', 1280, 860, false],
      ['phone', 375, 812, true],
    ]) {
      await resize(page, width, height, mobile);
      await open({ page }, `#sessions?sel=${encodeURIComponent(key)}`);
      if (name === 'desktop') await drive.click("id('sessions-workbench-enable-btn')");
      await chatLayers({ drive, chat, call, resume }, name);
      await runAttention({ page, drive, runs, client }, name);
    }
    writeFileSync(path.join(output, 'results.json'), JSON.stringify({ errors }, null, 2));
    assert.deepEqual(errors, [], 'no console or page errors');
  } finally {
    await browser?.close();
    client?.close?.();
    await vite.close();
  }
}

try {
  await main();
  log('PASS', output);
} finally {
  try {
    await stopChildren();
  } finally {
    spawnSync('tmux', ['kill-server'], { env: base });
    // The fixture runner runs from its own directory, outside the state root the stack stop scans.
    spawnSync('pkill', ['-f', fixture.cwd]);
    spawnSync('pkill', ['-f', path.join(temporary, 'node-native')]);
    await stopNativeStack(fixture);
    if (!process.env.WORKBENCH_PROOF_OUTPUT) rmSync(temporary, { recursive: true, force: true });
  }
}
