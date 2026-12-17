/**
 * Refinement transport proof: a synthetic `claude` runner peer behind the real native host, an
 * in-process gateway and a private tmux server. No mocks; every call is a gateway RPC.
 *   default         an unset operator default reads Farmslot Chat (native);
 *   roadmap-native  roadmap.refine starts a Farmslot Chat session seeded with the prompt file;
 *   roadmap-resume  after a rename, refining again and refinementSession.get return that chat;
 *   persisted       a tmux default saved by one client is read by another;
 *   backlog-tmux    with the tmux default, backlog.refine starts the tmux terminal;
 *   tmux-kept       back on the Farmslot Chat default, the live tmux refinement is reopened.
 * Isolated (temp FARMSLOT_HOME/root, own port, own tmux socket).
 *   TSX_TSCONFIG_PATH=services/gateway/tsconfig.json node --import tsx \
 *     scripts/runner-validation/gateway/refinement-transport.mts --out <dir>
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { copyFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

import type {
  BacklogRefinementSessionGetResult,
  BacklogRefineResult,
  NativeSessionEvent,
  NativeSessionReadResult,
  RoadmapRefinementSessionGetResult,
  RoadmapRefineResult,
  SessionTransportSettings,
} from '@farmslot/protocol';

import { freePort, startReaper } from '../lib/isolated-stack.mts';

const NODES = [
  'default',
  'roadmap-native',
  'roadmap-resume',
  'persisted',
  'backlog-tmux',
  'tmux-kept',
] as const;
type ProofNode = (typeof NODES)[number];

const { values } = parseArgs({
  options: { out: { type: 'string', default: path.join(tmpdir(), 'refinement-transport') } },
});
const repo = fileURLToPath(new URL('../../../', import.meta.url));
const output = path.resolve(values.out);
await mkdir(output, { recursive: true });
const root = await mkdtemp(path.join(tmpdir(), 'refinement-transport-'));
for (const directory of ['scripts', 'services/gateway', 'pool', 'projects/proof', 'bin', 'claude'])
  await mkdir(path.join(root, directory), { recursive: true });
await mkdir(path.join(root, 'packages/agent-runtime'), { recursive: true });
fs.symlinkSync(
  path.join(repo, 'packages/agent-runtime/scripts'),
  path.join(root, 'packages/agent-runtime/scripts'),
  'dir',
);
await writeFile(path.join(root, 'CLAUDE.md'), '# Isolated refinement transport proof\n');
await writeFile(path.join(root, 'scripts/dev.sh'), '#!/bin/sh\n');
await writeFile(path.join(root, 'services/gateway/package.json'), '{}');
await writeFile(
  path.join(root, 'pool/local.json'),
  JSON.stringify({ machine: 'local', project: 'proof', host: 'localhost', slots: [] }),
);
await writeFile(
  path.join(root, 'projects/proof/project.json'),
  JSON.stringify({ name: 'proof', hooks: {}, review: { enabled: false } }),
);
await writeFile(path.join(root, 'status.json'), JSON.stringify({ slots: [], summary: {} }));
const executable = path.join(root, 'bin/claude');
await copyFile(
  path.join(repo, 'scripts/runner-validation/fixtures/native-chat-queue-cards-claude.cjs'),
  executable,
);
fs.chmodSync(executable, 0o700);

const tmuxDir = await mkdtemp(path.join(tmpdir(), 'rt-tmux-'));
delete process.env.TMUX;
delete process.env.TMUX_PANE;
Object.assign(process.env, {
  NODE_TEST_CONTEXT: '1',
  PATH: `${path.join(root, 'bin')}${path.delimiter}${process.env.PATH}`,
  TMUX_TMPDIR: tmuxDir,
  CLAUDE_CONFIG_DIR: path.join(root, 'claude'),
  FARMSLOT_ROOT: root,
  FARMSLOT_HOME: path.join(root, 'home'),
  FARMSLOT_POOL_DIR: path.join(root, 'pool'),
  FARMSLOT_PROJECTS_DIR: path.join(root, 'projects'),
  FARMSLOT_NATIVE_STATE_DIR: path.join(root, 'native'),
  FARMSLOT_ROADMAP_DIR: path.join(root, 'roadmap'),
  FARMSLOT_ROADMAP_REFINEMENT_PROMPT_DIR: path.join(root, 'roadmap-prompts'),
  FARMSLOT_BACKLOG_FILE: path.join(root, 'backlog.json'),
  FARMSLOT_BACKLOG_REFINEMENT_PROMPT_DIR: path.join(root, 'backlog-prompts'),
  FARMSLOT_DISPATCH_QUEUE_FILE: path.join(root, 'queue.json'),
  FARMSLOT_DISABLE_ORCHESTRATION: '1',
  FARMSLOT_DISABLE_RUN_ENGINE_START: '1',
  FARMSLOT_RUNS_DIR: path.join(root, 'runs'),
  FARMSLOT_TEST_STATUS_FILE: path.join(root, 'status.json'),
});

const { createGatewayAuthRuntime } = await import('../../../services/gateway/src/security/auth.js');
const { createWebSocketServer, initServerGlobals, resetServerGlobalsForTests } =
  await import('../../../services/gateway/src/server.js');
const { GatewayClient } = await import('../../../packages/cli/src/gateway-client.js');
const { NativeSessionClient } =
  await import('../../../packages/agent-runtime/src/native/client.js');

const auth = createGatewayAuthRuntime({ FARMSLOT_HOME: process.env.FARMSLOT_HOME });
const roles = [{ role: 'admin' as const, scope: { kind: 'global' as const } }];
const owner = auth.writer.createPrincipal(
  { type: 'service', displayName: 'Refinement proof' },
  roles,
  'refinement-proof',
);
const person = auth.writer.createPrincipal(
  { type: 'person', displayName: 'Refinement operator' },
  roles,
  'refinement-operator',
);
const credential = auth.writer.issueCredential(person.id, 'Refinement proof');
process.env.FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID = owner.id;

const reaper = startReaper();
const supervisorLock = path.join(root, 'native/lock/owner.json');
const results: Record<string, { pass: boolean; ms: number; detail: unknown }> = {};
const nativeSessions = new Set<string>();
let server: ReturnType<typeof createServer> | undefined;
let wss: ReturnType<typeof createWebSocketServer> | undefined;
type Connection = Awaited<ReturnType<InstanceType<typeof GatewayClient>['connect']>>;
const connections: Connection[] = [];
let runError: unknown;

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const tmuxHas = (session: string) => {
  try {
    execFileSync('tmux', ['has-session', '-t', `=${session}`], { stdio: 'ignore' });
    return true;
  } catch {
    // has-session exits 1 when the session is absent.
    return false;
  }
};

const run = async () => {
  const native = new NativeSessionClient(path.join(root, 'native'));
  try {
    await native.warm();
  } catch (error) {
    // Under heavy host load the private host can take longer than the client's start ceiling,
    // then become ready. Wait for it once, then warm again; a second failure is real.
    const ready = path.join(root, 'native/ready.json');
    const deadline = Date.now() + 240_000;
    while (!fs.existsSync(ready) && Date.now() < deadline) await delay(250);
    if (!fs.existsSync(ready)) throw error;
    await native.warm();
  }
  server = createServer();
  wss = createWebSocketServer(server, auth);
  initServerGlobals();
  const port = await freePort();
  const listening = server;
  await new Promise<void>((resolve) => listening.listen(port, '127.0.0.1', resolve));
  const connect = async (deviceName: string) => {
    const grant = await auth.writer.exchangePersonCredential(credential.secret, {
      deviceName,
      deviceKind: 'cli',
    });
    const connection = await new GatewayClient({
      url: `ws://127.0.0.1:${port}/ws`,
      credential: { token: grant.accessToken },
      timeout: 60_000,
    }).connect();
    connections.push(connection);
    return connection;
  };
  const operator = await connect('Refinement operator');
  const phone = await connect('Second client');
  const call = <T,>(method: string, params: unknown, client: Connection = operator) =>
    client.call(method, params) as Promise<T>;

  const check = async (node: ProofNode, prove: () => Promise<unknown>) => {
    const started = Date.now();
    try {
      results[node] = { pass: true, ms: 0, detail: await prove() };
    } catch (error) {
      results[node] = {
        pass: false,
        ms: 0,
        detail: error instanceof Error ? error.message : String(error),
      };
    }
    results[node]!.ms = Date.now() - started;
  };
  const transport = (client: Connection) =>
    call<SessionTransportSettings>('config.sessionTransport.get', {}, client);

  await check('default', async () => {
    const settings = await transport(operator);
    assert.deepEqual(settings, { defaultTransport: 'native', configured: false });
    return settings;
  });

  const { item: roadmapItem } = await call<{ item: { id: string; fileHash: string } }>(
    'roadmap.save',
    { item: { project: 'global', title: 'Chat refinement', stage: 'rough', body: 'Raw idea.' } },
  );
  let nativeSessionId = '';
  await check('roadmap-native', async () => {
    const refined = await call<RoadmapRefineResult>('roadmap.refine', {
      itemId: roadmapItem.id,
      launch: true,
      runner: 'claude',
      model: 'haiku',
    });
    assert.equal(refined.transport, 'native');
    assert.equal(refined.launched, true);
    assert.ok(refined.nativeSession, 'a Farmslot Chat session');
    assert.equal(tmuxHas(refined.tmuxSession), false, 'no tmux terminal');
    nativeSessionId = refined.nativeSession.sessionId;
    nativeSessions.add(nativeSessionId);
    const deadline = Date.now() + 60_000;
    for (;;) {
      const read = await call<NativeSessionReadResult>('native.session.read', {
        ...refined.nativeSession,
      });
      const transcript = JSON.stringify(read.events);
      if (transcript.includes('Refinement prompt file:') && transcript.includes('turn.completed')) {
        return { nativeSession: refined.nativeSession, promptPath: refined.promptPath };
      }
      assert.ok(Date.now() < deadline, 'Timed out: seeded refinement turn');
      await delay(100);
    }
  });

  await check('roadmap-resume', async () => {
    // The item stays bound to its chat when the operator renames it.
    await call('native.session.rename', {
      sessionId: nativeSessionId,
      executionNodeId: 'local',
      name: 'my refinement',
    });
    const again = await call<RoadmapRefineResult>('roadmap.refine', {
      itemId: roadmapItem.id,
      launch: true,
      runner: 'claude',
      model: 'haiku',
    });
    assert.equal(again.transport, 'native');
    assert.equal(again.launched, false);
    assert.equal(again.attachedExisting, true);
    assert.equal(again.nativeSession?.sessionId, nativeSessionId);
    const status = await call<RoadmapRefinementSessionGetResult>('roadmap.refinementSession.get', {
      itemId: roadmapItem.id,
    });
    assert.equal(status.exists, true);
    assert.equal(status.transport, 'native');
    assert.equal(status.nativeSession?.sessionId, nativeSessionId);
    const read = await call<NativeSessionReadResult>('native.session.read', again.nativeSession);
    // The prompt is sent once; a resume never reseeds the chat.
    const seeded = read.events.filter(
      (event: NativeSessionEvent) =>
        event.type === 'command.submitted' && event.text?.includes('Refinement prompt file:'),
    );
    assert.equal(seeded.length, 1);
    return status;
  });

  await check('persisted', async () => {
    await call('config.sessionTransport.set', { defaultTransport: 'tmux' });
    const seen = await transport(phone);
    assert.deepEqual(seen, { defaultTransport: 'tmux', configured: true });
    await assert.rejects(
      call('config.sessionTransport.set', { defaultTransport: 'screen' }),
      /native or tmux/,
    );
    return seen;
  });

  const { item: backlogItem } = await call<{ item: { id: string } }>('backlog.create', {
    project: 'proof',
    title: 'Terminal refinement',
    sourceKind: 'manual',
    flowType: 'dev',
  });
  let tmuxSession = '';
  await check('backlog-tmux', async () => {
    const refined = await call<BacklogRefineResult>('backlog.refine', {
      itemId: backlogItem.id,
      launch: true,
      runner: 'claude',
    });
    assert.equal(refined.transport, 'tmux');
    assert.equal(refined.launched, true);
    assert.equal(refined.nativeSession, undefined);
    assert.equal(tmuxHas(refined.tmuxSession), true);
    tmuxSession = refined.tmuxSession;
    return { tmuxSession, tmuxWorker: refined.tmuxWorker };
  });

  await check('tmux-kept', async () => {
    await call('config.sessionTransport.set', { defaultTransport: 'native' });
    assert.equal((await transport(phone)).defaultTransport, 'native');
    const reopened = await call<BacklogRefineResult>('backlog.refine', {
      itemId: backlogItem.id,
      launch: true,
      runner: 'claude',
    });
    assert.equal(reopened.transport, 'tmux');
    assert.equal(reopened.launched, false);
    assert.equal(reopened.attachedExisting, true);
    assert.equal(reopened.tmuxSession, tmuxSession);
    const status = await call<BacklogRefinementSessionGetResult>('backlog.refinementSession.get', {
      itemId: backlogItem.id,
    });
    assert.equal(status.transport, 'tmux');
    assert.equal(status.exists, true);
    return status;
  });
};

try {
  await run();
} catch (error) {
  runError = error;
} finally {
  const teardownErrors: unknown[] = [];
  const step = async (action: () => unknown) => {
    try {
      await action();
    } catch (error) {
      teardownErrors.push(error);
    }
  };
  for (const sessionId of nativeSessions)
    await step(() =>
      connections[0]?.call('native.session.close', { sessionId, executionNodeId: 'local' }),
    );
  for (const connection of connections) await step(() => connection.close());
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
  await step(() => {
    // The proof's private tmux server; absent when no terminal was started.
    const socket = path.join(tmuxDir, `tmux-${process.getuid?.() ?? 0}`, 'default');
    if (fs.existsSync(socket)) execFileSync('tmux', ['kill-server'], { stdio: 'ignore' });
  });
  // The private native host outlives the gateway: stop the supervisor this root started.
  await step(async () => {
    if (!fs.existsSync(supervisorLock)) return;
    const supervisor = JSON.parse(fs.readFileSync(supervisorLock, 'utf8')) as { pid: number };
    const argv = execFileSync('ps', ['-p', String(supervisor.pid), '-o', 'command='], {
      encoding: 'utf8',
    });
    assert(argv.includes(path.join(root, 'native')));
    reaper.group(supervisor.pid);
    process.kill(supervisor.pid, 'SIGTERM');
    const deadline = Date.now() + 30_000;
    while (fs.existsSync(path.join(root, 'native/lock'))) {
      assert.ok(Date.now() < deadline, 'Timed out: private host cleanup');
      await delay(100);
    }
  });
  reaper.done();
  await writeFile(
    path.join(output, 'result.json'),
    JSON.stringify({ results, error: runError ? String(runError) : undefined }, null, 2),
  );
  const failed = Object.entries(results).filter(([, result]) => !result.pass);
  console.log(JSON.stringify({ results, output }, null, 2));
  if (runError !== undefined || failed.length || teardownErrors.length) {
    process.exitCode = 1;
    console.error(`kept ${root} for inspection`);
  } else {
    await rm(root, { recursive: true, force: true });
    await rm(tmuxDir, { recursive: true, force: true });
  }
  if (teardownErrors.length)
    throw new AggregateError(
      runError === undefined ? teardownErrors : [runError, ...teardownErrors],
      'Proof teardown failed',
    );
  if (runError !== undefined) throw runError;
  assert.equal(failed.length, 0, `Failed nodes: ${failed.map(([node]) => node).join(', ')}`);
  assert.equal(Object.keys(results).length, NODES.length, 'every node ran');
}
