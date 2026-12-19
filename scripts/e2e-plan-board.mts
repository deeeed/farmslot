#!/usr/bin/env tsx
// Drives the live `#plan` board in headless Chrome against an isolated gateway: guide, Co-Pilot
// hand-off, blank plan, drag and drop, live edits beside a running step, and cloning.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

import WebSocket from 'ws';

import { NativeProcessTree } from '../packages/agent-runtime/src/native/process-tree.js';
import { matchesProcess } from '../packages/agent-runtime/src/native/storage.js';
import {
  GatewayClient,
  type GatewayConnection,
  GatewayConnectionError,
} from '../packages/cli/src/gateway-client.js';
import type { WorkGraphListResult, WorkGraphProjection } from '../packages/protocol/src/index.js';

import { startReviewInterfaceServers } from './e2e-static-review-interface.mts';
import { BUSY, EMPTY, json, writePlanBoardFixture } from './lib/plan-board-fixture.mts';
import { testGatewayIdentity } from './lib/test-gateway-identity-source.mts';

const root = fileURLToPath(new URL('../', import.meta.url)).replace(/\/$/, '');
const evidence = path.resolve(root, process.argv[2] ?? `temp/plan-board/${Date.now()}`);
const VIEWPORTS = [
  [1280, 860],
  [375, 812],
] as const;
const SOURCES = [
  'apps/command-center/ui/src/components/plan/execution-plan-guide.ts',
  'apps/command-center/ui/src/components/plan/execution-plan-panel.ts',
  'apps/command-center/ui/src/components/plan/plan-prompt-bar.ts',
  'apps/command-center/ui/src/components/work-graph/swimlanes-model.ts',
  'apps/command-center/ui/src/components/work-graph/swimlanes-reorder.ts',
  'apps/command-center/ui/src/components/work-graph/work-graph-swimlanes.ts',
  'packages/protocol/src/surfaces/plan-onboarding.ts',
  'services/gateway/src/work-graph/clone-graph.ts',
  'services/gateway/src/work-graph/interactive-nodes.ts',
  'services/gateway/src/work-graph/interactive-lanes-batch.ts',
];

await mkdir(evidence, { recursive: true });
const fixture = await mkdtemp(path.join(tmpdir(), 'plan-board-'));
const checkpoints: string[] = [];
let servers: ReturnType<typeof startReviewInterfaceServers> | undefined;
let connection: GatewayConnection | undefined;
let page: Awaited<ReturnType<typeof watchPage>> | undefined;
let failure: unknown;

async function freePort() {
  const server = createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert(address && typeof address === 'object');
  server.close();
  await once(server, 'close');
  return address.port;
}

interface CopilotRequest {
  prompt: string;
  submit: boolean;
  sourceSurface: string;
}

interface CdpReply {
  error?: { message: string };
  result?: {
    result?: { value?: unknown };
    exceptionDetails?: { exception?: { description?: string } };
  };
}

/**
 * Keeps one CDP connection open on the page: it owns the emulated viewport (a Chrome window stops
 * at 500px wide) and records every console error and uncaught exception.
 */
async function watchPage(cdpPort: number) {
  const tabs: { type: string; url: string; webSocketDebuggerUrl: string }[] = await (
    await fetch(`http://127.0.0.1:${cdpPort}/json`)
  ).json();
  const tab = tabs.find((entry) => entry.type === 'page' && entry.url.includes('#plan'));
  assert(tab, 'The plan page did not open');
  const socket = new WebSocket(tab.webSocketDebuggerUrl);
  await once(socket, 'open');
  const errors: string[] = [];
  const replies = new Map<number, (message: CdpReply) => void>();
  socket.on('message', (data) => {
    const message = JSON.parse(String(data));
    if (message.id) replies.get(message.id)?.(message);
    if (message.method === 'Runtime.exceptionThrown')
      errors.push(message.params.exceptionDetails.exception?.description ?? 'exception');
    if (message.method === 'Runtime.consoleAPICalled' && message.params.type === 'error')
      errors.push(
        message.params.args
          .map((arg: { value?: unknown; description?: string }) => arg.value ?? arg.description)
          .join(' '),
      );
  });
  let id = 0;
  const call = (method: string, params = {}) =>
    new Promise<CdpReply>((resolve) => {
      replies.set(++id, resolve);
      socket.send(JSON.stringify({ id, method, params }));
    });
  await call('Runtime.enable');
  return {
    errors,
    resize: (width: number, height: number) =>
      call('Emulation.setDeviceMetricsOverride', {
        width,
        height,
        deviceScaleFactor: 1,
        mobile: width < 500,
      }),
    async evaluate(body: string) {
      const { error, result } = await call('Runtime.evaluate', {
        expression: `(async()=>{${body}})()`,
        awaitPromise: true,
        returnByValue: true,
      });
      if (error || result?.exceptionDetails)
        throw new Error(error?.message ?? result?.exceptionDetails?.exception?.description);
      return result?.result?.value;
    },
    close: () => socket.close(),
  };
}

