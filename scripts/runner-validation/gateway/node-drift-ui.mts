/**
 * Node drift UI proof (MANUAL-000268): an isolated gateway run from this checkout's HEAD and a real
 * node run from services/node/dist, whose dist/.build-meta.json names an older commit of the same
 * history (build the node, then commit). Command Center (Vite, this checkout) in headless Chrome:
 *   fleet    the node's machine group shows an amber NODE BEHIND badge naming both builds and the
 *            deploy command;
 *   version  Version Details shows the node's pill amber (`warn`), never green;
 *   native   a Chat session on that node shows its header node badge amber with the reason.
 * Any console error or page exception after sign-in fails the proof. Isolated (temp home, own
 * ports, FARMSLOT_DISABLE_ORCHESTRATION). Needs a headless CDP browser on FARMSLOT_CDP_PORT:
 *   FARMSLOT_CDP_PORT=9431 bash apps/command-center/scripts/debug-chrome.sh --headless
 *   FARMSLOT_CDP_PORT=9431 TSX_TSCONFIG_PATH=services/gateway/tsconfig.json node --import tsx \
 *     scripts/runner-validation/gateway/node-drift-ui.mts --out <dir>
 */
import assert from 'node:assert/strict';
import { type ChildProcess, execFileSync, spawn, spawnSync } from 'node:child_process';
import { chmodSync, closeSync, existsSync, mkdirSync, openSync, readFileSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

import { fixture as fakeCodex } from '@farmslot/agent-runtime/native/durability.test-support';
import type { NodesListResult } from '@farmslot/protocol';

import { sandboxGatewayIdentity } from '../../lib/test-gateway-identity-source.mts';
import { startProofBrowser } from '../lib/command-center-proof-browser.mts';
import {
  connectGateway,
  freePort,
  poll,
  startReaper,
  startWorkspaceProcess,
  stopProcess,
  writeJson,
} from '../lib/isolated-stack.mts';

const MACHINE = 'drift-node';
const AMBER = 'rgb(245, 158, 11)';
const { values } = parseArgs({
  options: {
    out: { type: 'string', default: path.join(tmpdir(), 'node-drift-ui') },
    'node-dist': { type: 'string' },
  },
});
const repo = fileURLToPath(new URL('../../../', import.meta.url));
const output = path.resolve(values.out);
mkdirSync(output, { recursive: true });
const git = (...args: string[]) =>
  execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim();
const nodeDist = path.resolve(values['node-dist'] ?? path.join(repo, 'services/node/dist'));
const head = git('rev-parse', 'HEAD');
const stamp = JSON.parse(readFileSync(path.join(nodeDist, '.build-meta.json'), 'utf8')) as {
  gitSha: string;
};
assert.notEqual(
  stamp.gitSha,
  head,
  'the node build must be older than HEAD: build it, then commit',
);
git('merge-base', '--is-ancestor', stamp.gitSha, head);

/** Inherited env minus anything pointing at live farm state or carrying a credential. */
function childEnv(extra: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env))
    if (!/^(FARMSLOT_|GATEWAY_|TSX_|VITE_)|_TOKEN$|_API_KEY$/.test(key)) env[key] = value;
  return { ...env, ...extra };
}

/** Console errors and page exceptions of the Command Center tab, read over its own CDP socket. */
async function watchPageErrors(uiUrl: string) {
  const port = process.env.FARMSLOT_CDP_PORT ?? '9323';
  const tabs = (await (await fetch(`http://127.0.0.1:${port}/json`)).json()) as Array<{
    url: string;
    type: string;
    webSocketDebuggerUrl: string;
  }>;
  const tab = tabs.find((entry) => entry.type === 'page' && entry.url.startsWith(uiUrl));
  assert.ok(tab, `a Command Center tab on ${uiUrl}`);
  const socket = new WebSocket(tab.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    socket.onopen = resolve;
    socket.onerror = reject;
  });
  const errors: string[] = [];
  socket.onmessage = (event) => {
    const message = JSON.parse(String(event.data)) as {
      method?: string;
      params?: Record<string, never>;
    };
    const params = message.params ?? {};
    if (message.method === 'Runtime.consoleAPICalled' && params.type === 'error')
      errors.push(`console: ${JSON.stringify(params.args)}`);
    if (message.method === 'Runtime.exceptionThrown')
      errors.push(`exception: ${JSON.stringify(params.exceptionDetails)}`);
    if (message.method === 'Log.entryAdded' && params.entry?.level === 'error')
      errors.push(`log: ${params.entry?.text} ${params.entry?.url ?? ''}`);
  };
  let id = 0;
  const send = (method: string) => socket.send(JSON.stringify({ id: ++id, method }));
  for (const method of ['Runtime.enable', 'Log.enable', 'Page.enable', 'Page.reload']) send(method);
  return { errors, close: () => socket.close() };
}

