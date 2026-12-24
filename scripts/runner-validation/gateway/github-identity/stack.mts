// The isolated farm of the GitHub identity proof: private home, store, ports and GitHub, the real
// gateway process and the checkout's own CLI. Nothing here reads the operator's farm.
import assert from 'node:assert/strict';
import { type ChildProcess, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { createServer } from 'node:net';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

import type { CredentialStore } from '@farmslot/credential-store';
import { isRecord, Methods, parsePersonSessionGrant } from '@farmslot/protocol';

import {
  GatewayClient,
  type GatewayConnection,
} from '../../../../packages/cli/src/gateway-client.js';
import {
  FakeGitHub,
  FIXTURE_TOKEN,
} from '../../../../services/gateway/src/github-identity/fake-github.test-support.js';

export const source = fileURLToPath(new URL('../../../../', import.meta.url));
export const root = fs.realpathSync(fs.mkdtempSync('/tmp/ghid-'));
export const output = process.env.GITHUB_IDENTITY_PROOF_OUTPUT ?? path.join(root, 'output');
const home = path.join(root, 'home');
export const farmHome = path.join(home, '.farmslot');
export const farm = path.join(root, 'farm');
export const storeFile = path.join(farmHome, 'credentials.json');
export const children: ChildProcess[] = [];
export const results: Record<string, unknown> = {};
const started = Date.now();
export const pass = (check: string, detail: unknown = true) => {
  results[check] = detail;
  console.log(`[${((Date.now() - started) / 1000).toFixed(1)}s] PASS ${check}`);
};

for (const name of Object.keys(process.env))
  if (
    /^(VITE_)?FARMSLOT_|^(TSX_TSCONFIG_PATH|TMUX|TMUX_PANE|GH_TOKEN|GITHUB_TOKEN|GW_URL|GATEWAY_.*)$/.test(
      name,
    )
  )
    delete process.env[name];

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert(address && typeof address === 'object');
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return address.port;
}

export async function until<T>(
  read: () => Promise<T> | T,
  label: string,
  timeout = 30_000,
): Promise<NonNullable<T>> {
  const deadline = Date.now() + timeout;
  for (;;) {
    const value = await read();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`Timed out: ${label}`);
    await delay(100);
  }
}

export const github = new FakeGitHub();
github.installed = false;
await github.listen();
export const port = await freePort();
export const uiPort = await freePort();
export const cdpPort = await freePort();
export const http = `http://127.0.0.1:${port}`;
export const ui = `http://127.0.0.1:${uiPort}/`;
export const env: NodeJS.ProcessEnv = {
  ...process.env,
  HOME: home,
  FARMSLOT_HOME: farmHome,
  FARMSLOT_ROOT: farm,
  FARMSLOT_POOL_DIR: path.join(farm, 'pool'),
  FARMSLOT_PROJECTS_DIR: path.join(farm, 'projects'),
  FARMSLOT_RUNS_DIR: path.join(farm, 'runs'),
  FARMSLOT_NATIVE_STATE_DIR: path.join(root, 'native'),
  FARMSLOT_DISABLE_RUN_ENGINE_START: '1',
  FARMSLOT_GITHUB_API_URL: github.url,
  FARMSLOT_GITHUB_FIXTURE_TOKEN: FIXTURE_TOKEN,
  GATEWAY_HOST: '127.0.0.1',
  GATEWAY_PORT: String(port),
  TMUX_TMPDIR: path.join(root, 'tmux'),
};

for (const dir of ['pool', 'projects/app', 'runs', 'scripts', 'services/gateway'])
  fs.mkdirSync(path.join(farm, dir), { recursive: true });
for (const dir of [farmHome, output, path.join(root, 'tmux'), path.join(root, 'native')])
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
fs.writeFileSync(path.join(farm, 'CLAUDE.md'), '# GitHub identity proof\n');
fs.writeFileSync(path.join(farm, 'scripts/dev.sh'), '#!/bin/sh\n');
fs.writeFileSync(path.join(farm, 'services/gateway/package.json'), '{}');
fs.writeFileSync(path.join(farm, '.farm-status.json'), '{"slots":[]}');
fs.writeFileSync(
  path.join(farm, 'projects/app/project.json'),
  JSON.stringify({ name: 'app', defaultBranch: 'main', ci: { repo: 'acme/app' } }),
);

export const sha = (file: string) =>
  createHash('sha256').update(fs.readFileSync(file)).digest('hex');
export const readStore = (file = storeFile): CredentialStore =>
  JSON.parse(fs.readFileSync(file, 'utf8'));

