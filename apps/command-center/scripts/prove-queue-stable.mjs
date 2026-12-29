// Upcoming Work keeps its rows while queued items are retried: one cell waits for a node whose
// native host is stale, the other starts, is held there and is put back. A private gateway, a real
// node connection and a real dispatch; the rows are measured in the page on every change and frame.
// Run: yarn --cwd apps/command-center/ui build
//      FARMSLOT_CDP_PORT=<port> node --import tsx apps/command-center/scripts/prove-queue-stable.mjs
// WORKBENCH_PROOF_OUTPUT keeps screenshots and results.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { hostname } from 'node:os';

import WebSocket from 'ws';

import { sandboxGatewayIdentity } from '../../../scripts/lib/test-gateway-identity-source.mts';
import { authenticateNode, registerNode } from '../../../services/node/src/gateway-handshake.ts';

import { at, visit } from './lib/front-door-stack.mjs';
import { env, log, resize, runProof, url } from './lib/sessions-proof-stack.mjs';

const REMOTE = 'stale-node';
const slotRow = (slot, machine) => ({
  slot,
  machine,
  platform: 'cli',
  project: 'proof-app',
  branch: 'main',
  agent: 'idle',
  enabled: true,
  dispatchable: true,
  lifecycle: 'ready',
});
writeFileSync(
  at('status.json'),
  JSON.stringify({
    checked_at: new Date().toISOString(),
    slots: [slotRow('door-1', hostname()), slotRow('stale-1', REMOTE)],
  }),
);
Object.assign(env, { NODE_TEST_CONTEXT: '1', FARMSLOT_TEST_STATUS_FILE: at('status.json') });
mkdirSync(at('stale-1'));
writeFileSync(
  at('pool/stale.json'),
  JSON.stringify({
    machine: REMOTE,
    host: `${REMOTE}.invalid`,
    project: 'proof-app',
    platform: 'cli',
    slots: [{ id: 'stale-1', repo: at('stale-1'), session: 'stale-1', enabled: true }],
  }),
);
// The stack issues its own node a credential next, so this one is taken first.
sandboxGatewayIdentity(at('home'), url, REMOTE);
const nodeToken = readFileSync(at('home/node.secret'), 'utf8').trim();
rmSync(at('home/node.secret'));
// A start reads its manifest first. A pipe holds that read until this proof writes to it.
const manifest = at('manifest.json');
execFileSync('mkfifo', [manifest]);

// The stale cell's own experiment, with no trial of it recorded yet.
const AT = new Date().toISOString();
const experiment = at('experiment.json');
writeFileSync(
  experiment,
  JSON.stringify({
    version: 1,
    kind: 'eval-experiment',
    experimentId: 'experiment',
    experimentKey: '1',
    createdAt: AT,
    updatedAt: AT,
    project: 'proof-app',
    familyId: 'experiment',
    case: {
      caseId: 'case',
      source: { kind: 'merged-pr', repo: 'acme/app', prNumber: 1, title: 'fix: totals' },
      taskProfile: 'fix-bug',
      objectiveHash: 'objective',
      referencePackageId: 'package',
      referencePackageHash: 'hash',
      referencePackagePath: '/reference.json',
    },
    rubric: {
      taskProfile: 'fix-bug',
      rubricId: 'rubric',
      rubricVersion: '1',
      requiredEvidence: [],
    },
    candidateStrategies: [],
    trials: [],
    missingData: [],
  }),
);

const STATE = `const rows=ids('queue-row');const panel=all.find(e=>e.tagName==='DISPATCH-QUEUE-PANEL'&&shown(e));
  return {pill:text(id('fleet-pulse-pill')),tray:all.some(e=>e.tagName==='FARM-NOTIFICATION-TRAY'&&shown(e)),count:text(panel?.shadowRoot.querySelector('.count')),
    rows:rows.map(e=>({name:text(e.querySelector('.label')),
      waiting:text(e.querySelector('[data-testid="queue-waiting"]')),starting:text(e.querySelector('[data-testid="queue-starting"]')),
      priority:e.querySelector('.priority').disabled,remove:e.querySelector('[title="Remove from queue"]').disabled}))};`;