const reaper = startReaper();
const children: ChildProcess[] = [];
const root = await mkdtemp(path.join(tmpdir(), 'node-drift-ui-'));
reaper.path(root);
const results: Record<string, unknown> = { head, nodeBuild: stamp.gitSha };
try {
  const home = path.join(root, 'home');
  const bin = path.join(root, 'bin');
  mkdirSync(bin, { recursive: true });
  await writeFile(path.join(bin, 'codex'), fakeCodex);
  chmodSync(path.join(bin, 'codex'), 0o700);
  mkdirSync(path.join(root, 'repo'), { recursive: true });
  await writeJson(path.join(root, 'projects/drift/project.json'), { name: 'drift' });
  await writeJson(path.join(root, 'pool/drift.json'), {
    machine: MACHINE,
    host: `${MACHINE}.invalid`,
    os: process.platform,
    project: 'drift',
    platform: 'cli',
    slots: [
      {
        id: 'drift-1',
        enabled: true,
        mode: 'dispatch',
        repo: path.join(root, 'repo'),
        session: 'drift-1',
        resources: {},
      },
    ],
  });
  const port = await freePort();
  const url = `ws://127.0.0.1:${port}`;
  const owner = sandboxGatewayIdentity(home, url, MACHINE);
  const token = (
    JSON.parse(readFileSync(path.join(home, 'gateways.json'), 'utf8')) as {
      gateways: { proof: { secret: string } };
    }
  ).gateways.proof.secret;
  const gateway = startWorkspaceProcess(
    {
      root: repo,
      evidence: output,
      env: childEnv({
        FARMSLOT_ROOT: root,
        FARMSLOT_HOME: home,
        FARMSLOT_PROJECTS_DIR: path.join(root, 'projects'),
        FARMSLOT_POOL_DIR: path.join(root, 'pool'),
        FARMSLOT_RUNS_DIR: path.join(root, 'runs'),
        FARMSLOT_DISPATCH_QUEUE_FILE: path.join(root, 'queue.json'),
        FARMSLOT_NATIVE_STATE_DIR: path.join(root, 'gateway-native'),
        FARMSLOT_GATEWAY_PROFILE: 'proof',
        FARMSLOT_DISABLE_ORCHESTRATION: '1',
        FARMSLOT_DISPATCH_PRESSURE_ADMISSION: 'off',
        GATEWAY_HOST: '127.0.0.1',
        GATEWAY_PORT: String(port),
      }),
    },
    '@farmslot/gateway',
    'gateway.log',
  );
  children.push(gateway);
  reaper.group(gateway.pid);
  const connection = await connectGateway({
    url,
    token,
    gateway,
    log: 'gateway.log',
    budgetMs: 90_000,
  });

  // The deployed node: its compiled dist, stamped with the older commit it was built from.
  const nodeLog = openSync(path.join(output, 'node.log'), 'w', 0o600);
  const node = spawn(process.execPath, [path.join(nodeDist, 'index.js')], {
    cwd: path.dirname(nodeDist),
    detached: true,
    stdio: ['ignore', nodeLog, nodeLog],
    env: childEnv({
      PATH: `${bin}${path.delimiter}${process.env.PATH}`,
      FARMSLOT_ROOT: path.join(root, 'node'),
      FARMSLOT_HOME: path.join(root, 'node/home'),
      FARMSLOT_NATIVE_STATE_DIR: path.join(root, 'node-native'),
      FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID: owner,
      FARMSLOT_NODE_TOKEN: readFileSync(path.join(home, 'node.secret'), 'utf8').trim(),
      GATEWAY_URL: url,
      MACHINE_NAME: MACHINE,
      SCREEN_CONTROL_SOCKET: path.join(root, 'screen.sock'),
    }),
  });
  closeSync(nodeLog);
  children.push(node);
  reaper.group(node.pid);

  const listing = await poll(
    'the node classified behind the gateway',
    async () => {
      const result = await connection.call<NodesListResult>('nodes.list');
      const entry = result.nodes.find(({ machine }) => machine === MACHINE);
      return entry?.freshness === 'behind' ? result : undefined;
    },
    90_000,
  );
  results.nodesList = listing;
  const driftNode = listing.nodes.find(({ machine }) => machine === MACHINE)!;
  assert.equal(driftNode.versionMatch, true, 'compatible by the breaking floor');
  assert.equal(driftNode.buildSha, stamp.gitSha);
  assert.equal(listing.gatewayBuildSha, head);

  const { session } = await connection.call<{ session: { id: string } }>('native.session.create', {
    executionNodeId: MACHINE,
    runner: 'codex',
    cwd: root,
  });
  const nativeRoute = `native?sessionId=${encodeURIComponent(session.id)}&executionNodeId=${MACHINE}`;

  const { cdp, waitFor, shot, dismissNews } = await startProofBrowser({
    repo,
    root,
    output,
    gatewayUrl: url,
    secret: token,
    route: 'fleet',
    children,
  });
  // A cold Vite server can keep the first load past the helper's wait: wait for the shell.
  await cdp('goto', 'fleet', '--new').catch((error: unknown) => console.warn(String(error)));
  await waitFor<boolean>(
    "return !!document.querySelector('.auth-card,#connection-form,.onboarding-connect,farm-app');",
    Boolean,
    'app shell',
  );
  results.login = await cdp('login', 'fleet');
  const tabs = (await cdp('tabs')) as Array<{ url: string }>;
  const uiUrl = new URL(tabs.find((tab) => tab.url.includes('#'))!.url).origin;
  // From here on, the signed-in page reloads under watch: every error it logs fails the proof.
  const page = await watchPageErrors(uiUrl);
  await cdp('goto', 'fleet').catch((error: unknown) => console.warn(String(error)));

  results.fleet = await waitFor<{ text: string; color: string; title: string } | null>(
    `const badge=all.find(e=>e.matches?.('[data-testid=fleet-node-drift-badge]'));
     return badge?{text:badge.textContent.trim(),color:getComputedStyle(badge).color,title:badge.title,
       freshness:badge.dataset.freshness}:null;`,
    (value) => value?.text === 'NODE BEHIND',
    'fleet NODE BEHIND badge',
  );
  const fleet = results.fleet as { color: string; title: string };
  assert.equal(fleet.color, AMBER);
  assert.match(fleet.title, new RegExp(`build ${stamp.gitSha.slice(0, 7)}`));
  assert.match(fleet.title, new RegExp(`Gateway: .*build ${head.slice(0, 7)}`));
  assert.match(fleet.title, new RegExp(`Update: bash scripts/deploy-node.sh ${MACHINE}`));
  await shot('fleet-node-behind');

  await dismissNews();
  await cdp('click', 'fleet', 'button.fa-version-footer');
  results.version = await waitFor<{ text: string; className: string; color: string } | null>(
    `const pill=all.find(e=>e.matches?.('[data-testid=version-node-freshness-pill]'));
     return pill?{text:pill.textContent.replace(/\\s+/g,' ').trim(),className:pill.className,
       color:getComputedStyle(pill).color,freshness:pill.dataset.freshness}:null;`,
    (value) => Boolean(value?.text.startsWith('behind')),
    'version details pill',
  );
  const version = results.version as { className: string; color: string };
  assert.match(version.className, /\bwarn\b/);
  assert.doesNotMatch(version.className, /\bok\b/);
  assert.equal(version.color, 'rgb(255, 204, 0)', 'statusWarn amber');
  await shot('version-details-behind');

  await cdp('goto', nativeRoute).catch((error: unknown) => console.warn(String(error)));
  results.native = await waitFor<{
    text: string;
    className: string;
    drift: string;
    color: string;
    title: string;
  } | null>(
    `const badge=all.find(e=>e.matches?.('[data-testid=native-session-node-badge]'));
     return badge?{text:badge.textContent.trim(),className:badge.className,drift:badge.dataset.nodeDrift,
       color:getComputedStyle(badge).color,title:badge.title}:null;`,
    (value) => value?.drift === 'true',
    'native header node badge',
  );
  const native = results.native as { className: string; color: string; title: string };
  assert.match(native.className, /node-badge--drift/);
  assert.equal(native.color, 'rgb(255, 204, 0)', 'statusWarn amber');
  assert.match(native.title, /Node behind: Node build is older/);
  assert.match(native.title, new RegExp(`Update: bash scripts/deploy-node.sh ${MACHINE}`));
  await shot('native-node-badge-behind');

  results.pageErrors = page.errors;
  page.close();
  assert.deepEqual(page.errors, [], 'no console errors or page exceptions');
  results.pass = true;
} catch (error) {
  results.pass = false;
  results.error = error instanceof Error ? error.stack : String(error);
  process.exitCode = 1;
} finally {
  await writeFile(path.join(output, 'result.json'), `${JSON.stringify(results, null, 2)}\n`);
  for (const child of children.reverse()) await stopProcess(child);
  // The node's detached native host outlives the node by design; it carries the fixture path.
  spawnSync('pkill', ['-9', '-f', root]);
  reaper.done();
  if (existsSync(root)) await rm(root, { recursive: true, force: true });
  console.log(JSON.stringify({ pass: results.pass, output }, null, 2));
}