export function start(name: string, entry: string, childEnv: NodeJS.ProcessEnv): ChildProcess {
  const fd = fs.openSync(path.join(output, `${name}.log`), 'a');
  const child = spawn(process.execPath, ['--import', 'tsx', entry], {
    cwd: source,
    env: { TSX_TSCONFIG_PATH: path.join(source, 'services/gateway/tsconfig.json'), ...childEnv },
    stdio: ['ignore', fd, fd],
  });
  fs.closeSync(fd);
  children.push(child);
  return child;
}

export async function stop(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode) return;
  const exited = new Promise((resolve) => child.once('exit', resolve));
  child.kill('SIGTERM');
  await Promise.race([exited, delay(15_000)]);
  if (child.exitCode === null && !child.signalCode) child.kill('SIGKILL');
}

export async function startGateway(extra: NodeJS.ProcessEnv = {}): Promise<ChildProcess> {
  const gateway = start('gateway', 'services/gateway/src/index.ts', { ...env, ...extra });
  await until(
    async () => {
      assert.equal(gateway.exitCode, null, `gateway exited, see ${output}/gateway.log`);
      try {
        return (await fetch(`${http}/health`)).ok;
      } catch (error) {
        if (error instanceof TypeError) return false; // Not listening yet.
        throw error;
      }
    },
    'gateway health',
    120_000,
  );
  return gateway;
}

/** The checkout's Command Center on its own port, pointed at the proof's gateway. */
export async function startCommandCenter() {
  Object.assign(process.env, { GATEWAY_PORT: String(port), FARMSLOT_DEV_UI_HMR: '0' });
  const vite = await import('vite');
  const server = await vite.createServer({
    configFile: path.join(source, 'apps/command-center/ui/vite.config.ts'),
    logLevel: 'error',
    cacheDir: path.join(root, 'vite-cache'),
    define: { 'import.meta.env.VITE_FARMSLOT_DEV_GATEWAY_PORT': JSON.stringify('') },
    server: { host: '127.0.0.1', port: uiPort, strictPort: true, hmr: false },
  });
  await server.listen();
  server.httpServer?.on('connection', (socket) =>
    socket.on('error', (error: NodeJS.ErrnoException) => {
      if (error.code !== 'ECONNRESET' && error.code !== 'EPIPE') throw error;
    }),
  );
  return server;
}

interface Cli {
  code: number | null;
  stdout: string;
  stderr: string;
}

/** The checkout's own CLI. `onLine` sees each address it would open in a browser. */
export async function cli(
  args: string[],
  extra: NodeJS.ProcessEnv = {},
  onUrl?: (url: string) => void,
  stdin?: string,
) {
  const child = spawn(process.execPath, ['--import', 'tsx', 'packages/cli/src/entry.ts', ...args], {
    cwd: source,
    env: {
      ...env,
      TSX_TSCONFIG_PATH: path.join(source, 'packages/cli/tsconfig.json'),
      ...extra,
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  child.stdin.end(stdin);
  children.push(child);
  const result: Cli = { code: null, stdout: '', stderr: '' };
  let seen = 0;
  child.stdout.on('data', (chunk: Buffer) => (result.stdout += chunk.toString()));
  child.stderr.on('data', (chunk: Buffer) => {
    result.stderr += chunk.toString();
    const urls = [...result.stderr.matchAll(/^ {2}(http\S+)\n/gmu)].map((match) => match[1]);
    for (const url of urls.slice(seen)) onUrl?.(url);
    seen = urls.length;
  });
  result.code = await new Promise((resolve) => child.once('close', resolve));
  return result;
}

/** A client that has not signed in. */
export const anonymous = () =>
  new GatewayClient({ url: http.replace('http', 'ws'), credential: null, timeout: 20_000 });

export const tokenOf = async (secret: Record<string, unknown>) =>
  parsePersonSessionGrant(
    await anonymous().call(Methods.AUTH_SESSION_EXCHANGE, {
      ...secret,
      deviceName: 'Proof',
      deviceKind: 'cli',
    }),
  );

export async function client(token: string): Promise<GatewayConnection> {
  const url = http.replace('http', 'ws');
  return new GatewayClient({ url, credential: { token }, timeout: 20_000 }).connect();
}

/** What the gateway tells a client it offers, from its own connect reply. */
export async function capabilities(token: string): Promise<Record<string, unknown>> {
  const reply = await anonymous().call(Methods.AUTH_CONNECT, { clientKind: 'ui', token });
  assert.ok(isRecord(reply) && isRecord(reply.capabilities), 'connected');
  return reply.capabilities;
}

/** The error code a call or connection was refused with. */
export async function refusal(attempt: Promise<unknown>): Promise<string> {
  try {
    await attempt;
  } catch (error) {
    return isRecord(error) && typeof error.code === 'string' ? error.code : String(error);
  }
  return 'accepted';
}
