// The private stack of prove-shell-redesign.mjs: a gateway on its own farm root with two machines,
// a local native host on the fixture runner, one waiting chat and a Co-Pilot named "lead".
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
import { sandboxGatewayIdentity } from '../../../scripts/lib/test-gateway-identity-source.mts';

import { pushDrops } from './drop-preview-proof-fixture.mjs';

const source = fileURLToPath(new URL('../../../', import.meta.url));
const port = Number(process.env.SHELL_PROOF_GATEWAY_PORT ?? 8853);
const uiPort = Number(process.env.SHELL_PROOF_UI_PORT ?? 5853);
const url = `ws://127.0.0.1:${port}`;
export const cdpPort = Number(process.env.FARMSLOT_CDP_PORT ?? 9323);
export const ui = `http://127.0.0.1:${uiPort}`;

/** Rejects on the first signal or after 15 minutes, so a stopped or stuck proof still cleans up. */
export const interrupted = new Promise((_, reject) => {
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'])
    process.once(signal, () => reject(new Error(`Stopped by ${signal}`)));
  setTimeout(() => reject(new Error('The proof took over 15 minutes')), 900_000).unref();
});
let stopping = false;
/** Startup calls this around each thing it opens: once cleanup has begun, nothing may stay open. */
export function assertRunning(release) {
  if (!stopping) return;
  release?.();
  throw new Error('The proof is stopping');
}

const temporary = realpathSync(mkdtempSync(path.join(tmpdir(), 'shell-proof-')));
process.once('exit', () => rmSync(temporary, { recursive: true, force: true }));
const home = path.join(temporary, 'home');
const root = path.join(temporary, 'root');
export const output = process.env.SHELL_PROOF_OUTPUT ?? path.join(temporary, 'browser');
for (const dir of [home, output, path.join(root, 'pool'), path.join(root, 'projects')])
  mkdirSync(dir, { recursive: true });
const fixture = setup();
process.once('exit', () => rmSync(fixture.cwd, { recursive: true, force: true }));
// The fixture runner records its input in its working directory, which can be this checkout.
const runner = path.join(fixture.cwd, 'codex');
writeFileSync(runner, readFileSync(runner, 'utf8').replace('\n', '\nprocess.chdir(__dirname);\n'));
// What the gateway looks for to accept FARMSLOT_ROOT.
for (const marker of ['CLAUDE.md', 'scripts/dev.sh', 'services/gateway/package.json']) {
  mkdirSync(path.dirname(path.join(root, marker)), { recursive: true });
  writeFileSync(path.join(root, marker), '');
}

// The Co-Pilot reports its checkout's HEAD, so the root is a repository with one commit.
const git = (...args) => assert.equal(spawnSync('git', ['-C', root, ...args]).status, 0, args[0]);
git('init', '-q');
git(
  ...['-c', 'user.name=Proof', '-c', 'user.email=proof@localhost', '-c', 'commit.gpgsign=false'],
  ...['commit', '-q', '--allow-empty', '-m', 'Proof root'],
);

// Two machines and two projects, so the filter bar has something to offer.
const slots = [
  ['proof-a', 'app-one', 'ready'],
  ['proof-b', 'app-two', 'held'],
].map(([machine, project, lifecycle]) => ({
  slot: `${machine}-1`,
  machine,
  project,
  platform: 'cli',
  ssh: 'OK',
  branch: 'main',
  session: `${machine}-1`,
  repo: path.join(root, project),
  agent: 'idle',
  enabled: true,
  mode: 'dispatch',
  dispatchable: false,
  lifecycle,
  phase: null,
  warm: false,
}));
writeFileSync(
  path.join(root, '.farm-status.json'),
  JSON.stringify({ checked_at: new Date().toISOString(), slots }),
);

// A shell started by a farm's gateway carries its settings; none of them may reach this one.
for (const name of Object.keys(process.env))
  if (/^(VITE_)?FARMSLOT_|^(GW_URL|GATEWAY_.*)$/.test(name)) delete process.env[name];
const env = {
  ...process.env,
  FARMSLOT_ROOT: root,
  FARMSLOT_HOME: home,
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

export async function until(read, label, timeout = 30_000) {
  const deadline = Date.now() + timeout;
  for (;;) {
    assertRunning();
    const value = await read();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`Timed out: ${label}`);
    await delay(50);
  }
}

let gateway;
async function startGateway() {
  const logFile = path.join(output, 'gateway.log');
  const fd = openSync(logFile, 'w');
  gateway = spawn(process.execPath, ['--import', 'tsx', 'services/gateway/src/index.ts'], {
    cwd: source,
    env,
    stdio: ['ignore', fd, fd],
  });
  closeSync(fd);
  const healthy = async () => {
    assert.equal(gateway.exitCode, null, `gateway exited, see ${logFile}`);
    try {
      return (await fetch(`http://127.0.0.1:${port}/health`)).ok;
    } catch (error) {
      if (error instanceof TypeError) return false; // Not listening yet.
      throw error;
    }
  };
  await until(healthy, 'gateway health', 180_000);
}

