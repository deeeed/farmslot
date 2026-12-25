// Sessions state pills, pinned child lanes, chat draft attachments, and Gateway Doctor, end to end: a private
// gateway serving the built UI, native sessions on the fixture runner, and real input in headless
// Chrome at desktop and phone sizes. Never touches the operator gateway, runs, or home.
// Needs a current build: yarn --cwd apps/command-center/ui build
// Run: FARMSLOT_CDP_PORT=<port> node --import tsx apps/command-center/scripts/prove-cc-quick-ux.mjs
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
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
import { DOCTOR_SECTION_DEFINITIONS } from '../../../services/gateway/src/methods/gateway-doctor-sections.ts';

const source = fileURLToPath(new URL('../../../', import.meta.url));
const cdpPort = Number(process.env.FARMSLOT_CDP_PORT ?? 9323);
const port = Number(process.env.QUICK_UX_GATEWAY_PORT ?? 8850);
const ui = `http://127.0.0.1:${port}`;
const temporary = realpathSync(mkdtempSync(path.join(tmpdir(), 'quick-ux-proof-')));
const output = process.env.QUICK_UX_OUTPUT ?? path.join(tmpdir(), 'quick-ux-proof-output');
const home = path.join(temporary, 'home');
mkdirSync(home, { recursive: true });
mkdirSync(output, { recursive: true });
const fixture = setup({ manualTurns: true });
const started = Date.now();
const log = (step, detail = '') =>
  console.log(`[${((Date.now() - started) / 1000).toFixed(1)}s] ${step} ${detail}`.trimEnd());

const until = async (read, label, timeout = 30_000) => {
  const deadline = Date.now() + timeout;
  for (;;) {
    const value = await read();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`Timed out: ${label}`);
    await delay(100);
  }
};

/** Slots with real Git checkouts, so the Doctor Workspace section has indexes to inspect. */
function seedSlots() {
  const write = (file, value) => {
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify(value));
  };
  write(path.join(temporary, 'projects/proof/project.json'), { name: 'proof' });
  const git = (...args) => {
    const { status, stderr } = spawnSync('git', args, { encoding: 'utf8' });
    assert.equal(status, 0, stderr);
  };
  const slots = Array.from({ length: 3 }, (_, i) => ({
    id: `proof-${i + 1}`,
    repo: path.join(temporary, 'slots', `proof-${i + 1}`),
    session: `proof-${i + 1}`,
  }));
  for (const { repo } of slots) {
    git('init', '-q', '-b', 'main', repo);
    writeFileSync(path.join(repo, 'file'), repo);
    git('-C', repo, 'add', '.');
  }
  write(path.join(temporary, 'pool/proof.json'), {
    machine: hostname().replace(/\.local$/, ''),
    host: 'localhost',
    os: 'darwin',
    project: 'proof',
    platform: 'cli',
    slots,
  });
}

let gateway;
let client;
async function startGateway() {
  const env = {
    ...process.env,
    FARMSLOT_HOME: home,
    FARMSLOT_RUNS_DIR: path.join(temporary, 'runs'),
    FARMSLOT_POOL_DIR: path.join(temporary, 'pool'),
    FARMSLOT_PROJECTS_DIR: path.join(temporary, 'projects'),
    FARMSLOT_NATIVE_STATE_DIR: fixture.root,
    FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID: 'test-automation',
    FARMSLOT_DISABLE_ORCHESTRATION: '1',
    FARMSLOT_DISABLE_RUN_ENGINE_START: '1',
    GATEWAY_HOST: '127.0.0.1',
    GATEWAY_PORT: String(port),
    NODE_TEST_CONTEXT: '',
    TSX_TSCONFIG_PATH: path.join(source, 'services/gateway/tsconfig.json'),
  };
  for (const name of ['FARMSLOT_GATEWAY', 'GW_URL', 'FARMSLOT_URL']) delete env[name];
  const url = `ws://127.0.0.1:${port}`;
  sandboxGatewayIdentity(home, url, hostname());
  const gatewayLog = path.join(output, 'gateway.log');
  const fd = openSync(gatewayLog, 'w');
  gateway = spawn(process.execPath, ['--import', 'tsx', 'services/gateway/src/index.ts'], {
    cwd: source,
    env,
    stdio: ['ignore', fd, fd],
  });
  closeSync(fd);
  await until(
    async () => {
      assert.equal(gateway.exitCode, null, `gateway exited, see ${gatewayLog}`);
      try {
        return (await fetch(`http://127.0.0.1:${port}/health`)).ok;
      } catch (error) {
        if (!(error instanceof TypeError)) throw error;
        return false;
      }
    },
    'gateway health',
    120_000,
  );
  const token = JSON.parse(readFileSync(path.join(home, 'gateways.json'), 'utf8')).gateways.proof
    .secret;
  client = await new GatewayClient({ url, credential: { token }, timeout: 60_000 }).connect();
  return token;
}