/** Records every distinct shape the panel takes, on each change and each frame. */
const WATCH = `
  const panel=all.find(e=>e.tagName==='DISPATCH-QUEUE-PANEL'&&shown(e));const root=panel.shadowRoot;
  const seen=window.__queueSeen={shapes:[],shift:0,states:[]};
  const add=(list,value)=>{if(!list.includes(value))list.push(value);};
  const read=()=>{
    const box=e=>{const b=e.getBoundingClientRect();return [b.top,b.height].map(n=>Math.round(n*10)/10).join('+');};
    const rows=[...root.querySelectorAll('[data-testid="queue-row"]')];
    add(seen.shapes,JSON.stringify({count:root.querySelector('.count')?.textContent,panel:box(panel),rows:rows.map(e=>e.dataset.itemId.slice(0,8)+'@'+box(e))}));
    for(const e of root.querySelectorAll('[data-testid="queue-starting"],[data-testid="queue-waiting"]'))add(seen.states,e.textContent);
  };
  window.__queueStop?.();
  const changes=new MutationObserver(read);changes.observe(root,{childList:true,subtree:true,characterData:true,attributes:true});
  const shifts=new PerformanceObserver(list=>{for(const e of list.getEntries())seen.shift+=e.value;});
  shifts.observe({type:'layout-shift'});
  let on=true;const frame=()=>{if(on){read();requestAnimationFrame(frame);}};frame();
  window.__queueStop=()=>{on=false;changes.disconnect();shifts.disconnect();};`;

const cell = (ticketOrPr, label, slot, manifestPath, trialStartParams, priority) => ({
  queueKind: 'eval-cell',
  flowType: 'fix-bug',
  project: 'proof-app',
  ticketOrPr,
  label,
  priority,
  allowedSlots: [slot],
  evalCell: {
    capGroupId: 'proof-suite',
    experimentId: 'proof',
    cellId: ticketOrPr,
    experimentManifestPath: manifestPath,
    trialId: ticketOrPr,
    trialStartParams: {
      project: 'proof-app',
      experimentManifestPath: manifestPath,
      axes: {},
      ...trialStartParams,
    },
  },
});

async function connectStaleNode() {
  const socket = new WebSocket(url);
  await new Promise((resolve, reject) => socket.once('open', resolve).once('error', reject));
  // It runs nothing: every command the gateway sends is refused at once.
  socket.on('message', (raw) => {
    const frame = JSON.parse(String(raw));
    if (frame.type === 'req')
      socket.send(
        JSON.stringify({
          type: 'res',
          id: frame.id,
          ok: false,
          error: { code: 'UNSUPPORTED', message: 'the proof node runs nothing' },
        }),
      );
  });
  await authenticateNode(socket, { machine: REMOTE, credential: { token: nodeToken } });
  await registerNode(socket, {
    machine: REMOTE,
    pid: process.pid,
    capabilities: [],
    nativeSessions: { ownerPrincipalId: 'test-automation' },
    nativeHost: { nativeHostSkew: true, nativeHostRuntimeVersion: '0.53.0' },
  });
  return socket;
}

