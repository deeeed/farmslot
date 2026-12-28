/**
 * Native chat queue, shortcut and card proof: a synthetic `claude` runner peer behind the real native host
 * and an in-process gateway; Command Center (Vite, this checkout) driven over CDP with real keys.
 *   focus      `/` outside any field focuses the composer;
 *   steer      the steer chord sends a message into the held turn, shown once;
 *   queue      three messages queued by keyboard behind a running turn show once each, in the
 *              queued strip only, and the composer stays free;
 *   drain      releasing the turn runs the queue in order and empties the strip;
 *   card-kept  a worker's queued message arriving under an unanswered choice card leaves it open;
 *   setting    a `client-setting` card changes nothing until Apply, which reaches a second tab; Undo
 *              restores the saved value and another admin's client hears nothing;
 *   narrow     at 390x844 the composer never scrolls sideways; a reply to a relay names its sender.
 * Isolated (temp FARMSLOT_HOME/root, own ports). Needs Agent Chrome CDP (FARMSLOT_CDP_PORT, 9323).
 *   TSX_TSCONFIG_PATH=services/gateway/tsconfig.json node --import tsx \
 *     scripts/runner-validation/gateway/native-chat-queue-cards.mts --out <dir> [--only <node,...>]
 */
import assert from 'node:assert/strict';
import { type ChildProcess, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { copyFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

import type { NativeSessionInfo } from '@farmslot/protocol';

import { proveClientSettingCard } from '../lib/client-setting-card-proof.mts';
import { startProofBrowser, watchPageErrors } from '../lib/command-center-proof-browser.mts';
import { freePort, startReaper } from '../lib/isolated-stack.mts';
import { proveNarrowComposer } from '../lib/narrow-composer-proof.mts';

const NODES = ['focus', 'steer', 'queue', 'drain', 'card-kept', 'setting', 'narrow'] as const;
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
const otherAdmin = auth.writer.createPrincipal(
  { type: 'person', displayName: 'Other admin' },
  roles,
  'other-admin',
);
const otherCredential = auth.writer.issueCredential(otherAdmin.id, 'Other client');
process.env.FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID = owner.id;

// The native supervisor is detached from the recipe's process group: if the proof is cancelled or
// killed, the reaper stops its group.
const reaper = startReaper();
const supervisorLock = path.join(root, 'native/lock/owner.json');
const watchSupervisor = setInterval(() => {
  if (!fs.existsSync(supervisorLock)) return;
  let owner: { pid: number };
  try {
    owner = JSON.parse(fs.readFileSync(supervisorLock, 'utf8')) as { pid: number };
  } catch (error) {
    // The supervisor may still be writing (or replacing) the file; poll again, never throw.
    const code = (error as NodeJS.ErrnoException).code;
    if (error instanceof SyntaxError || code === 'ENOENT') return;
    throw error;
  }
  clearInterval(watchSupervisor);
  reaper.group(owner.pid);
}, 100);
const results: Record<string, { pass: boolean; detail: unknown }> = {};
const children: ChildProcess[] = [];
let server: ReturnType<typeof createServer> | undefined;
let wss: ReturnType<typeof createWebSocketServer> | undefined;
type Connection = Awaited<ReturnType<InstanceType<typeof GatewayClient>['connect']>>;
let connection: Connection | undefined;
let otherConnection: Connection | undefined;
let session: NativeSessionInfo | undefined;
let runError: unknown;

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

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
  const signIn = async (secret: string) => {
    const grant = await auth.writer.exchangePersonCredential(secret, {
      deviceName: 'Queue RPC',
      deviceKind: 'cli',
    });
    const token = { token: grant.accessToken };
    return new GatewayClient({ url: gatewayUrl, credential: token, timeout: 60_000 }).connect();
  };
  connection = await signIn(credential.secret);
  const other = await signIn(otherCredential.secret);
  otherConnection = other;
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

  const route = `native?sessionId=${encodeURIComponent(session.id)}&executionNodeId=local`;
  const browser = await startProofBrowser({
    repo,
    root,
    output,
    gatewayUrl,
    secret: credential.secret,
    route,
    children,
  });
  const { cdp, probe, waitFor, shot, dismissNews } = browser;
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
  // A headless window is too short to show a card and the composer together.
  await cdp('viewport', route, '1280', '900');
  await waitFor<boolean>(
    "return all.some(e=>e.matches('[data-testid=native-message]'));",
    Boolean,
    'composer',
  );

  // Held until `drain` releases it and reports any failure, which must not end the process first.
  const held = sendTurn('Hold this turn open.', 400_000);
  held.catch(() => undefined);
  const release = async () => {
    await writeFile(path.join(workspace, 'release'), '');
    await held;
  };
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
    await release();
    // FIFO: each queued message shows once, in the order it was queued.
    return waitFor<QueueState>(
      queueState,
      (value) => {
        const at = messages.map((message) => value.bubbles.findIndex((b) => b.includes(message)));
        return (
          value.items.length === 0 &&
          at.every((index, i) => index >= 0 && (i === 0 || index > at[i - 1]!)) &&
          messages.every((message) => value.bubbles.filter((b) => b.includes(message)).length === 1)
        );
      },
      'queue drained in FIFO order, each message shown once',
    );
  });

  await check('card-kept', async () => {
    const worker = '[worker rev-1] review finished: 0 findings';
    // Answerable means its choices and Send: a locked card still leaves Dismiss enabled.
    const cardState = `const enabled=(id)=>all.filter(e=>e.matches('[data-testid='+id+']')&&!e.disabled).length;
       return {open:all.filter(e=>e.matches('[data-testid=native-interactive-card]')).length,
         options:enabled('interactive-choice-option'),submit:enabled('interactive-card-submit'),
         replaced:all.filter(e=>e.matches('[data-testid=native-interactive-card-replaced]')).length,
         worker:all.filter(e=>e.matches('article.user')).some(e=>e.textContent.includes(${JSON.stringify(worker)}))};`;
    type CardState = {
      open: number;
      options: number;
      submit: number;
      replaced: number;
      worker: boolean;
    };
    await sendTurn('Show a card.');
    await waitFor<CardState>(cardState, (value) => value.open === 1, 'open choice card');
    // A worker notification arrives the way `farmslot chat send --queue` delivers it: a user turn.
    await sendTurn(worker);
    // Only a snapshot that already shows the worker message can prove the card outlived it.
    await waitFor<CardState>(cardState, (value) => value.worker, 'worker message rendered');
    const open = await waitFor<CardState>(
      cardState,
      (value) => value.worker && value.open === 1 && value.options === 2 && value.replaced === 0,
      'card still open with both choices enabled after the worker message',
    );
    await dismissNews();
    await cdp('click', route, '[data-testid=interactive-choice-option]');
    const picked = await waitFor<CardState>(
      cardState,
      (value) => value.submit === 1,
      'picking a choice enables Send',
    );
    return { open, picked };
  });

  await check('setting', async () => {
    await release();
    return proveClientSettingCard({ browser, output, route, operator: client, other, sendTurn });
  });
  const page = await watchPageErrors(browser.uiUrl);
  await check('narrow', async () => {
    await release();
    return proveNarrowComposer({
      browser,
      page,
      output,
      route,
      session: { id: selection.sessionId, executionNodeId: selection.executionNodeId },
      sendTurn,
    });
  });
  page.close();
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
  await step(() => otherConnection?.close());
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
  clearInterval(watchSupervisor);
  await step(async () => {
    if (!fs.existsSync(supervisorLock)) return;
    const supervisor = JSON.parse(fs.readFileSync(supervisorLock, 'utf8')) as { pid: number };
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
    reaper.done();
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