const stateOf = async (id) =>
  (await client.call('native.session.read', { sessionId: id, executionNodeId: 'local', limit: 1 }))
    .session.state;

/** One lead and five lanes; names run against the wanted order so a name sort cannot pass. */
async function seedSessions() {
  const create = async (name, parent, text, state = 'idle', laneLabel = name, rename = '') => {
    const { session } = await until(
      () =>
        client
          .call('native.session.create', {
            runner: 'codex',
            cwd: fixture.cwd,
            name,
            approvalMode: 'ask',
            ...(parent ? { hierarchy: { parentSessionId: parent, laneLabel } } : {}),
          })
          .catch((error) => {
            // A busy machine can miss the host's start window; nothing was created, so ask again.
            if (/^NATIVE_(HOST|SOURCE)_UNAVAILABLE$/.test(error.code)) return null;
            throw error;
          }),
      `${name} created`,
      180_000,
    );
    await until(async () => (await stateOf(session.id)) === 'idle', `${name} idle`);
    if (rename)
      await client.call('native.session.rename', {
        sessionId: session.id,
        executionNodeId: 'local',
        name: rename,
      });
    if (text) {
      await client.call('native.session.send', {
        sessionId: session.id,
        executionNodeId: 'local',
        commandId: crypto.randomUUID(),
        text,
      });
    } else if (state === 'closed') {
      await client.call('native.session.close', {
        sessionId: session.id,
        executionNodeId: 'local',
      });
    }
    await until(async () => (await stateOf(session.id)) === state, `${name} ${state}`);
    return session.id;
  };
  const lead = await create('proof-lead');
  await create('a-closed', lead, '', 'closed', 'Lane 216');
  await create('b-closed', lead, '', 'closed', 'Lane 244: Reply to message');
  await create('c-idle', lead, '', 'idle', 'Lane 248');
  await create('before', lead, 'long turn', 'running', 'Lane 245: Old words', 'd-running');
  await create('e-waiting', lead, 'approval', 'waiting');
  return lead;
}

const dom = `const walk=r=>[...r.querySelectorAll('*')].flatMap(e=>e.shadowRoot?[e,...walk(e.shadowRoot)]:[e]);
  const all=walk(document);const q=id=>all.filter(e=>e.dataset?.testid===id);
  const text=e=>e?.textContent.replace(/\\s+/g,' ').trim();`;

async function openPage() {
  const version = await (await fetch(`http://127.0.0.1:${cdpPort}/json/version`)).json();
  const browser = await CdpSession.connect(version.webSocketDebuggerUrl);
  const { browserContextId } = await browser.call('Target.createBrowserContext');
  const { targetId } = await browser.call('Target.createTarget', {
    url: `${ui}/#fleet`,
    browserContextId,
  });
  const targets = await (await fetch(`http://127.0.0.1:${cdpPort}/json/list`)).json();
  const page = await CdpWebPage.connectToTarget(targets.find((t) => t.id === targetId));
  const errors = [];
  await page.session.call('Runtime.enable');
  await page.session.call('DOM.enable');
  page.session.on('Runtime.exceptionThrown', (e) => errors.push(e.exceptionDetails?.text));
  page.session.on('Runtime.consoleAPICalled', (e) => {
    if (e.type === 'error') errors.push(e.args?.map((a) => a.value ?? a.description).join(' '));
  });
  const close = async () => {
    await browser.call('Target.disposeBrowserContext', { browserContextId });
    page.session.close();
    browser.close();
  };
  return { page, errors, close };
}

