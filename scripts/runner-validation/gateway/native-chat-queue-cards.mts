/**
 * Native chat queue, shortcut and card proof: a synthetic Claude peer behind the real native host
 * and an in-process gateway; Command Center (Vite, this checkout) driven over CDP with real keys.
 *   focus      `/` outside any field focuses the composer;
 *   steer      the steer chord sends a message into the held turn, shown once;
 *   queue      three messages queued by keyboard behind a running turn show once each, in the
 *              queued strip only, and the composer stays free;
 *   drain      releasing the turn runs the queue in order and empties the strip;
 *   card-kept  a worker's queued message arriving under an unanswered choice card leaves it open.
 * Isolated (temp FARMSLOT_HOME/root, own ports). Needs Agent Chrome CDP (FARMSLOT_CDP_PORT, 9323).
 *   TSX_TSCONFIG_PATH=services/gateway/tsconfig.json node --import tsx \
 *     scripts/runner-validation/gateway/native-chat-queue-cards.mts --out <dir> [--only <node,...>]
 */
import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import { copyFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs, promisify } from 'node:util';

import type { NativeSessionInfo } from '@farmslot/protocol';

import { freePort } from '../lib/isolated-stack.mts';

const NODES = ['focus', 'steer', 'queue', 'drain', 'card-kept'] as const;
type ProofNode = (typeof NODES)[number];

const { values } = parseArgs({
  options: {
    out: { type: 'string', default: path.join(tmpdir(), 'native-chat-queue-cards') },
    only: { type: 'string' },
  },
});
const only = new Set(values.only ? values.only.split(',') : NODES);
const repo = fileURLToPath(new URL('../../../', import.meta.url));
const output = path.resolve(values.out);
await mkdir(output, { recursive: true });
const root = await mkdtemp(path.join(tmpdir(), 'native-chat-queue-cards-'));
const directories = ['scripts', 'services/gateway', 'pool', 'projects', 'bin', 'claude', 'home'];
for (const directory of [...directories, 'packages/agent-runtime'])
  await mkdir(path.join(root, directory), { recursive: true });
fs.symlinkSync(
  path.join(repo, 'packages/agent-runtime/scripts'),
  path.join(root, 'packages/agent-runtime/scripts'),
  'dir',
);
await writeFile(path.join(root, 'CLAUDE.md'), '# Isolated native chat queue proof\n');
await writeFile(path.join(root, 'scripts/dev.sh'), '#!/bin/sh\n');
await writeFile(path.join(root, 'services/gateway/package.json'), '{}');
await writeFile(
  path.join(root, 'pool/local.json'),
  JSON.stringify({ machine: 'local', project: 'proof', host: 'localhost', slots: [] }),
);
await writeFile(path.join(root, 'status.json'), JSON.stringify({ slots: [], summary: {} }));
const executable = path.join(root, 'bin/claude');
await copyFile(
  path.join(repo, 'scripts/runner-validation/fixtures/native-chat-queue-cards-claude.cjs'),
  executable,
);
fs.chmodSync(executable, 0o700);