/** Stops only the Chrome this script launched, identified by its fixture profile. */
async function stopBrowser() {
  const marker = `--user-data-dir=${path.join(fixture, 'chrome')}`;
  const processes = execFileSync('ps', ['-axo', 'pid=,args='], { encoding: 'utf8' });
  for (const line of processes.split('\n').filter((entry) => entry.includes(marker))) {
    const pid = Number(line.trim().split(/\s+/, 1)[0]);
    if (!Number.isInteger(pid) || !matchesProcess(pid, marker)) continue;
    const tree = new NativeProcessTree(pid);
    await tree.terminate();
    for (let waited = 0; waited < 5000 && !(await tree.empty()); waited += 100) await delay(100);
    if (!(await tree.empty())) await tree.stop();
  }
}

try {
  await writePlanBoardFixture(root, fixture);
  const [gatewayPort, uiPort, cdpPort] = await Promise.all([freePort(), freePort(), freePort()]);
  const gatewayUrl = `ws://127.0.0.1:${gatewayPort}`;
  const token = testGatewayIdentity(path.join(fixture, 'home'), gatewayUrl);
  const environment: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: `${path.join(fixture, 'bin')}:${process.env.PATH}`,
    FARMSLOT_ROOT: fixture,
    FARMSLOT_HOME: path.join(fixture, 'home'),
    FARMSLOT_PROJECTS_DIR: path.join(fixture, 'projects'),
    FARMSLOT_POOL_DIR: path.join(fixture, 'pool'),
    FARMSLOT_RUNS_DIR: path.join(fixture, 'runs'),
    FARMSLOT_DISPATCH_QUEUE_FILE: path.join(fixture, 'queue.json'),
    FARMSLOT_BACKLOG_FILE: path.join(fixture, '.backlog.json'),
    FARMSLOT_WORK_GRAPH_DIR: path.join(fixture, 'graphs'),
    GATEWAY_HOST: '127.0.0.1',
    GATEWAY_PORT: String(gatewayPort),
    VITE_PORT: String(uiPort),
    FARMSLOT_GATEWAY_PROFILE: 'proof',
    FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID: 'test-automation',
    FARMSLOT_DISABLE_ORCHESTRATION: '1',
    FARMSLOT_DISABLE_RUN_ENGINE_START: '1',
    NODE_TEST_CONTEXT: '1',
    FARMSLOT_CDP_PORT: String(cdpPort),
    FARMSLOT_CDP_PROFILE: path.join(fixture, 'chrome'),
    FARMSLOT_UI_URL: `http://127.0.0.1:${uiPort}/#plan?projects=${EMPTY}`,
    FARMSLOT_CDP_HEADLESS: '1',
  };
  servers = startReviewInterfaceServers({ root, evidence, environment });
  const client = new GatewayClient({ url: gatewayUrl, timeout: 10000, credential: { token } });
  for (const deadline = Date.now() + 40000; !connection; ) {
    try {
      connection = await client.connect();
    } catch (error) {
      if (!(error instanceof GatewayConnectionError) || Date.now() > deadline) throw error;
      await delay(200);
    }
  }
  const gateway = connection;
  const plans = async () => (await gateway.call<WorkGraphListResult>('workGraph.list')).graphs;
  const plan = async (graphId: string) =>
    (await gateway.call<{ graph: WorkGraphProjection }>('workGraph.get', { graphId })).graph;
  const cdpFile = path.join(root, 'apps/command-center/scripts/cdp.mjs');
  const cdp = (...args: string[]) =>
    execFileSync(process.execPath, [cdpFile, ...args], {
      cwd: root,
      env: environment,
      encoding: 'utf8',
      timeout: 30000,
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
  const walk = `function find(selector,root=document,prefix=''){const hit=[...root.querySelectorAll(selector)].find(e=>e.getClientRects().length);if(hit)return{element:hit,path:prefix+selector};for(const e of root.querySelectorAll('*'))if(e.shadowRoot){const r=find(selector,e.shadowRoot,prefix+e.tagName.toLowerCase()+' >>> ');if(r)return r;}return null;}const id=n=>'[data-testid="'+n+'"]';`;
  const evaluate = async <T = boolean,>(body: string): Promise<T> => {
    assert(page, 'The browser is not open yet');
    return (await page.evaluate(`${walk}${body}`)) as T;
  };
  const until = async (what: string, check: () => unknown) => {
    for (const deadline = Date.now() + 15000; Date.now() < deadline; await delay(150))
      if (await check()) return;
    if (!page) throw new Error(`Checkpoint missing: ${what}`);
    cdp('screenshot', 'plan', path.join(evidence, 'failure.png'));
    throw new Error(
      `Checkpoint missing: ${what} at ${await evaluate<string>('return location.hash;')}`,
    );
  };
  const shown = (testId: string) =>
    evaluate(`return Boolean(find(id(${JSON.stringify(testId)})));`);
  const target = async (testId: string): Promise<string> => {
    await until(testId, () => shown(testId));
    return evaluate<string>(
      `const hit=find(id(${JSON.stringify(testId)}));hit.element.scrollIntoView({block:'center',inline:'center'});return hit.path;`,
    );
  };
  const click = async (testId: string) => cdp('click', 'plan', await target(testId));
  /** Drops on a card's title line: its middle is the stack zone, which links instead of moving. */
  const dragTo = async (card: string, destination: string) => {
    const source = await target(card);
    await target(destination);
    const { dx, dy } = await evaluate<{ dx: number; dy: number }>(
      `const c=e=>{const r=e.getBoundingClientRect();return[r.x+r.width/2,r.y+r.height/2]};const a=find(id(${JSON.stringify(card)})).element;a.scrollIntoView({block:'center',inline:'center'});const t=find(id(${JSON.stringify(destination)})).element;let s=t.parentElement;while(s&&!['auto','scroll'].includes(getComputedStyle(s).overflowX))s=s.parentElement;const f=s?.getBoundingClientRect()??{left:0,right:innerWidth};const[x,y]=c(a),[w,m]=c(t),u=Math.max(f.left+12,Math.min(w,f.right-12));const v=t.draggable?t.getBoundingClientRect().y+16:m;return{dx:Math.round(u-x),dy:Math.round(v-y)};`,
    );
    cdp('click', 'plan', source, '--drag', `${dx},${dy}`);
  };
  const open = (query: string) => cdp('goto', `#plan?${query}`);
  const pass = (name: string) => {
    checkpoints.push(name);
    console.log(`ok ${name}`);
  };
  const clean = async (name: string, width: number) => {
    // The shell hides what sticks out, so compare element edges instead of the page scroll width.
    const view = await evaluate<{ overflow: number; width: number; clipped: string[] }>(
      `const clipped=[];const scan=(node,inScroller)=>{for(const e of node.children??[]){const o=getComputedStyle(e).overflowX,r=e.getBoundingClientRect();if(!inScroller&&r.width&&r.right>innerWidth+1)clipped.push(e.tagName.toLowerCase()+'.'+e.className+' '+Math.round(r.right));const inner=inScroller||o==='auto'||o==='scroll';scan(e,inner);if(e.shadowRoot)scan(e.shadowRoot,inner);}};scan(find('execution-plan-panel').element.shadowRoot,false);return{overflow:document.documentElement.scrollWidth-innerWidth,width:innerWidth,clipped:clipped.slice(0,12)};`,
    );
    cdp('screenshot', 'plan', path.join(evidence, `${name}-${width}.png`));
    assert.equal(view.width, width);
    assert.deepEqual(page?.errors, [], `${name}: console or page errors`);
    assert.deepEqual(view.clipped, [], `${name}: clipped at ${width}`);
    assert(view.overflow <= 0, `${name}: ${view.overflow}px horizontal overflow at ${width}`);
  };

  await until('UI server', async () => {
    try {
      return (await fetch(`http://127.0.0.1:${uiPort}`)).ok;
    } catch (error) {
      // Expected until Vite listens.
      if (!(error instanceof TypeError)) throw error;
      return false;
    }
  });
  execFileSync('bash', [path.join(root, 'apps/command-center/scripts/debug-chrome.sh')], {
    cwd: root,
    env: environment,
    timeout: 30000,
    stdio: 'pipe',
  });
  page = await watchPage(cdpPort);
  const { resize } = page;
  await resize(1280, 860);
  await until('sign-in form', () =>
    evaluate(`return Boolean(document.querySelector('.auth-secret'));`),
  );
  cdp('fill', 'plan', '.auth-secret', token);
  await evaluate(`document.querySelector('.auth-card').requestSubmit();return true;`);
  await until('plan page', () => shown('execution-plan-panel'));
  const releaseNotes = `[...document.querySelectorAll('*')].map(e=>e.shadowRoot?.querySelector('whats-new-modal')??null).concat(document.querySelector('whats-new-modal')).find(Boolean)?.shadowRoot?.querySelector('button.primary')`;
  await until('release notes', () => evaluate(`return Boolean(${releaseNotes});`));
  await evaluate(`${releaseNotes}.click();return true;`);

  // Signing in clears the loaded filters, so leave the filtered link before opening it.
  cdp('goto', '#plan');
  for (const [width, height] of VIEWPORTS) {
    await resize(width, height);
    open(`projects=${EMPTY}`);
    await until('guide opens on an empty board', () => shown('plan-guide-steps'));
    assert(await shown('plan-prompt-input'), 'prompt bar shows while no plan is active');
    await clean('empty', width);
    await click('plan-guide-toggle');
    await until('guide closes', async () => !(await shown('plan-guide-steps')));
    assert.match(await evaluate<string>('return location.hash;'), /guide=closed/);
    await click('plan-guide-toggle');
    await until('guide reopens', () => shown('plan-guide-steps'));
  }
  pass('empty-state-guide');

  // Record the request Co-Pilot receives and stop it there, so no model turn can start.
  await resize(1280, 860);
  await evaluate(
    `window.__copilot=[];addEventListener('copilot-prompt-request',e=>{window.__copilot.push(e.detail);e.stopImmediatePropagation();},{capture:true});return true;`,
  );
  cdp('fill', 'plan', await target('plan-prompt-input'), 'Ship login, then billing');
  await click('plan-prompt-submit');
  await until('Co-Pilot request', () => evaluate('return window.__copilot.length===1;'));
  const request = await evaluate<CopilotRequest>('return window.__copilot[0];');
  assert.equal(request.submit, true);
  assert.equal(request.sourceSurface, 'plan');
  assert.match(request.prompt, /workGraph\.addNodesBatch/);
  assert.match(request.prompt, /Project: board-farm/);
  assert.match(request.prompt, /What I want to ship: Ship login, then billing$/);
  pass('copilot-prompt-dispatch');

  const before = new Set((await plans()).map((entry) => entry.graph.id));
  await click('plan-blank-create');
  let draftId = '';
  await until('blank plan', async () => {
    draftId = (await plans()).find((entry) => !before.has(entry.graph.id))?.graph.id ?? '';
    return draftId;
  });
  await until('new plan is focused', () =>
    evaluate(`return location.hash.includes('${draftId}');`),
  );
  await gateway.call('workGraph.addNodesBatch', {
    graphId: draftId,
    items: ['login', 'billing', 'emails'].map((id, laneOrder) => ({
      id,
      laneOrder,
      pinnedSlotId: 'plan-slot-1',
      createBacklog: { title: `Build ${id}`, sourceKind: 'manual', flowType: 'dev' },
    })),
  });
  pass('blank-plan');

  const lane = async (id: string, slot: string) =>
    (await plan(id)).nodes
      .filter((node) => node.pinnedSlotId === slot)
      .sort((a, b) => (a.laneOrder ?? 0) - (b.laneOrder ?? 0))
      .map((node) => node.id);
  open(`projects=${EMPTY}&graph=${draftId}&view=swimlanes`);
  await dragTo('swimlane-card-billing', 'swimlane-card-login');
  await until(
    'drag reorders the lane',
    async () => (await lane(draftId, 'plan-slot-1')).join() === 'billing,login,emails',
  );
  await dragTo('swimlane-card-emails', 'swimlane-lane-plan-slot-2');
  await until(
    'drag moves a step to another slot',
    async () => (await lane(draftId, 'plan-slot-2')).join() === 'emails',
  );
  pass('drag-reorder');

  // Live plan: the running step is fixed while the steps around it move, leave and join.
  open(`projects=${BUSY}&graph=wg_busy&view=swimlanes`);
  await until('running step is locked', () => shown('swimlane-locked-run'));
  assert.equal(
    await evaluate<string>(
      `return find(id('swimlane-card-run')).element.getAttribute('draggable');`,
    ),
    'false',
  );
  assert(!(await shown('swimlane-remove-run')), 'a running step offers no removal');
  await dragTo('swimlane-card-last', 'swimlane-card-next');
  await until(
    'live reorder',
    async () =>
      (await lane('wg_busy', 'board-slot-1')).filter((id) => id !== 'run').join() === 'last,next',
  );
  await click('swimlane-remove-next');
  await delay(100);
  assert(
    (await plan('wg_busy')).nodes.some((node) => node.id === 'next'),
    'first press only arms',
  );
  await click('swimlane-remove-next');
  await until(
    'live removal',
    async () => !(await plan('wg_busy')).nodes.some((node) => node.id === 'next'),
  );
  await click('work-graph-quick-drop-toggle');
  cdp('fill', 'plan', await target('quick-drop-input'), 'Write the release notes');
  await click('quick-drop-submit');
  // The new step queues at once. Linking it must hold it back without stopping the plan.
  const newStep = async () =>
    (await plan('wg_busy')).nodes.find((node) => !['run', 'last'].includes(node.id));
  await until('live add', async () => (await newStep())?.status === 'queued');
  const added = await newStep();
  assert(added);
  await gateway.call('workGraph.upsertEdge', {
    graphId: 'wg_busy',
    edge: { fromNodeId: 'run', toNodeId: added.id, condition: { kind: 'family-done' } },
  });
  assert.equal((await newStep())?.status, 'waiting');
  const busy = await plan('wg_busy');
  // A live plan reads `waiting` after a tick that finds nothing else to start.
  assert(['active', 'waiting'].includes(busy.graph.status), busy.graph.status);
  assert.equal(busy.nodes.find((node) => node.id === 'run')?.status, 'running');
  pass('live-edit-beside-running-step');

  for (const [width, height] of VIEWPORTS) {
    await resize(width, height);
    for (const view of ['swimlanes', 'dag']) {
      open(`projects=${BUSY}&graph=wg_busy&view=${view}`);
      await until(`${view} renders`, () =>
        view === 'dag' ? shown('work-graph-switcher-bar') : shown('swimlane-card-run'),
      );
      assert.equal(
        await evaluate<string>(`return find(id('work-graph-switcher')).element.value;`),
        'wg_busy',
        'the board picker names the open plan',
      );
      await clean(`live-${view}`, width);
    }
  }
  pass('responsive-board');

  await resize(1280, 860);
  await gateway.call('workGraph.archive', { graphId: draftId });
  open(`projects=${EMPTY}&graph=${draftId}&view=swimlanes`);
  const known = new Set((await plans()).map((entry) => entry.graph.id));
  await click('work-graph-header-clone');
  let clone: WorkGraphProjection | undefined;
  await until('clone', async () => {
    clone = (await plans()).find((entry) => !known.has(entry.graph.id));
    return clone;
  });
  assert(clone);
  assert.equal(clone.graph.status, 'planning');
  assert.equal(clone.nodes.length, 3);
  assert.equal((await plan(draftId)).graph.status, 'archived');
  await until('clone opens', () =>
    evaluate(`return location.hash.includes('${clone!.graph.id}');`),
  );
  assert.equal(
    await evaluate<string>(`return find(id('quick-drop-project')).element.value;`),
    EMPTY,
    'Add steps follows the open plan',
  );
  await clean('clone', 1280);
  pass('clone-archived-plan');
} catch (error) {
  failure = error;
} finally {
  page?.close();
  connection?.close();
  for (const cleanup of [
    stopBrowser,
    async () => servers?.stop(),
    () => rm(fixture, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }),
  ]) {
    try {
      await cleanup();
    } catch (error) {
      failure = new AggregateError([failure, error].filter(Boolean), 'Plan board cleanup failed');
    }
  }
  await json(path.join(evidence, 'outcome.json'), {
    passed: !failure,
    checkpoints,
    sources: await Promise.all(
      SOURCES.map(async (file) => ({
        file,
        sha256: createHash('sha256')
          .update(await readFile(path.join(root, file)))
          .digest('hex'),
      })),
    ),
    ...(failure ? { error: String(failure) } : {}),
  });
}
if (failure) throw failure;
console.log(`Plan board proof passed: ${evidence}`);
