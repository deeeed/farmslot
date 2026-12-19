/**
 * Queued slot wait proof (MANUAL-000281): a real isolated gateway with its run engine on, a
 * scripted worker holding the only free-able slot, and two runs created through `run.create`:
 *   queued   may use the busy slot: `slot-finding`, shown Queued, absent from `decision.list`;
 *   blocked  may use only a slot its operator reserved: `blocked`, listed for a decision.
 * The gateway restarts in between: the queued run keeps its status with exactly one open picker.
 * Command Center (Vite, this checkout) shows both at 1280x860 and 375x812 without horizontal
 * overflow, console errors or page exceptions, and Abort Run works from the queued detail.
 * Isolated: temp home, pool, runs, tmux server and ports. No model, device or public farm state.
 * Needs a headless CDP browser on FARMSLOT_CDP_PORT:
 *   FARMSLOT_CDP_PORT=9431 bash apps/command-center/scripts/debug-chrome.sh --headless
 *   FARMSLOT_CDP_PORT=9431 TSX_TSCONFIG_PATH=services/gateway/tsconfig.json node --import tsx \
 *     scripts/runner-validation/gateway/slot-queue-wait.mts --out <dir>
 */
import assert from 'node:assert/strict';
import { type ChildProcess, execFileSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

import type { Run, RunCreateParams } from '@farmslot/protocol';

import type { GatewayConnection } from '../../../packages/cli/src/gateway-client.js';
import { testGatewayIdentity } from '../../lib/test-gateway-identity-source.mts';
import {
  closeTmuxSandbox,
  GIT_LOCATION_ENV,
  openTmuxSandbox,
  tmuxSandboxEnvironment,
} from '../../quality/run-tsx-tests.mjs';
import { startProofBrowser } from '../lib/command-center-proof-browser.mts';
import {
  cleanupOnExit,
  connectGateway,
  freePort,
  installCheckoutCli,
  linkCheckout,
  poll,
  startReaper,
  startWorkspaceProcess,
  stopProcess,
  writeJson,
} from '../lib/isolated-stack.mts';

const { values } = parseArgs({
  options: { out: { type: 'string', default: path.join(tmpdir(), 'slot-queue-wait') } },
});
const repo = fileURLToPath(new URL('../../../', import.meta.url));
const output = path.resolve(values.out);
mkdirSync(output, { recursive: true });
const root = await realpath(await mkdtemp(path.join(tmpdir(), 'slot-queue-wait-')));
const home = path.join(root, 'home');
const project = 'queue-proof';
const BUSY_SLOT = 'queue-proof-busy';
const RESERVED_SLOT = 'queue-proof-reserved';
const VIEWPORTS = [
  [1280, 860],
  [375, 812],
] as const;

/** Inherited env minus anything pointing at live farm state or carrying a credential. */
const inherited: NodeJS.ProcessEnv = {};
for (const [key, value] of Object.entries(process.env))
  if (!/^(FARMSLOT_|GATEWAY_|TSX_|VITE_)|_TOKEN$|_API_KEY$/.test(key)) inherited[key] = value;
for (const key of GIT_LOCATION_ENV) delete inherited[key];
const tmuxDir = openTmuxSandbox();
const env = tmuxSandboxEnvironment(inherited, tmuxDir) as NodeJS.ProcessEnv;

const reaper = startReaper();
reaper.path(root);
const browserChildren: ChildProcess[] = [];
let gateway: ChildProcess | undefined;
let pageErrors: { errors: string[]; close(): void } | undefined;
const cleanup = cleanupOnExit(async () => {
  pageErrors?.close();
  for (const child of browserChildren) child.kill('SIGTERM');
  await stopProcess(gateway);
  closeTmuxSandbox(env);
  await rm(root, { recursive: true, force: true });
  reaper.done();
});

/** The fixture project and its two slots. */
async function seed(): Promise<void> {
  await linkCheckout(repo, path.join(root, 'checkout'), 'Queued slot wait fixture', {
    packageManager: false,
  });
  // The scripted worker runs the CLI of its own slot checkout.
  for (const slot of [BUSY_SLOT, RESERVED_SLOT])
    await linkCheckout(repo, path.join(root, slot), 'Queued slot wait slot');
  await writeJson(path.join(root, `projects/${project}/project.json`), {
    name: project,
    default_branch: 'main',
    task_dir: 'tasks',
    paths: { runtime_dir: '.agent', artifact_dir: '.task' },
    execution_templates: { sources: [] },
  });
  for (const [file, text] of [
    ['prompts/worker-dispatch.md', 'Read {{TASK_FILE}} and run the configured command.\n'],
    ['worker/dev.md', '# Worker: dev\n\n- [ ] Run the configured command.\n'],
  ] as const) {
    const target = path.join(root, `projects/${project}/templates`, file);
    mkdirSync(path.dirname(target), { recursive: true });
    await writeFile(target, text);
  }
  // Prompt templates are read from the farm root.
  await symlink(path.join(root, 'projects'), path.join(root, 'checkout/projects'));
  execFileSync('tmux', ['new-session', '-d', '-s', BUSY_SLOT, '-c', path.join(root, BUSY_SLOT)], {
    env,
  });
  await writeJson(path.join(root, 'pool/proof.json'), {
    machine: 'queue-proof',
    host: 'localhost',
    project,
    platform: 'cli',
    slots: [
      { id: BUSY_SLOT, enabled: true, repo: path.join(root, BUSY_SLOT), session: BUSY_SLOT },
      {
        id: RESERVED_SLOT,
        enabled: true,
        mode: 'manual',
        repo: path.join(root, RESERVED_SLOT),
        session: RESERVED_SLOT,
      },
    ],
  });
  await writeJson(path.join(root, 'status/farm-status.json'), {
    checked_at: new Date().toISOString(),
    slots: [BUSY_SLOT, RESERVED_SLOT].map((slot) => ({
      slot,
      machine: 'queue-proof',
      platform: 'cli',
      project,
      enabled: true,
      dispatchable: true,
      ssh: 'OK',
      lifecycle: 'ready',
      phase: null,
      agent: 'idle',
      branch: 'main',
      slot_epoch: 1,
    })),
  });
}

const port = await freePort();
const url = `ws://127.0.0.1:${port}/ws`;
let boots = 0;
let cli = '';
async function startGateway(token: string): Promise<GatewayConnection> {
  const log = `gateway-${++boots}.log`;
  const child = startWorkspaceProcess(
    {
      root: repo,
      evidence: output,
      env: {
        ...env,
        HOME: path.join(root, 'user'),
        // Slot readiness checks run the package manager; reuse its cache instead of downloading.
        COREPACK_HOME: process.env.COREPACK_HOME ?? path.join(homedir(), '.cache/node/corepack'),
        NODE_TEST_CONTEXT: '1',
        FARMSLOT_TEST_STATUS_FILE: path.join(root, 'status/farm-status.json'),
        FARMSLOT_ROOT: path.join(root, 'checkout'),
        FARMSLOT_HOME: home,
        FARMSLOT_PROJECTS_DIR: path.join(root, 'projects'),
        FARMSLOT_POOL_DIR: path.join(root, 'pool'),
        FARMSLOT_RUNS_DIR: path.join(root, 'runs'),
        FARMSLOT_DISPATCH_QUEUE_FILE: path.join(root, 'queue.json'),
        FARMSLOT_NATIVE_STATE_DIR: path.join(root, 'native'),
        FARMSLOT_GATEWAY_PROFILE: 'proof',
        FARMSLOT_CLI: cli,
        FARMSLOT_DISPATCH_PRESSURE_ADMISSION: 'off',
        FARMSLOT_ENABLE_SCRIPTED_SCENARIOS: '1',
        GATEWAY_HOST: '127.0.0.1',
        GATEWAY_PORT: String(port),
      },
    },
    '@farmslot/gateway',
    log,
  );
  gateway = child;
  reaper.group(child.pid);
  return connectGateway({ url, token, gateway: child, log, budgetMs: 90_000 });
}

/** Console errors and page exceptions of the Command Center tab, read over its own CDP socket. */
async function watchPageErrors(uiUrl: string) {
  const cdpPort = process.env.FARMSLOT_CDP_PORT ?? '9323';
  const tabs = (await (await fetch(`http://127.0.0.1:${cdpPort}/json`)).json()) as Array<{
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
    const { method, params = {} } = JSON.parse(String(event.data));
    if (method === 'Runtime.consoleAPICalled' && params.type === 'error')
      errors.push(`console: ${JSON.stringify(params.args)}`);
    if (method === 'Runtime.exceptionThrown')
      errors.push(`exception: ${JSON.stringify(params.exceptionDetails)}`);
    if (method === 'Log.entryAdded' && params.entry?.level === 'error')
      errors.push(`log: ${params.entry.text} ${params.entry.url ?? ''}`);
  };
  let id = 0;
  const send = (method: string, params: object = {}) =>
    socket.send(JSON.stringify({ id: ++id, method, params }));
  for (const method of ['Runtime.enable', 'Log.enable', 'Page.enable']) send(method);
  return {
    errors,
    resize: (width: number, height: number) =>
      send('Emulation.setDeviceMetricsOverride', {
        width,
        height,
        deviceScaleFactor: 1,
        mobile: width < 500,
      }),
    reload: () => send('Page.reload'),
    close: () => socket.close(),
  };
}

const results: Record<string, unknown> = {};
try {
  await seed();
  // Task initialization pins this CLI: the checkout's own, so no installed snapshot is copied.
  cli = await installCheckoutCli(repo, path.join(root, 'checkout'));
  const token = testGatewayIdentity(home, url);
  let connection = await startGateway(token);
  const readRun = async (runId: string) =>
    (await connection.call<{ run: Run }>('run.get', { runId })).run;
  const openPickers = (run: Run) =>
    run.decisions.filter((d) => d.type === 'engine_no_suitable_slot' && !d.resolvedAt);
  const inbox = async () =>
    (
      await connection.call<{ decisions: Array<{ runMeta?: { runId?: string } }> }>('decision.list')
    ).decisions.map((decision) => decision.runMeta?.runId);
  const create = async (
    ticketOrPr: string,
    slot: Pick<RunCreateParams, 'slotId' | 'allowedSlots'>,
    stepDelayMs = 0,
  ) => {
    const taskFile = path.join(root, 'tasks', ticketOrPr, 'TASK.md');
    mkdirSync(path.dirname(taskFile), { recursive: true });
    await writeFile(taskFile, `# Worker: dev\n\n**Runner:** scripted\n\nNo changes.\n`);
    await writeFile(path.join(path.dirname(taskFile), 'CHECKLIST.md'), '- [ ] Make no changes\n');
    const { run } = await connection.call<{ run: Run }>('run.create', {
      project,
      flowType: 'dev',
      mode: 'validation',
      lane: 'validation',
      ticketOrPr,
      taskFile,
      runner: 'scripted',
      scripted: { mode: 'scenario', scenario: 'success', stepDelayMs },
      ...slot,
      skipPrepare: true,
    });
    return run.id;
  };
  const waiting = (runId: string, status: Run['status'], previous?: string) =>
    poll(
      `${runId} ${status} on one open picker`,
      async () => {
        const run = await readRun(runId);
        results.last = run;
        const [picker, ...extra] = openPickers(run);
        return run.status === status && picker && !extra.length && picker.id !== previous
          ? { run, picker }
          : undefined;
      },
      60_000,
    );

  // A real scripted worker that keeps working for the whole proof holds the busy slot.
  const holder = await create('HOLDER-1', { slotId: BUSY_SLOT }, 900_000);
  await poll(
    'the holder working in its slot',
    async () => {
      const run = await readRun(holder);
      results.holder = {
        status: run.status,
        error: run.error,
        steps: run.steps,
        decisions: run.decisions,
      };
      assert.ok(!['blocked', 'failed'].includes(run.status), `holder ${run.status}: ${run.error}`);
      return run.status === 'monitoring' ? run : undefined;
    },
    60_000,
  );
  const queuedId = await create('QUEUED-1', { allowedSlots: [BUSY_SLOT] });
  const blockedId = await create('BLOCKED-1', { allowedSlots: [RESERVED_SLOT] });
  const queued = await waiting(queuedId, 'slot-finding');
  const blocked = await waiting(blockedId, 'blocked');
  const payload = queued.picker.payload as { queue?: unknown };
  assert.deepEqual(payload.queue, { slots: [{ slotId: BUSY_SLOT, runId: holder }], total: 1 });
  assert.equal((blocked.picker.payload as { queue?: unknown }).queue, undefined);
  assert.deepEqual(await inbox(), [blockedId], 'only the blocked run asks for a decision');
  results.beforeRestart = { queued: payload.queue, description: queued.picker.description };

  await connection.close();
  await stopProcess(gateway);
  connection = await startGateway(token);
  const resumed = await waiting(queuedId, 'slot-finding', queued.picker.id);
  assert.equal(
    resumed.run.decisions.find(({ id }) => id === queued.picker.id)?.resolvedAction,
    'superseded',
  );
  assert.equal((await readRun(holder)).status, 'monitoring', 'the holder kept working');
  results.afterRestart = { status: resumed.run.status, openPickers: 1 };

  // cdp.mjs resolves the 'proof' gateway profile from this home.
  process.env.FARMSLOT_HOME = home;
  const { cdp, probe, waitFor, shot, dismissNews, uiUrl } = await startProofBrowser({
    repo,
    root,
    output,
    gatewayUrl: url,
    secret: token,
    route: 'run',
    children: browserChildren,
  });
  // A cold Vite server can keep the first load past the helper's wait: wait for the shell.
  await cdp('goto', `run/${queuedId}`, '--new').catch((error: unknown) =>
    console.warn(String(error)),
  );
  await waitFor<boolean>(
    "return !!document.querySelector('.auth-card,#connection-form,.onboarding-connect,farm-app');",
    Boolean,
    'app shell',
  );
  await cdp('login', 'run');
  const page = (pageErrors = await watchPageErrors(uiUrl));
  // The signed-in page reloads under watch: every error it logs from here fails the proof.
  page.reload();

  const overflow =
    'const d=document.documentElement;const overflow=Math.max(d.scrollWidth,document.body.scrollWidth)-innerWidth;';
  const gate = `${overflow}const gate=all.find(e=>e.matches?.('.gate-section'));
    return gate?{width:innerWidth,overflow,queued:gate.classList.contains('queued-gate'),
      title:gate.querySelector('.gate-title')?.textContent.trim(),
      icon:!!gate.querySelector('.gate-icon'),
      marker:all.some(e=>e.matches?.('.decision-pending')),
      border:getComputedStyle(gate).borderTopColor,
      buttons:[...gate.querySelectorAll('button')].map(b=>b.textContent.trim()),
      header:all.filter(e=>/badge|status/.test(String(e.className))&&!e.children.length)
        .map(e=>e.textContent.trim()).filter(t=>/^(queued|blocked|slot-finding)/i.test(t))}:null;`;
  type Gate = {
    width: number;
    overflow: number;
    queued: boolean;
    title: string;
    icon: boolean;
    marker: boolean;
    buttons: string[];
    header: string[];
  };
  const rows = `${overflow}const text=all.filter(e=>e.matches?.('run-list')).map(e=>e.shadowRoot?.textContent??'').join(' ').replace(/\\s+/g,' ');
    return {width:innerWidth,overflow,queued:text.includes('Queued: waiting for ${BUSY_SLOT}'),
      blocked:/BLOCKED-1/.test(text)};`;
  for (const [width, height] of VIEWPORTS) {
    page.resize(width, height);
    const detail = async (runId: string, isQueued: boolean) => {
      await cdp('goto', `run/${runId}`).catch((error: unknown) => console.warn(String(error)));
      await dismissNews();
      const seen = await waitFor<Gate | null>(
        gate,
        (value) => value?.width === width && value.queued === isQueued,
        `${isQueued ? 'queued' : 'blocked'} detail ${width}`,
      );
      await probe("all.find(e=>e.matches?.('.gate-section'))?.scrollIntoView({block:'center'});");
      await shot(`${isQueued ? 'queued' : 'blocked'}-detail-${width}`);
      results[`${isQueued ? 'queued' : 'blocked'}Detail${width}`] = seen;
      assert.ok(seen!.overflow <= 0, `no horizontal overflow at ${width}`);
      assert.ok(seen!.buttons.includes('Abort Run'));
      assert.ok(seen!.buttons.some((label) => /^(Select a slot|Use )/.test(label)));
      assert.equal(seen!.icon, !isQueued);
      assert.equal(seen!.marker, !isQueued, 'pipeline decision marker');
      return seen!;
    };
    assert.match((await detail(queuedId, true)).title, /^Queued/);
    assert.match((await detail(blockedId, false)).title, /^No suitable slot/);
  }
  for (const [width, height] of VIEWPORTS) {
    page.resize(width, height);
    await cdp('eval', 'run', "location.hash='runs'");
    const list = async () =>
      (await cdp(
        'eval',
        'runs',
        `const walk=r=>[...r.querySelectorAll('*')].flatMap(e=>e.shadowRoot?[e,...walk(e.shadowRoot)]:[e]);const all=walk(document);${rows}`,
      )) as { width: number; overflow: number; queued: boolean; blocked: boolean };
    const seen = await poll(
      `run list at ${width}`,
      async () => {
        const value = await list();
        results[`list${width}`] = value;
        return value.width === width && value.queued && value.blocked ? value : undefined;
      },
      60_000,
    );
    assert.ok(seen.overflow <= 0, `no horizontal overflow at ${width}`);
    await cdp('screenshot', 'runs', path.join(output, `run-list-${width}.png`));
    await cdp('eval', 'runs', `location.hash='run/${queuedId}'`);
  }

  // A person aborts the queued run from its detail with real clicks.
  await waitFor<boolean>(
    "return all.some(e=>e.matches?.('.queued-gate .sp-actions button:last-of-type'));",
    Boolean,
    'abort button',
  );
  results.notices = await probe(
    "return all.filter(e=>e.matches?.('[aria-label*=otification],[title*=otification]')).map(e=>[e.getAttribute('aria-label')??e.title,e.textContent.trim()]);",
  );
  // Abort is a danger action: the second click confirms it.
  for (let click = 0; click < 2; click++)
    await cdp('click', 'run', 'run-detail >>> .queued-gate .sp-actions button:last-of-type');
  const aborted = await poll(
    'the queued run ended by Abort Run',
    async () => {
      const run = await readRun(queuedId);
      return ['cancelled', 'failed', 'done'].includes(run.status) ? run : undefined;
    },
    15_000,
  );
  results.aborted = {
    status: aborted.status,
    error: aborted.error,
    openPickers: openPickers(aborted).length,
  };
  assert.deepEqual(results.aborted, {
    status: 'failed',
    error: 'Aborted: no suitable slot',
    openPickers: 0,
  });
  await shot('queued-aborted');
  results.pageErrors = page.errors;
  assert.deepEqual(page.errors, [], 'no console errors or page exceptions');
  results.pass = true;
} catch (error) {
  results.pass = false;
  results.error = error instanceof Error ? error.stack : String(error);
  process.exitCode = 1;
} finally {
  await writeFile(path.join(output, 'result.json'), `${JSON.stringify(results, null, 2)}\n`);
  await cleanup();
  console.log(JSON.stringify({ pass: results.pass, output }, null, 2));
}
