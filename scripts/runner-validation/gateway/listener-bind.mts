// Starts real compiled gateways on spare ports and temporary homes and proves how they bind:
// loopback first, a missing remote address waited for, a taken port fatal, pairing from the open
// sockets, wss:// on loopback too. On macOS it also reinstalls a gateway through real launchd,
// under a throwaway label and LaunchAgents directory, over a plist with hand-added values.
//
//   node scripts/build-dist-atomic.mjs . @farmslot/gateway
//   TSX_TSCONFIG_PATH=services/gateway/tsconfig.json node --import tsx \
//     scripts/runner-validation/gateway/listener-bind.mts <new evidence directory>
//
// LISTENER_PROOF_CASE=<name> runs one case.
import assert from 'node:assert/strict';
import { type ChildProcess, execFileSync, spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { closeSync, openSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import https from 'node:https';
import { createServer } from 'node:net';
import { networkInterfaces, tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

import { Command } from 'commander';

import type {
  GatewayListener,
  GatewayListenInfo,
  GatewayStatusResult,
  PairingCandidatesResult,
} from '@farmslot/protocol';

import { registerServiceSubcommands } from '../../../packages/cli/src/commands/gateway.js';
import type { GatewayConnection } from '../../../packages/cli/src/gateway-client.js';
import {
  gatewayPlistPath,
  gatewayServiceLabel,
  renderGatewayPlist,
  type ServiceHost,
  systemServiceHost,
} from '../../../packages/cli/src/gateway-service.js';
import { gatewayListenChecks } from '../../../packages/cli/src/onboarding/doctor-gateway-listen.js';
import { plistEnvironment } from '../../../packages/cli/src/plist-xml.js';
import { serviceBuildState } from '../../../packages/cli/src/prod-runtime.js';
import { testGatewayIdentity } from '../../lib/test-gateway-identity-source.mjs';
import {
  cleanupOnExit,
  connectGateway,
  freePort,
  poll,
  startReaper,
  stopProcess,
} from '../lib/isolated-stack.mjs';

const root = path.resolve(fileURLToPath(new URL('../../../', import.meta.url)));
assert(process.argv[2], 'Pass a new evidence directory');
const evidence = path.resolve(process.argv[2]);
await mkdir(path.dirname(evidence), { recursive: true });
await mkdir(evidence, { mode: 0o700 });
assert.equal(
  serviceBuildState(root, 'gateway'),
  'current',
  'Build first: node scripts/build-dist-atomic.mjs . @farmslot/gateway',
);

/** TEST-NET-3 (RFC 5737): no machine has this address. */
const ABSENT = '203.0.113.7';
const DNS_NAME = 'farmslot-proof.tail0.ts.net';
const SERVE_URL = `wss://${DNS_NAME}:7843/ws`;
const external = Object.values(networkInterfaces())
  .flatMap((entries) => entries ?? [])
  .filter((entry) => entry.family === 'IPv4' && !entry.internal)
  .map((entry) => entry.address);
const isTailnet = (ip: string) => /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(ip);
const remote = external.find(isTailnet) ?? external[0] ?? '';
assert(remote, 'This proof needs a network interface');
const others = external.filter((ip) => ip !== remote);

const fixture = await mkdtemp(path.join(tmpdir(), 'listener-bind-'));
const reaper = startReaper();
reaper.path(fixture);
const gateways: ChildProcess[] = [];
const connections: GatewayConnection[] = [];
const PROOF_LABEL = 'com.farmslot.gateway.listener-proof';
const proofJob = `gui/${process.getuid?.()}/${PROOF_LABEL}`;
let launchdUsed = false;
const cleanup = cleanupOnExit(async () => {
  await Promise.allSettled(connections.map((connection) => connection.close()));
  if (launchdUsed) spawnSync('launchctl', ['bootout', proofJob]);
  const stopped = await Promise.allSettled(gateways.map(stopProcess));
  await rm(fixture, { recursive: true, force: true });
  reaper.done();
  for (const result of stopped) if (result.status === 'rejected') throw result.reason;
});

const baseEnv: NodeJS.ProcessEnv = Object.fromEntries(
  Object.entries(process.env).filter(
    ([key]) => !/^(FARMSLOT_|GATEWAY_|GW_URL|TMUX|LITELLM_|NODE_OPTIONS|TSX_)/.test(key),
  ),
);

/** Settings that keep a gateway on its own files. */
async function isolatedDirs(dir: string): Promise<Record<string, string>> {
  for (const name of ['home', 'pool', 'projects', 'runs', 'bin'])
    await mkdir(path.join(dir, name), { recursive: true });
  return {
    FARMSLOT_PROJECTS_DIR: path.join(dir, 'projects'),
    FARMSLOT_POOL_DIR: path.join(dir, 'pool'),
    FARMSLOT_RUNS_DIR: path.join(dir, 'runs'),
    FARMSLOT_DISPATCH_QUEUE_FILE: path.join(dir, 'queue.json'),
    FARMSLOT_DISABLE_ORCHESTRATION: '1',
    FARMSLOT_DISPATCH_PRESSURE_ADMISSION: 'off',
  };
}

interface Started {
  port: number;
  child: ChildProcess;
  log: string;
  token: string;
}

async function startGateway(
  name: string,
  host: string,
  port: number,
  extra: NodeJS.ProcessEnv = {},
): Promise<Started> {
  const dir = path.join(fixture, name);
  const dirs = await isolatedDirs(dir);
  // Tailscale Serve sends its HTTPS port to loopback, as on a machine that runs it.
  const status = JSON.stringify({ Self: { DNSName: `${DNS_NAME}.` } });
  const serve = JSON.stringify({
    TCP: { 7843: { HTTPS: true } },
    Web: { [`${DNS_NAME}:7843`]: { Handlers: { '/': { Proxy: `http://127.0.0.1:${port}` } } } },
  });
  await writeFile(
    path.join(dir, 'bin/tailscale'),
    `#!/bin/sh\nif [ "$1" = status ]; then echo '${status}'; else echo '${serve}'; fi\n`,
    { mode: 0o755 },
  );
  // What marks a directory as a Farmslot checkout.
  await mkdir(path.join(dir, 'services/gateway'), { recursive: true });
  await writeFile(path.join(dir, 'package.json'), '{"name":"farmslot","private":true}');
  await writeFile(path.join(dir, 'services/gateway/package.json'), '{}');
  await writeFile(path.join(dir, 'CLAUDE.md'), '# Listener proof\n');
  for (const name of ['scripts', 'packages'])
    await symlink(path.join(root, name), path.join(dir, name));
  const token = testGatewayIdentity(path.join(dir, 'home'));
  const log = path.join(evidence, `${name}.log`);
  const fd = openSync(log, 'w', 0o600);
  const child = spawn(process.execPath, [path.join(root, 'services/gateway/dist/index.js')], {
    cwd: dir,
    detached: true,
    stdio: ['ignore', fd, fd],
    env: {
      ...baseEnv,
      ...dirs,
      PATH: `${path.join(dir, 'bin')}:${baseEnv.PATH}`,
      FARMSLOT_ROOT: dir,
      FARMSLOT_HOME: path.join(dir, 'home'),
      GATEWAY_HOST: host,
      GATEWAY_PORT: String(port),
      ...extra,
    },
  });
  closeSync(fd);
  gateways.push(child);
  reaper.group(child.pid);
  return { port, child, log, token };
}

async function connect(gateway: Started): Promise<GatewayConnection> {
  const connection = await connectGateway({
    url: `ws://127.0.0.1:${gateway.port}`,
    token: gateway.token,
    gateway: gateway.child,
    log: gateway.log,
    budgetMs: 60_000,
  });
  connections.push(connection);
  return connection;
}

async function health(address: string, port: number): Promise<GatewayListenInfo> {
  const response = await fetch(`http://${address}:${port}/health`, {
    signal: AbortSignal.timeout(3000),
  });
  assert.equal(response.status, 200, `/health on ${address}:${port}`);
  const { listen } = (await response.json()) as { listen?: GatewayListenInfo };
  assert(listen, '/health reports the listeners');
  return listen;
}

function healthTls(address: string, port: number): Promise<number | undefined> {
  return new Promise((resolve, reject) => {
    https
      .get(
        { host: address, port, path: '/health', rejectUnauthorized: false, timeout: 3000 },
        (response) => {
          response.resume();
          resolve(response.statusCode);
        },
      )
      .on('error', reject);
  });
}

const exitCode = ({ child }: Started) =>
  poll('the gateway to exit', async () => child.exitCode ?? undefined, 30_000);
const states = (listeners: GatewayListener[] | undefined) =>
  listeners?.map(({ tls, host, state }) => `${tls ? 'wss' : 'ws'} ${host} ${state}`);
const candidates = async (connection: GatewayConnection) =>
  (await connection.call<PairingCandidatesResult>('pairing.candidates', {})).candidates.map(
    ({ gatewayUrl }) => gatewayUrl,
  );

/** A bind on one interface: loopback and that interface answer, nothing else does. */
async function narrowBind() {
  const [cert, key] = [path.join(fixture, 'cert.pem'), path.join(fixture, 'key.pem')];
  const names = `subjectAltName=DNS:localhost,IP:127.0.0.1,IP:${remote}`;
  execFileSync(
    'openssl',
    `req -x509 -newkey rsa:2048 -nodes -days 1 -subj /CN=listener-proof -addext ${names}`
      .split(' ')
      .concat(['-keyout', key, '-out', cert]),
    { stdio: 'pipe' },
  );
  const [port, tlsPort] = [await freePort(), await freePort()];
  const gateway = await startGateway('narrow', remote, port, {
    FARMSLOT_GATEWAY_TLS_CERT: cert,
    FARMSLOT_GATEWAY_TLS_KEY: key,
    FARMSLOT_GATEWAY_TLS_PORT: String(tlsPort),
  });
  const connection = await connect(gateway);
  const expected = [
    'ws 127.0.0.1 listening',
    `ws ${remote} listening`,
    'wss 127.0.0.1 listening',
    `wss ${remote} listening`,
  ];
  // The wss:// sockets open right after the ws:// ones this connection used.
  const listen = await poll(
    'every listener',
    async () => {
      const status = await connection.call<GatewayStatusResult>('gateway.status', {});
      return status.listen?.tlsPort ? status.listen : undefined;
    },
    10_000,
  );
  assert.deepEqual(states(listen.listeners), expected);
  assert.deepEqual([listen.host, listen.tlsPort], [remote, tlsPort]);
  for (const address of ['127.0.0.1', remote]) {
    await health(address, port);
    assert.equal(await healthTls(address, tlsPort), 200, `wss ${address}`);
  }
  for (const bound of [port, tlsPort])
    assert.deepEqual(
      systemServiceHost()
        .listeners(bound)
        .map(({ pid, address }) => [pid, address])
        .sort(),
      [
        [gateway.child.pid, '127.0.0.1'],
        [gateway.child.pid, remote],
      ].sort(),
      'the process holds no other socket on the port',
    );
  // Refused on a LAN address; a VPN interface may drop the connection instead.
  await Promise.all(
    others.map((address) =>
      assert.rejects(
        fetch(`http://${address}:${port}/health`, { signal: AbortSignal.timeout(2000) }),
        `${address}:${port} must not answer`,
      ),
    ),
  );
  const urls = await candidates(connection);
  assert(urls.includes(SERVE_URL), 'the Tailscale Serve URL is offered');
  assert(urls.includes(`ws://${remote}:${port}/ws`));
  for (const address of others) assert(!urls.some((url) => url.includes(address)));
  return { bind: remote, closed: others, listeners: expected, pairing: urls };
}

/**
 * Starts a gateway on a name that resolves to ABSENT until `appear` gives it the real address. With
 * `loseFirstBind` the address is gone again when the gateway first binds it.
 */
async function startLate(log: string, loseFirstBind = false) {
  const name = `${log}.farmslot-proof.test`;
  const answer = path.join(fixture, `${log}-address`);
  await writeFile(answer, ABSENT);
  const resolver = path.join(fixture, `${log}-resolver.mjs`);
  await writeFile(
    resolver,
    `import dns from 'node:dns';
import { readFileSync } from 'node:fs';
import net from 'node:net';
const listen = net.Server.prototype.listen;
let lose = ${loseFirstBind};
net.Server.prototype.listen = function (port, host, ...rest) {
  const lost = lose && host === ${JSON.stringify(remote)} && port === Number(process.env.GATEWAY_PORT);
  if (lost) lose = false;
  return listen.call(this, port, lost ? ${JSON.stringify(ABSENT)} : host, ...rest);
};
const lookup = dns.lookup;
dns.lookup = (name, options, callback) => {
  if (name !== ${JSON.stringify(name)}) return lookup(name, options, callback);
  const done = callback ?? options;
  const address = readFileSync(${JSON.stringify(answer)}, 'utf8');
  process.nextTick(() =>
    options.all ? done(null, [{ address, family: 4 }]) : done(null, address, 4),
  );
};
`,
  );
  const gateway = await startGateway(log, name, await freePort(), {
    NODE_OPTIONS: `--import=${resolver}`,
  });
  return { name, gateway, appear: () => writeFile(answer, remote) };
}

/** The address appears after startup, as Tailscale's does when it starts after the gateway. */
async function lateAddress() {
  const { name, gateway, appear } = await startLate('late', true);
  const connection = await connect(gateway);
  const waiting = await health('127.0.0.1', gateway.port);
  assert.deepEqual(states(waiting.listeners), ['ws 127.0.0.1 listening', `ws ${name} waiting`]);
  assert.equal(waiting.remotePairingAllowed, true);
  assert.deepEqual(await candidates(connection), [SERVE_URL], 'only the open socket is offered');
  const warning = gatewayListenChecks(waiting).find((check) => check.name === 'gateway listener');
  assert(warning?.warn, 'doctor warns while a listener waits');

  await appear();
  const opened = await poll(
    'the late address',
    async () => {
      const listen = await health('127.0.0.1', gateway.port);
      return listen.host === remote ? listen : undefined;
    },
    25_000,
  );
  assert.deepEqual(states(opened.listeners), ['ws 127.0.0.1 listening', `ws ${remote} listening`]);
  await health(remote, gateway.port);
  assert((await candidates(connection)).includes(`ws://${remote}:${gateway.port}/ws`));
  assert.equal(gatewayListenChecks(opened).length, 1, 'doctor stops warning');
  const log = await readFile(gateway.log, 'utf8');
  assert.equal(log.match(/is waiting for/g)?.length, 1, 'waiting is logged once');
  assert.equal(log.match(/listening on ws:\/\/late/g)?.length, 1, 'opening is logged once');
  assert.equal(log.match(/websocket server error/g)?.length, 1, 'only the lost bind failed');
  return { doctor: warning.detail };
}

/** An address that never appears: the gateway outlives several retries and still stops at once. */
async function absentAddress() {
  const gateway = await startGateway('absent', ABSENT, await freePort());
  await connect(gateway);
  await delay(11_000);
  const listen = await health('127.0.0.1', gateway.port);
  assert.deepEqual(states(listen.listeners), ['ws 127.0.0.1 listening', `ws ${ABSENT} waiting`]);
  assert.equal((await readFile(gateway.log, 'utf8')).match(/is waiting for/g)?.length, 1);
  const started = Date.now();
  gateway.child.kill('SIGTERM');
  const code = await exitCode(gateway);
  assert.equal(code, 143);
  const stoppedInMs = Date.now() - started;
  return { outlivedRetriesMs: 11_000, stoppedInMs };
}

/** The address appears with its port already taken: the gateway stops instead of retrying. */
async function lateTakenPort() {
  const { gateway, appear } = await startLate('late-taken');
  await connect(gateway);
  const taken = createServer().listen(gateway.port, remote);
  await once(taken, 'listening');
  await appear();
  const code = await exitCode(gateway).finally(() => taken.close());
  assert.equal(code, 1);
  assert.match(await readFile(gateway.log, 'utf8'), /Gateway listener failed: .*EADDRINUSE/);
  return { exitCode: code };
}

/** Another process on the remote address's port ends startup. */
async function takenPort() {
  const taken = createServer().listen(0, remote);
  await once(taken, 'listening');
  const { port } = taken.address() as { port: number };
  const gateway = await startGateway('taken', remote, port);
  const code = await exitCode(gateway).finally(() => taken.close());
  assert.equal(code, 1);
  assert.match(await readFile(gateway.log, 'utf8'), /EADDRINUSE/);
  return { exitCode: code };
}

/** `gateway install` over a plist with hand-added values, through launchd under PROOF_LABEL. */
async function reinstall() {
  assert.notEqual(
    spawnSync('launchctl', ['print', proofJob]).status,
    0,
    `${proofJob} is already loaded, by another run of this proof`,
  );
  const dir = path.join(fixture, 'install');
  const dirs = await isolatedDirs(dir);
  const home = path.join(dir, 'home');
  testGatewayIdentity(home);
  const system = systemServiceHost();
  const label = gatewayServiceLabel('dev');
  const host: ServiceHost = {
    ...system,
    launchAgentsDir: path.join(dir, 'LaunchAgents'),
    launchctl: (args) => {
      // `enable` would leave the throwaway label in launchd's database; a new label is enabled.
      if (args[0] === 'enable') return { status: 0, stdout: '', stderr: '' };
      if (args[0] !== 'bootstrap')
        return system.launchctl(args.map((arg) => arg.replace(label, PROOF_LABEL)));
      launchdUsed = true;
      reaper.command(['launchctl', 'bootout', proofJob], baseEnv);
      const job = path.join(dir, `${PROOF_LABEL}.plist`);
      execFileSync('cp', [args[2] ?? '', job]);
      execFileSync('plutil', ['-replace', 'Label', '-string', PROOF_LABEL, job]);
      return system.launchctl(['bootstrap', args[1] ?? '', job]);
    },
  };
  const port = await freePort();
  const secret = randomBytes(16).toString('hex');
  const plist = gatewayPlistPath(host, 'dev');
  await mkdir(host.launchAgentsDir, { recursive: true });
  const kept: Record<string, string> = {
    ...dirs,
    FARMSLOT_GATEWAY_TRUST_PROXY_HEADERS: '1',
    PROOF_SECRET: secret,
  };
  const installed = renderGatewayPlist({
    instance: 'dev',
    root,
    home,
    port,
    host: '0.0.0.0',
    nodeBinary: process.execPath,
    env: { ...kept, FARMSLOT_GATEWAY_TLS_CERT: '/removed/cert.pem' },
  });
  await writeFile(plist, installed, { mode: 0o600 });
  // Rewritten by Apple's own tool, as after a PlistBuddy edit.
  execFileSync('plutil', ['-convert', 'xml1', plist]);

  const program = new Command().option('--json');
  registerServiceSubcommands(
    program.command('gateway'),
    () => host,
    () => root,
  );
  // The command reads this process's settings; the other cases use baseEnv.
  for (const key of Object.keys(process.env))
    if (key.startsWith('FARMSLOT_')) delete process.env[key];
  process.env.FARMSLOT_HOME = home;
  let printed = '';
  const write = process.stdout.write;
  process.stdout.write = ((chunk: string) => {
    printed += chunk;
    return true;
  }) as typeof write;
  try {
    await program.parseAsync(['gateway', 'install', '--instance', 'dev', '--host', remote], {
      from: 'user',
    });
  } finally {
    process.stdout.write = write;
  }
  const env = plistEnvironment(await readFile(plist, 'utf8'));
  for (const [name, value] of Object.entries(kept)) {
    assert(env[name] === value, `${name} survives`);
    assert(printed.includes(name), `${name} is reported`);
  }
  assert(!printed.includes(secret), 'values are never printed');
  assert.equal(env.GATEWAY_HOST, remote);
  assert.equal(env.FARMSLOT_GATEWAY_TLS_CERT, undefined, 'a removed certificate is dropped');
  const job = system.launchctl(['print', proofJob]).stdout;
  assert(job.includes('FARMSLOT_GATEWAY_TRUST_PROXY_HEADERS => 1'), 'launchd has the value');
  const listen = await health('127.0.0.1', port);
  assert.deepEqual(states(listen.listeners), ['ws 127.0.0.1 listening', `ws ${remote} listening`]);
  return { kept: Object.keys(kept) };
}

try {
  const only = process.env.LISTENER_PROOF_CASE;
  const cases = Object.entries({
    narrowBind,
    lateAddress,
    absentAddress,
    lateTakenPort,
    takenPort,
    reinstall,
  }).filter(([name]) => !only || name === only);
  assert(cases.length > 0, `No case is named ${only}`);
  if (process.platform !== 'darwin' && cases.at(-1)?.[0] === 'reinstall') {
    cases.pop();
    console.log('SKIP reinstall: launchd is macOS only');
  }
  const started = Date.now();
  const settled = await Promise.allSettled(cases.map(([, run]) => run()));
  const results = settled.map((result, index) => ({
    case: cases[index]?.[0],
    pass: result.status === 'fulfilled',
    detail: result.status === 'fulfilled' ? result.value : String(result.reason),
  }));
  await writeFile(path.join(evidence, 'result.json'), `${JSON.stringify(results, null, 2)}\n`);
  for (const result of results)
    console.log(`${result.pass ? 'PASS' : 'FAIL'} ${result.case} ${JSON.stringify(result.detail)}`);
  console.log(`${Date.now() - started} ms`);
  if (results.some((result) => !result.pass)) process.exitCode = 1;
} finally {
  await cleanup();
}