async function browserProof(token, lead) {
  const opened = await openPage();
  try {
    await proveViews(opened, token, lead);
  } catch (error) {
    const { data } = await opened.page.session.call('Page.captureScreenshot', { format: 'png' });
    writeFileSync(path.join(output, 'failure.png'), Buffer.from(data, 'base64'));
    throw error;
  } finally {
    await opened.close();
  }
}

async function proveDoctor({ page, read, capture }, name) {
  const sections = () =>
    read(`const doctor=all.find(e=>e.tagName==='GATEWAY-DOCTOR');
      return [...(doctor?.shadowRoot.querySelectorAll('section.section')??[])].map(e=>
        [text(e.querySelector('.section-title > span')),
         text(e.querySelector('.section-actions > span'))].join(': '));`);
  const status = /: (ok|warn|fail)$/;
  const settle = async (label) => {
    const rows = await until(
      async () => {
        const current = await sections();
        return current.length > 0 && current.every((row) => status.test(row)) && current;
      },
      `${name} ${label} (every section ok, warn or fail)`,
      30_000,
    );
    // Read from the gateway source, not its RPC, so a section lost on the way to the UI still fails.
    assert.deepEqual(
      rows.map((row) => row.replace(status, '')),
      DOCTOR_SECTION_DEFINITIONS.map((section) => section.label),
      `${name} ${label}: one row per gateway section`,
    );
    return rows;
  };
  await page.navigate(`${ui}/#doctor`);
  await settle('doctor settled');
  // Counted on every render from the click on. A refresh can finish between two frames on a busy
  // machine, so sampling frames would miss it.
  await page.evaluate(`(()=>{${dom}const doctor=all.find(e=>e.tagName==='GATEWAY-DOCTOR');
    const seen=window.__doctorSeen={running:0,pendingWhileRunning:0,renders:0};
    new MutationObserver(()=>{const count=kind=>Number(text([...doctor.shadowRoot
      .querySelectorAll('.summary .pill')].find(e=>text(e).endsWith(kind))).split(' ')[0]);
      const running=count('running');seen.renders++;seen.running=Math.max(seen.running,running);
      if(running)seen.pendingWhileRunning=Math.max(seen.pendingWhileRunning,count('pending'));
    }).observe(doctor.shadowRoot,{subtree:true,childList:true,characterData:true});})()`);
  const before = Date.now();
  await page.clickText('Refresh all');
  await until(() => page.evaluate('window.__doctorSeen.running>0'), `${name} doctor refreshing`);
  const rows = await settle('doctor refreshed');
  const ms = Date.now() - before;
  const seen = await page.evaluate('window.__doctorSeen');
  assert.ok(seen.running > 1, 'sections run together');
  assert.equal(seen.pendingWhileRunning, 0, 'no section waits behind another');
  const stores = await read(`const doctor=all.find(e=>e.tagName==='GATEWAY-DOCTOR');
    return text([...doctor.shadowRoot.querySelectorAll('.check')]
      .find(e=>text(e).includes('Slot Git object stores')));`);
  assert.match(stores, /found in 3 slot\(s\)/);
  await capture('doctor');
  // The panel scrolls on its own, so the page width alone would hide a sideways scroll inside it.
  const panel = await read(`const doctor=all.find(e=>e.tagName==='GATEWAY-DOCTOR');
    const details=[...doctor.shadowRoot.querySelectorAll('.detail')].map(e=>e.clientWidth);
    return {overflow:doctor.scrollWidth-doctor.clientWidth,detailWidth:Math.min(...details)};`);
  assert.equal(panel.overflow, 0, `${name} doctor panel horizontal overflow`);
  assert.ok(panel.detailWidth > 200, `${name} doctor details readable (${panel.detailWidth}px)`);
  return { rows, ms, seen, stores, panel };
}