const workspace = path.join(root, 'workspace');
await mkdir(workspace, { recursive: true });
Object.assign(process.env, {
  NODE_TEST_CONTEXT: '1',
  PATH: `${path.join(root, 'bin')}${path.delimiter}${process.env.PATH}`,
  CLAUDE_CONFIG_DIR: path.join(root, 'claude'),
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
delete process.env.CODEX_LB_API_KEY;

const { createGatewayAuthRuntime } = await import('../../../services/gateway/src/security/auth.js');
const { createWebSocketServer, initServerGlobals, resetServerGlobalsForTests } =
  await import('../../../services/gateway/src/server.js');
const { GatewayClient } = await import('../../../packages/cli/src/gateway-client.js');
const { NativeSessionClient } =
  await import('../../../packages/agent-runtime/src/native/client.js');

const auth = createGatewayAuthRuntime({ FARMSLOT_HOME: process.env.FARMSLOT_HOME });
const roles = [{ role: 'admin' as const, scope: { kind: 'global' as const } }];
const owner = auth.writer.createPrincipal(
  { type: 'service', displayName: 'Queue proof' },
  roles,
  'queue-proof',
);
const person = auth.writer.createPrincipal(
  { type: 'person', displayName: 'Queue operator' },
  roles,
  'queue-operator',
);
const credential = auth.writer.issueCredential(person.id, 'Queue browser');
process.env.FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID = owner.id;

const results: Record<string, { pass: boolean; detail: unknown }> = {};
const children: ChildProcess[] = [];
let server: ReturnType<typeof createServer> | undefined;
let wss: ReturnType<typeof createWebSocketServer> | undefined;
let connection: Awaited<ReturnType<InstanceType<typeof GatewayClient>['connect']>> | undefined;
let session: NativeSessionInfo | undefined;
let runError: unknown;

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const walk =
  "const walk=r=>[...r.querySelectorAll('*')].flatMap(e=>e.shadowRoot?[e,...walk(e.shadowRoot)]:[e]);const all=walk(document);";

const run = async () => {
  const native = new NativeSessionClient(path.join(root, 'native'));
  try {
    await native.warm();
  } catch (error) {
    // Under heavy host load the private host can take longer than the client's 10 s start
    // ceiling, then become ready. Wait for it once, then warm again; a second failure is real.
    const ready = path.join(root, 'native/ready.json');
    const deadline = Date.now() + 240_000;
    while (!fs.existsSync(ready) && Date.now() < deadline) await delay(250);
    if (!fs.existsSync(ready)) throw error;
    await native.warm();
  }
  server = createServer();
  wss = createWebSocketServer(server, auth);
  initServerGlobals();
  const gatewayPort = await freePort();
  const listening = server;
  await new Promise<void>((resolve) => listening.listen(gatewayPort, '127.0.0.1', resolve));
  const gatewayUrl = `ws://127.0.0.1:${gatewayPort}/ws`;
  const grant = await auth.writer.exchangePersonCredential(credential.secret, {
    deviceName: 'Queue RPC',
    deviceKind: 'cli',
  });
  connection = await new GatewayClient({
    url: gatewayUrl,
    credential: { token: grant.accessToken },
    timeout: 60_000,
  }).connect();
  const client = connection;
  session = (
    (await connection.call('native.session.create', {
      runner: 'claude',
      model: 'haiku',
      cwd: workspace,
      executionNodeId: 'local',
      mode: 'default',
      approvalMode: 'ask',
    })) as { session: NativeSessionInfo }
  ).session;
  const selection = { sessionId: session.id, executionNodeId: 'local' };
  await connection.call('native.session.subscribe', selection);
  /** Sends one prompt as another client would; resolves when the host completes its turn. */
  const sendTurn = async (text: string, timeoutMs = 60_000) => {
    let completed = false;
    const stopEvents = client.onEvent((frame: { event: string; payload: unknown }) => {
      if (frame.event !== 'native.session.delta') return;
      const payload = frame.payload as { page?: { events: { type: string }[] } };
      if (payload.page?.events.some((event) => event.type === 'turn.completed')) completed = true;
    });
    try {
      await client.call('native.session.send', {
        ...selection,
        commandId: crypto.randomUUID(),
        text,
      });
      const turnDeadline = Date.now() + timeoutMs;
      while (!completed) {
        assert.ok(Date.now() < turnDeadline, 'Timed out: turn completion');
        await delay(100);
      }
    } finally {
      stopEvents();
    }
  };
  await sendTurn('Say hello.');

  // The browser signs in with the person credential, as a person does: the page exchanges it
  // for an expiring device session.
  await writeFile(
    path.join(root, 'home/gateways.json'),
    JSON.stringify({
      gateways: { proof: { url: gatewayUrl, authMode: 'token', secret: credential.secret } },
    }),
  );
  const uiPort = await freePort();
  const env = {
    ...process.env,
    FARMSLOT_GATEWAY: gatewayUrl,
    FARMSLOT_GATEWAY_PROFILE: 'proof',
    FARMSLOT_UI_URL: `http://127.0.0.1:${uiPort}`,
    FARMSLOT_CDP_PORT: process.env.FARMSLOT_CDP_PORT ?? '9323',
  };
  const log = fs.openSync(path.join(output, 'vite.log'), 'w');
  const ui = spawn(
    process.execPath,
    [
      path.join(repo, 'node_modules/vite/bin/vite.js'),
      '--host',
      '127.0.0.1',
      '--port',
      String(uiPort),
      '--strictPort',
    ],
    {
      cwd: path.join(repo, 'apps/command-center/ui'),
      env: { ...env, VITE_FARMSLOT_GATEWAY_URL: gatewayUrl },
      stdio: ['ignore', log, log],
    },
  );
  children.push(ui);
  const uiDeadline = Date.now() + 120_000;
  for (;;) {
    try {
      if ((await fetch(env.FARMSLOT_UI_URL)).ok) break;
    } catch (error) {
      if (!(error instanceof TypeError)) throw error;
    }
    assert.equal(ui.exitCode, null, 'isolated UI exited');
    assert.ok(Date.now() < uiDeadline, 'isolated UI must start');
    await delay(300);
  }

  const cdpScript = path.join(repo, 'apps/command-center/scripts/cdp.mjs');
  // Asynchronous: the gateway runs in this process, and a synchronous child would stall it.
  const runFile = promisify(execFile);
  const cdp = async (...args: string[]): Promise<unknown> => {
    const text = (
      await runFile(process.execPath, [cdpScript, ...args], {
        cwd: repo,
        env,
        encoding: 'utf8',
        timeout: 60_000,
      })
    ).stdout.trim();
    if (!text) return null;
    try {
      return JSON.parse(text);
    } catch (error) {
      // The helper prints evaluated strings as plain text.
      if (!(error instanceof SyntaxError)) throw error;
      return text;
    }
  };
  const route = `native?sessionId=${encodeURIComponent(session.id)}&executionNodeId=local`;
  const probe = (body: string) => cdp('eval', route, `${walk}${body}`);
  const shot = (name: string) => cdp('screenshot', route, path.join(output, `${name}.png`));
  const waitFor = async <T,>(
    body: string,
    ok: (value: T) => boolean,
    label: string,
  ): Promise<T> => {
    const deadline = Date.now() + 90_000;
    let last: T | undefined;
    while (Date.now() < deadline) {
      last = (await probe(body)) as T;
      if (ok(last)) return last;
      await delay(300);
    }
    await shot(`timeout-${label.replace(/\W+/g, '-')}`);
    throw new Error(`${label}: ${JSON.stringify(last)}`);
  };
  // The What's-new card can open over the page at any point after sign-in; a person closes it.
  const dismissNews = async () => {
    if (
      await probe(
        "return all.some(e=>e.matches('whats-new-modal')&&e.shadowRoot?.querySelector('button.primary'));",
      )
    )
      await cdp('click', route, 'whats-new-modal >>> button.primary');
  };
  const click = async (selector: string) => {
    await dismissNews();
    await cdp('click', route, selector);
  };
  const check = async (node: ProofNode, prove: () => Promise<unknown>) => {
    if (!only.has(node)) return;
    try {
      results[node] = { pass: true, detail: await prove() };
      await shot(node);
    } catch (error) {
      results[node] = {
        pass: false,
        detail: error instanceof Error ? error.message : String(error),
      };
      await shot(`${node}-failed`);
    }
  };

  const view = 'native-session-view >>>';
  const composer = `${view} [data-testid=native-message]`;
  const queueState = `const view=all.find(e=>e.matches('native-session-view'));
     const root=view.shadowRoot??view;
     const items=[...root.querySelectorAll('[data-testid=native-queued-item]')].map(e=>e.textContent.replace(/\\s+/g,' ').trim());
     const bubbles=[...root.querySelectorAll('.timeline article.user')].map(e=>e.textContent.replace(/\\s+/g,' ').trim());
     const box=root.querySelector('[data-testid=native-message]');
     return {items,bubbles,draft:box?.value,disabled:box?.disabled,
       primary:root.querySelector('.actions button.primary')?.dataset.testid,
       secondary:root.querySelector('.actions button.secondary')?.dataset.testid};`;
  type QueueState = { items: string[]; bubbles: string[]; draft: string; disabled: boolean } & {
    primary?: string;
    secondary?: string;
  };
  const messages = ['first queued note', 'second queued note', 'third queued note'];

  // A cold Vite server on a loaded host can keep the first load past the helper's 5 s wait; the
  // tab keeps loading, so wait for the app shell below rather than fail the navigation.
  await cdp('goto', route, '--new').catch((error: unknown) => console.warn(String(error)));
  await waitFor<boolean>(
    "return !!document.querySelector('.auth-card,#connection-form,.onboarding-connect,farm-app');",
    Boolean,
    'app shell',
  );
  console.log('login', JSON.stringify(await cdp('login', route)));
  await cdp('goto', route).catch((error: unknown) => console.warn(String(error)));
  await cdp('focus', route);
  await waitFor<boolean>(
    "return all.some(e=>e.matches('[data-testid=native-message]'));",
    Boolean,
    'composer',
  );

  // Held until `drain` releases it and reports any failure, which must not end the process first.
  const held = sendTurn('Hold this turn open.', 400_000);
  held.catch(() => undefined);
  await waitFor<QueueState>(queueState, (value) => value.disabled === false, 'composer enabled');

  await check('focus', async () => {
    await dismissNews();
    await probe('document.activeElement?.blur();document.body.focus();return true;');
    await cdp('key', route, '/');
    return waitFor<{ focused: boolean; draft: string }>(
      `const box=all.find(e=>e.matches('[data-testid=native-message]'));
       const active=all.find(e=>e===box&&(e.getRootNode().activeElement===e));
       return {focused:!!active,draft:box.value};`,
      (value) => value.focused && value.draft === '',
      '`/` focuses the composer without typing a slash',
    );
  });

  await check('steer', async () => {
    // Whichever chord names Steer: the message joins the held turn instead of queueing.
    await cdp('fill', route, composer, 'steer note');
    const before = (await probe(queueState)) as QueueState;
    const chord = before.primary === 'native-steer' ? 'Meta+Enter' : 'Alt+Enter';
    assert.equal(
      before[chord === 'Meta+Enter' ? 'primary' : 'secondary'],
      'native-steer',
      'a steer action while the turn runs',
    );
    await cdp('key', route, chord);
    const state = await waitFor<QueueState>(
      queueState,
      (value) =>
        value.items.length === 0 &&
        value.bubbles.filter((bubble) => bubble.includes('steer note')).length === 1 &&
        value.draft === '',
      'steer joins the held turn, shown once',
    );
    return { chord, state };
  });

  await check('queue', async () => {
    const seen: QueueState[] = [];
    const chords: string[] = [];
    for (const [index, text] of messages.entries()) {
      await dismissNews();
      await cdp('fill', route, composer, text);
      const before = (await probe(queueState)) as QueueState;
      // Meta+Enter sends the primary action; Alt+Enter the other one. Queue is whichever names it.
      const chord =
        before.primary === 'native-send'
          ? 'Meta+Enter'
          : before.secondary === 'native-send'
            ? 'Alt+Enter'
            : '';
      assert.ok(chord, `a queue action while the turn runs: ${JSON.stringify(before)}`);
      chords.push(chord);
      await cdp('key', route, chord);
      seen.push(
        await waitFor<QueueState>(
          queueState,
          (value) =>
            value.items.length === index + 1 &&
            value.items.every((item, at) => item.includes(messages[at]!)) &&
            !value.bubbles.some((bubble) => messages.some((message) => bubble.includes(message))) &&
            value.draft === '' &&
            !value.disabled,
          `message ${index + 1} queued once, strip only, composer free`,
        ),
      );
    }
    return { chords, state: seen.at(-1) };
  });

  await check('drain', async () => {
    await writeFile(path.join(workspace, 'release'), '');
    await held;
    return waitFor<QueueState>(
      queueState,
      (value) =>
        value.items.length === 0 &&
        messages.every((message) => value.bubbles.filter((b) => b.includes(message)).length === 1),
      'queue drained in order, each message shown once',
    );
  });

  await check('card-kept', async () => {
    const cardState = `return {open:all.filter(e=>e.matches('[data-testid=native-interactive-card]')).length,
       replaced:all.filter(e=>e.matches('[data-testid=native-interactive-card-replaced]')).length,
       ack:all.filter(e=>e.matches('chat-message')).some(e=>e.textContent.includes('ack: '))};`;
    await sendTurn('Show a card.');
    await waitFor<{ open: number }>(cardState, (value) => value.open === 1, 'open choice card');
    // A worker notification arrives the way `farmslot chat send --queue` delivers it: a user turn.
    await sendTurn('[worker rev-1] review finished: 0 findings');
    return waitFor<{ open: number; replaced: number }>(
      `${cardState.replace('return {', 'const s={')}; const turns=all.filter(e=>e.matches('article.user')).length; return {...s,turns};`,
      (value) => value.open === 1 && value.replaced === 0,
      'card still open after the worker message',
    );
  });
};

try {
  await run();
} catch (error) {
  runError = error;
} finally {
  // Every step runs even when an earlier one fails; failures are rethrown together below.
  const teardownErrors: unknown[] = [];
  const step = async (action: () => unknown) => {
    try {
      await action();
    } catch (error) {
      teardownErrors.push(error);
    }
  };
  for (const child of children) await step(() => child.kill('SIGTERM'));
  await step(async () => {
    if (session && connection)
      await connection.call('native.session.close', {
        sessionId: session.id,
        executionNodeId: 'local',
      });
  });
  await step(() => connection?.close());
  await step(() => resetServerGlobalsForTests());
  await step(async () => {
    const sockets = wss;
    if (!sockets) return;
    for (const socket of sockets.clients) socket.terminate();
    await new Promise<void>((resolve) => sockets.close(() => resolve()));
  });
  await step(async () => {
    const listening = server;
    if (listening?.listening)
      await new Promise<void>((resolve) => listening.close(() => resolve()));
  });
  // The private native host outlives the gateway: stop the supervisor this root started.
  await step(async () => {
    const lock = path.join(root, 'native/lock/owner.json');
    if (!fs.existsSync(lock)) return;
    const supervisor = JSON.parse(fs.readFileSync(lock, 'utf8')) as { pid: number };
    const argv = execFileSync('ps', ['-p', String(supervisor.pid), '-o', 'command='], {
      encoding: 'utf8',
    });
    assert(argv.includes(path.join(root, 'native')));
    process.kill(supervisor.pid, 'SIGTERM');
    const deadline = Date.now() + 30_000;
    while (fs.existsSync(path.join(root, 'native/lock'))) {
      assert.ok(Date.now() < deadline, 'Timed out: private host cleanup');
      await delay(100);
    }
  });
  await writeFile(
    path.join(output, 'result.json'),
    JSON.stringify({ results, error: runError ? String(runError) : undefined }, null, 2),
  );
  const failed = Object.entries(results).filter(([, result]) => !result.pass);
  console.log(JSON.stringify({ results, output }, null, 2));
  // Keep the private root (credentials, native journals) only when a failure needs inspecting.
  if (runError !== undefined || failed.length || teardownErrors.length) {
    process.exitCode = 1;
    console.error(`kept ${root} for inspection`);
  } else await rm(root, { recursive: true, force: true });
  if (teardownErrors.length)
    throw new AggregateError(
      runError === undefined ? teardownErrors : [runError, ...teardownErrors],
      'Proof teardown failed',
    );
  if (runError !== undefined) throw runError;
  assert.equal(failed.length, 0, `Failed nodes: ${failed.map(([node]) => node).join(', ')}`);
  assert.equal(Object.keys(results).length, only.size, 'every selected node ran');
}