async function stopGateway() {
  if (!gateway || gateway.exitCode !== null) return;
  const exited = new Promise((resolve) => gateway.once('exit', resolve));
  gateway.kill('SIGTERM');
  await Promise.race([exited, delay(15_000)]);
  if (gateway.exitCode === null) gateway.kill('SIGKILL');
}

/** Returns the address of the chat the proof drives. */
export async function seed(client) {
  await pushDrops(client);
  const create = (name) =>
    until(
      () =>
        client
          .call('native.session.create', {
            runner: 'codex',
            cwd: fixture.cwd,
            approvalMode: 'ask',
            name,
          })
          .catch((error) => {
            // A busy machine can miss the host's start window; nothing was created, so ask again.
            if (/^NATIVE_(HOST|SOURCE)_UNAVAILABLE$/.test(error.code)) return null;
            throw error;
          }),
      'native host',
      90_000,
    );
  const say = async ({ session }, text, state) => {
    const target = { sessionId: session.id, executionNodeId: 'local' };
    const settled = (wanted) =>
      until(
        async () =>
          (await client.call('native.session.read', { ...target, limit: 1 })).session.state ===
          wanted,
        `${session.name} ${wanted}`,
      );
    await settled('idle');
    await client.call('native.session.send', { ...target, commandId: crypto.randomUUID(), text });
    await settled(state);
  };
  const chat = await create('shell-proof');
  const waiting = await create('needs-an-answer');
  await say(chat, 'farmslot://view/#drops?drop=proof-board', 'idle');
  await say(waiting, 'approval', 'waiting');
  await client.call('copilot.configure', { displayName: 'lead' });
  await client.call('copilot.start', { runner: 'codex' });
  return `#native?sessionId=${chat.session.id}&executionNodeId=local`;
}

const primaryNotes = ['MEMORY.md', 'SOUL.md', 'HANDOVER.md'].map((name) =>
  path.join(home, 'copilot-runtime', name),
);

/** Gives the primary Co-Pilot the notes it reads at start: memory, soul and handover. */
export function writePrimaryNotes() {
  for (const file of primaryNotes) writeFileSync(file, `Primary ${path.basename(file)}.\n`);
}

export const readPrimaryNotes = () => primaryNotes.map((file) => readFileSync(file, 'utf8'));

let starting;
let client;
/** Gateway, UI and seeded sessions; `client` is the operator's own connection. */
export async function startStack() {
  sandboxGatewayIdentity(home, url, hostname());
  const { createServer, preview } = await import('vite');
  assertRunning();
  process.env.FARMSLOT_DEV_UI_HMR = '0';
  process.env.GATEWAY_PORT = String(port);
  const handlers = process.listeners('SIGTERM');
  const configFile = path.join(source, 'apps/command-center/ui/vite.config.ts');
  // SHELL_PROOF_DIST=1 serves the built bundle, so its real chunks load, instead of the source.
  const created = process.env.SHELL_PROOF_DIST
    ? preview({
        configFile,
        logLevel: 'error',
        preview: { host: '127.0.0.1', port: uiPort, strictPort: true },
      })
    : createServer({
        configFile,
        cacheDir: path.join(temporary, 'vite-cache'),
        logLevel: 'error',
        define: { 'import.meta.env.VITE_FARMSLOT_DEV_GATEWAY_PORT': JSON.stringify('') },
        server: { host: '127.0.0.1', port: uiPort, strictPort: true, hmr: false },
      });
  const listening = created.then((server) => {
    // Vite exits the process on SIGTERM, which would skip the proof's cleanup.
    for (const listener of process.listeners('SIGTERM'))
      if (!handlers.includes(listener)) process.removeListener('SIGTERM', listener);
    assertRunning();
    return 'listen' in server ? server.listen() : server; // A preview is already listening.
  });
  starting = Promise.allSettled([created, listening]);
  const [vite] = await Promise.all([listening, startGateway()]);
  // A closing page can reset its proxied gateway socket; unhandled, that would skip the cleanup.
  vite.httpServer.on('connection', (socket) =>
    socket.on('error', (error) => {
      if (error.code !== 'ECONNRESET' && error.code !== 'EPIPE') throw error;
    }),
  );
  const token = JSON.parse(readFileSync(path.join(home, 'gateways.json'), 'utf8')).gateways.proof
    .secret;
  client = await new GatewayClient({ url, credential: { token }, timeout: 60_000 }).connect();
  return { client, token };
}

async function stopVite() {
  // Vite cannot close a server that is still opening its port, so wait for both steps. A start that
  // never finishes fails the proof instead, after the gateway has had its own 15 s to stop.
  const closed = starting?.then(([created]) => created.value?.close());
  let timer;
  const late = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('Vite did not stop within 20 s')), 20_000);
  });
  try {
    await Promise.race([closed, late]);
  } finally {
    clearTimeout(timer);
  }
}

export async function stopStack() {
  stopping = true;
  try {
    client?.close?.();
    await Promise.all([stopVite(), stopGateway()]);
  } finally {
    // The fixture runner runs from its own directory, outside the state root the stack stop scans.
    spawnSync('pkill', ['-f', fixture.cwd]);
    await stopNativeStack(fixture);
  }
}