async function proveViews({ page, errors }, token, lead) {
  const read = (body) => page.evaluate(`(()=>{${dom}${body}})()`);
  const click = (id) => page.click(`[data-testid="${id}"]`);
  const image = path.join(temporary, 'draft-shot.png');
  const { data: pixels } = await page.session.call('Page.captureScreenshot', { format: 'png' });
  writeFileSync(image, Buffer.from(pixels, 'base64'));

  await page.waitForSelector('.auth-secret', { timeoutMs: 60_000 });
  await page.setInput('.auth-secret', token);
  await page.click('.auth-submit');
  await until(() => page.evaluate("!!document.querySelector('.fa-main')"), 'authenticated UI');
  const results = {};
  const dismissTips = async () => {
    if (await read("return all.some(e=>e.tagName==='BUTTON'&&text(e)==='Got it');"))
      await page.clickText('Got it');
  };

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
    const result = (results[name] = { overflow: {} });
    const capture = async (step) => {
      const { data } = await page.session.call('Page.captureScreenshot', { format: 'png' });
      writeFileSync(path.join(output, `${name}-${step}.png`), Buffer.from(data, 'base64'));
      result.overflow[step] = await read(
        'return document.documentElement.scrollWidth-document.documentElement.clientWidth;',
      );
    };
    const chat = `${ui}/#native?sessionId=${lead}&executionNodeId=local`;

    // (a) Each pill is one click and lists only sessions in that state.
    await page.navigate(`${ui}/#sessions`);
    await until(() => read("return q('sessions-chip-idle').length===1;"), `${name} state pills`);
    await dismissTips();
    const listed = () =>
      read(`const drawer=q('sessions-catalog-drawer')[0];
        return ['proof-lead','c-idle','d-running','e-waiting','a-closed']
          .filter(n=>text(drawer)?.includes(n));`);
    for (const [pill, expected] of [
      ['running', ['d-running']],
      ['active', ['d-running', 'e-waiting']],
      ['idle', ['proof-lead', 'c-idle']],
    ]) {
      await click(`sessions-chip-${pill}`);
      await until(
        async () => JSON.stringify(await listed()) === JSON.stringify(expected),
        `${name} ${pill} pill lists ${expected} (last: ${await listed()})`,
      );
      await capture(`sessions-${pill}`);
    }
    result.pills = await read(
      "return ['needs-input','running','active','idle'].map(p=>text(q('sessions-chip-'+p)[0]));",
    );
    await click('sessions-chip-idle');

    // (b) The pinned lead lists lanes by state. Lanes closed today stay in view, with no archive row.
    await page.navigate(chat);
    await until(() => read("return q('native-message').length===1;"), `${name} chat`);
    await dismissTips();
    if (await read('return !!document.querySelector(\'.fa-nav-toggle[title="Expand sidebar"]\');'))
      await page.click('.fa-nav-toggle');
    const pinned = `return !!document.querySelector('[data-pinned-native-session="${lead}"]');`;
    if (name === 'desktop') await click('native-session-pin');
    await until(() => read(pinned), `${name} lead pinned`);
    await until(() => read("return q('pinned-child-lanes-toggle').length===1;"), `${name} lanes`);
    const lanes = () =>
      read(`return all.filter(e=>e.dataset?.pinnedLane).map(e=>text(e)+'|'+e.dataset.laneStatus
        +'|'+getComputedStyle(e.firstElementChild).backgroundColor);`);
    if ((await lanes()).length === 0) await click('pinned-child-lanes-toggle');
    const every = await until(async () => (await lanes()).length === 5 && lanes(), `${name} open`);
    result.badge = await read("return text(q('pinned-child-lanes-toggle')[0]);");
    result.archivedToggles = await read("return q('pinned-archived-lanes-toggle').length;");
    // The phone sidebar slides open; the rows are read once they have their full width.
    await until(
      () =>
        read(`const row=all.find(e=>e.dataset?.pinnedLane);row.scrollIntoView({block:'center'});
          return row.getBoundingClientRect().width>150;`),
      `${name} lane rows at full width`,
    );
    await capture('lanes');
    result.lanes = every;
    // A bare number also shows the session's name, open or closed; a renamed lane shows its new one.
    result.laneTitles = await read(
      "return all.filter(e=>e.dataset?.pinnedLane).map(e=>e.title.split('\\n')[0]);",
    );
    assert.deepEqual(result.laneTitles.slice(0, 3), [
      'e-waiting',
      'Lane 245: d-running',
      'Lane 248: c-idle',
    ]);
    assert.deepEqual(result.laneTitles.slice(3).sort(), [
      'Lane 216: a-closed',
      'Lane 244: Reply to message',
    ]);
    assert.ok(every.every((lane, index) => lane.startsWith(result.laneTitles[index])));
    assert.deepEqual(
      every.map((lane) => lane.split('|')[1]),
      ['attention', 'running', 'idle', 'closed', 'closed'],
    );
    assert.equal(new Set(every.map((lane) => lane.split('|')[2])).size, 4, 'one colour per state');
    assert.equal(result.badge, '▾ 2/5 · 1!');
    assert.equal(result.archivedToggles, 0);

    // (c) Text and an image survive leaving for #sessions and coming back.
    const draft = () =>
      read(`const field=q('native-message')[0];const chip=q('native-attachment-chip')[0];const img=chip?.querySelector('img');
        const draftText=[...field?.childNodes??[]].filter(n=>n.nodeType===3).map(n=>n.data).join('');
        return {text:draftText,chips:q('native-attachment-chip').length,
          id:chip?.dataset.token,status:chip?.dataset.status,src:img?.src,
          shown:Boolean(img?.complete&&img.naturalWidth>0)};`);
    if (mobile) {
      await page.click('.fa-nav-toggle[title="Collapse sidebar"]');
      await until(() => read(`return !(${pinned.slice(7, -1)});`), 'phone sidebar collapsed');
    }
    await page.setInput('[data-testid="native-message"]', `draft on ${name}`);
    // The phone sidebar slides away over the composer. A file dropped on it opens in a new tab.
    const dropPoint = () =>
      read(`const e=q('native-message')[0];const r=e.getBoundingClientRect();
        const at={x:r.left+24,y:r.top+16};
        return e.getRootNode().elementFromPoint(at.x,at.y)===e&&at;`);
    const box = await until(dropPoint, `${name} composer uncovered`);
    for (const type of ['dragEnter', 'dragOver', 'drop'])
      await page.session.call('Input.dispatchDragEvent', {
        type,
        ...box,
        data: { items: [], files: [image], dragOperationsMask: 1 },
      });
    const before = await until(async () => {
      const value = await draft();
      return value.status === 'uploaded' && value.shown && value;
    }, `${name} image uploaded`);
    await capture('draft-before');
    await page.navigate(`${ui}/#sessions`);
    await until(() => read("return q('native-message').length===0;"), `${name} chat unmounted`);
    await page.navigate(chat);
    const after = await until(async () => {
      const value = await draft();
      return value.shown && value;
    }, `${name} draft restored`);
    await capture('draft-after');
    assert.deepEqual(after, before);
    assert.equal(after.text, `draft on ${name}`);
    result.draft = after;

    // Removing it is what finally revokes the preview.
    const alive = () =>
      page.evaluate(`fetch(${JSON.stringify(after.src)}).then(()=>true,()=>false)`);
    assert.equal(await alive(), true, 'preview readable before removal');
    await page.click('[data-testid="native-attachment-remove"]');
    await until(async () => (await draft()).chips === 0, `${name} attachment removed`);
    assert.equal(await alive(), false, 'preview revoked on removal');

    // (d) Doctor runs every section at once; each one settles.
    result.doctor = await proveDoctor({ page, read, capture }, name);
    for (const [step, overflow] of Object.entries(result.overflow))
      assert.equal(overflow, 0, `${name} ${step} horizontal overflow`);
    log(name, JSON.stringify(result));
  }
  results.errors = errors;
  writeFileSync(path.join(output, 'proof.json'), JSON.stringify(results, null, 2));
  assert.deepEqual(errors, [], 'no console or page errors');
}

try {
  seedSlots();
  const token = await startGateway();
  log('gateway up');
  const lead = await seedSessions();
  log('sessions seeded', lead);
  await browserProof(token, lead);
  log('PASS', output);
} finally {
  try {
    client?.close?.();
    if (gateway && gateway.exitCode === null) {
      const exited = new Promise((resolve) => gateway.once('exit', resolve));
      gateway.kill('SIGTERM');
      await Promise.race([exited, delay(10_000)]);
      if (gateway.exitCode === null) gateway.kill('SIGKILL');
    }
  } finally {
    // The fixture runner runs from its own directory, outside the root the stack stop scans.
    spawnSync('pkill', ['-f', fixture.cwd]);
    await stopNativeStack(fixture);
    rmSync(temporary, { recursive: true, force: true });
  }
}