async function prove(ctx) {
  const { page, drive, client } = ctx;
  const { reach, shot } = drive;
  const node = await connectStaleNode();
  const frames = [];
  await page.session.call('Network.enable');
  page.session.on('Network.webSocketFrameReceived', ({ response }) => {
    if (!response.payloadData.includes('"queue.updated"')) return;
    const { event, payload } = JSON.parse(response.payloadData);
    if (event === 'queue.updated') frames.push(payload.items.map(({ status }) => status).join());
  });
  // Every change of the group's cap runs a dispatch pass, as a fleet change does.
  const tick = () => client.call('eval.suite.cap.update', { capGroupId: 'proof-suite', cap: 4 });
  const release = () => writeFile(manifest, '{}');
  await client.call('eval.suite.cap.update', { capGroupId: 'proof-suite', cap: 4, paused: true });
  await client.call(
    'dispatch.queue.add',
    cell(
      'STALE-1',
      'Waits for the stale host',
      'stale-1',
      experiment,
      { runner: 'codex', transport: 'native' },
      10,
    ),
  );
  await client.call(
    'dispatch.queue.add',
    cell(
      'RETRY-1',
      'Starts and is put back',
      'door-1',
      manifest,
      { runner: 'codex', transport: 'tmux' },
      20,
    ),
  );
  await visit(ctx, '#runs');
  await reach((s) => s.count === '2 upcoming', 'both rows');
  const starting = (s) => s.rows[1]?.starting === 'Starting...';
  const putBack = (s) => /Invalid eval manifest/.test(s.rows[1]?.waiting);
  // A fleet change runs a pass of its own, so any start found held is let go.
  const settle = async (label) => {
    const seen = await reach((s) => s.rows.length === 2 && (starting(s) || putBack(s)), label);
    if (putBack(seen)) return seen;
    await release();
    await reach((s) => !starting(s), `${label} let go`);
    return settle(label);
  };
  await reach((s) => s.tray, 'the strip');
  await drive.read(WATCH);
  await client.call('eval.suite.cap.update', { capGroupId: 'proof-suite', cap: 4, paused: false });
  await reach(starting, 'the first start');
  await settle('the first refusal');
  const first = await page.evaluate('(window.__queueStop(),window.__queueSeen)');
  assert.equal(first.shapes.length, 1, `the first start never moved: ${first.shapes.join('\n')}`);
  assert.equal(first.shift, 0, 'the first start: layout shift');

  const results = {};
  for (const [size, width, height] of [
    ['desktop', 1440, 900],
    ['phone', 390, 844],
  ])
    for (const theme of ['dark', 'light']) {
      const name = `${size}-${theme}`;
      await resize(page, width, height, size === 'phone');
      await page.session.call('Emulation.setEmulatedMedia', {
        features: [{ name: 'prefers-color-scheme', value: theme }],
      });
      await visit(ctx, '#runs');
      await page.evaluate(`document.documentElement.dataset.theme=${JSON.stringify(theme)}`);
      // The seeded runs that need the operator add their strip to a page once, as it loads.
      await reach((s) => s.tray, `${name} strip`);
      const before = await settle(`${name} rows`);
      assert.match(
        before.rows[0].waiting,
        /stale-node still runs native\/host\.js runtime 0\.53\.0/,
      );
      await reach((s) => !s.rows[1].priority && !s.rows[1].remove, `${name} controls`);
      await shot(`${name}-waiting`);
      await drive.read(WATCH);
      frames.length = 0;
      for (let pass = 0; pass < 3; pass++) {
        await tick();
        const held = await reach(starting, `${name} start ${pass}`);
        assert.deepEqual([held.rows[1].priority, held.rows[1].remove], [true, true]);
        // Every row's controls wait out the reread that follows an update; the other row's return.
        await reach((s) => starting(s) && !s.rows[0].priority && !s.rows[0].remove, 'row 1 free');
        if (pass === 0) await shot(`${name}-starting`);
        await settle(`${name} put back ${pass}`);
      }
      const seen = await page.evaluate('(window.__queueStop(),window.__queueSeen)');
      assert.equal(seen.shapes.length, 1, `${name} never moved: ${seen.shapes.join('\n')}`);
      assert.equal(JSON.parse(seen.shapes[0]).count, '2 upcoming');
      assert.equal(seen.shift, 0, `${name} layout shift`);
      assert.ok(frames.length >= 6, 'the page was sent each start and return');
      assert.deepEqual(
        frames.filter((statuses) => !/^queued,(queued|dispatching)$/.test(statuses)),
        [],
      );
      results[name] = { shift: seen.shift, messages: frames.length, states: seen.states };
      log(name, `${frames.length} messages, 1 shape`);
    }
  node.close();
  return results;
}

await runProof(
  'apps/command-center/scripts/sessions-workbench-proof-fixture.mts',
  STATE,
  async (ctx) => {
    await resize(ctx.page, 1440, 900, false);
    return prove(ctx);
  },
  {
    built: true,
    slots: ['door-1'].map((id) => {
      mkdirSync(at(id));
      return { id, enabled: true, session: id, project: 'proof-app', repo: at(id) };
    }),
  },
);
