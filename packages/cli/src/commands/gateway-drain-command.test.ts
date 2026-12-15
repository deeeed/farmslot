// `gateway stop|restart --drain` drains the installed service it acts on, through the listener
// launchd's own process for that service holds. Real WebSocket gateways stand in for the service
// and for other gateways: one at the operator's FARMSLOT_URL, one on the same port, other address.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { type AddressInfo, connect } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';

import { Command } from 'commander';
import { WebSocketServer } from 'ws';

import { type GatewayProfilesFile, profilesPath, saveProfiles } from '../gateway-profiles.js';
import { gatewayPlistPath, GatewayService, renderGatewayPlist } from '../gateway-service.js';
import { fakeLaunchd } from '../gateway-service.test-support.js';

import { registerServiceSubcommands } from './gateway.js';

const DEV_LABEL = 'com.farmslot.gateway.dev';
const LIFECYCLE = new Set(['bootout', 'bootstrap', 'kickstart', 'kill']);

/** A gateway that answers every drain as drained and records the methods and tokens it got. */
async function fakeGateway(
  t: TestContext,
  host = '127.0.0.1',
  port = 0,
): Promise<{ port: number; methods: string[]; tokens: string[] }> {
  const server = new WebSocketServer({ host, port });
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  await once(server, 'listening');
  const methods: string[] = [];
  const tokens: string[] = [];
  server.on('connection', (socket) =>
    socket.on('message', (data) => {
      const { id, method, params } = JSON.parse(String(data)) as {
        id: string;
        method: string;
        params?: { token?: string; holdId?: string };
      };
      if (method !== 'auth.connect') methods.push(method);
      else if (params?.token) tokens.push(params.token);
      const payload =
        method === 'gateway.drain'
          ? { draining: true, holdId: params?.holdId, drained: true, blocking: [] }
          : {};
      socket.send(JSON.stringify({ type: 'res', id, ok: true, payload }));
    }),
  );
  return { port: (server.address() as AddressInfo).port, methods, tokens };
}

/** The dev service installed on `port`; launchd's process for it listens on `bind`. */
async function setup(
  t: TestContext,
  port: number,
  bind: string | null,
  profiles: GatewayProfilesFile['gateways'] = {},
) {
  const sandbox = mkdtempSync(path.join(tmpdir(), 'farmslot-gw-drain-'));
  const saved = {
    HOME: process.env.HOME,
    FARMSLOT_HOME: process.env.FARMSLOT_HOME,
    FARMSLOT_URL: process.env.FARMSLOT_URL,
  };
  t.after(() => {
    for (const [name, value] of Object.entries(saved))
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    rmSync(sandbox, { recursive: true, force: true });
  });
  const profileTarget = await fakeGateway(t);
  const home = path.join(sandbox, 'home');
  mkdirSync(home, { recursive: true });
  // Only the profiles a test names: the operator's own never leak into it.
  Object.assign(process.env, {
    HOME: home,
    FARMSLOT_HOME: home,
    FARMSLOT_URL: `ws://127.0.0.1:${profileTarget.port}`,
  });
  saveProfiles({ gateways: profiles }, profilesPath());
  const launchd = fakeLaunchd(t);
  writeFileSync(
    gatewayPlistPath(launchd.host, 'dev'),
    renderGatewayPlist({
      instance: 'dev',
      root: sandbox,
      home,
      port,
      host: bind ?? '127.0.0.1',
      nodeBinary: process.execPath,
    }),
  );
  if (bind) launchd.jobs.set(DEV_LABEL, { loaded: true, pid: 4242, port, bind });
  t.mock.method(process, 'exit', (code?: number) => {
    throw new Error(`exit ${code}`);
  });
  const errors: string[] = [];
  t.mock.method(process.stderr, 'write', (chunk: string | Uint8Array) => {
    errors.push(String(chunk));
    return true;
  });
  const farmslot = async (...args: string[]) => {
    // Silenced only around the command: under --test the runner reports results on stdout.
    const silenced = t.mock.method(process.stdout, 'write', () => true);
    const program = new Command()
      .option('--json', 'json output')
      .option('--url <url>')
      .option('--gateway <name>')
      .option('--timeout <ms>', 'timeout', '3000');
    registerServiceSubcommands(
      program.command('gateway'),
      () => launchd.host,
      () => sandbox,
    );
    try {
      return await program.parseAsync(['node', 'farmslot', ...args]);
    } finally {
      silenced.mock.restore();
    }
  };
  const lifecycleCalls = () => launchd.calls.filter(([verb]) => LIFECYCLE.has(verb!));
  return { profileTarget, launchd, errors, farmslot, lifecycleCalls };
}

// Both orders, so a shortcut to localhost hits the wrong gateway whichever way it resolves.
for (const [own, other] of [
  ['::1', '127.0.0.1'],
  ['127.0.0.1', '::1'],
] as const) {
  test(`stop --drain drains the service on its own ${own} listener, not ${other} on its port`, async (t) => {
    const dev = await fakeGateway(t, own);
    const squatter = await fakeGateway(t, other, dev.port);
    const { profileTarget, launchd, farmslot } = await setup(t, dev.port, own);
    launchd.foreign.set(dev.port, { pid: 999, address: other });
    await farmslot('gateway', 'stop', '--instance', 'dev', '--drain', '--drain-timeout', '5');
    assert.deepEqual(dev.methods, ['gateway.drain'], 'the job it stops was drained');
    assert.deepEqual(squatter.methods, [], 'the foreign listener is never drained');
    assert.deepEqual(profileTarget.methods, [], 'the inherited FARMSLOT_URL gateway is untouched');
  });
}

/** The address localhost:`port` reaches, as the drain client's own check dials it. */
async function localhostReaches(port: number): Promise<string | undefined> {
  const socket = connect({ host: 'localhost', port });
  await once(socket, 'connect');
  const address = socket.remoteAddress;
  socket.destroy();
  return address;
}

const urlOf = (address: string, port: number) =>
  `ws://${address.includes(':') ? `[${address}]` : address}:${port}`;

// Two listeners share the port, each paired with its own credential: each gets only its own,
// and a localhost profile is used only for the listener localhost actually reaches.
for (const [own, other] of [
  ['::1', '127.0.0.1'],
  ['127.0.0.1', '::1'],
] as const) {
  test(`stop --drain sends the ${own} listener its own credential, never ${other}'s`, async (t) => {
    const dev = await fakeGateway(t, own);
    const squatter = await fakeGateway(t, other, dev.port);
    const { launchd, farmslot } = await setup(t, dev.port, own, {
      mine: { url: urlOf(own, dev.port), authMode: 'token', secret: `token-${own}` },
      theirs: { url: urlOf(other, dev.port), authMode: 'token', secret: `token-${other}` },
    });
    launchd.foreign.set(dev.port, { pid: 999, address: other });
    await farmslot('gateway', 'stop', '--instance', 'dev', '--drain', '--drain-timeout', '5');
    assert.deepEqual(dev.tokens, [`token-${own}`]);
    assert.deepEqual(squatter.tokens, []);
  });

  test(`a localhost profile reaches the ${own} service only when localhost dials it`, async (t) => {
    const dev = await fakeGateway(t, own);
    const squatter = await fakeGateway(t, other, dev.port);
    const { launchd, farmslot } = await setup(t, dev.port, own, {
      local: { url: `ws://localhost:${dev.port}`, authMode: 'token', secret: 'token-localhost' },
    });
    launchd.foreign.set(dev.port, { pid: 999, address: other });
    const reached = await localhostReaches(dev.port);
    await farmslot('gateway', 'stop', '--instance', 'dev', '--drain', '--drain-timeout', '5');
    assert.deepEqual(dev.tokens, reached === own ? ['token-localhost'] : []);
    assert.deepEqual(squatter.tokens, [], 'never paired with the other listener');
  });
}

test('a LAN-bound service drains at its LAN address', async (t) => {
  const { launchd } = await setup(t, 7801, '192.168.50.7');
  const service = new GatewayService(launchd.host, 'dev', process.env.FARMSLOT_HOME!);
  assert.equal(await service.servingUrl(), 'ws://192.168.50.7:7801');
});

for (const [name, bind] of [
  ['no running job', null],
  ['a job whose process owns no healthy listener', '10.0.0.9'],
] as const) {
  test(`restart --drain fails closed for ${name}, even when another process answers`, async (t) => {
    const other = await fakeGateway(t);
    const { profileTarget, launchd, errors, farmslot, lifecycleCalls } = await setup(
      t,
      other.port,
      bind,
    );
    launchd.foreign.set(other.port, { pid: 999, address: '127.0.0.1' });
    // The job's own address answers no /health; only the foreign process does.
    if (bind) launchd.silent.add(4242);
    await assert.rejects(farmslot('gateway', 'restart', '--instance', 'dev', '--drain'), /exit 1/);
    assert.match(errors.join(''), /com\.farmslot\.gateway\.dev is not serving/);
    assert.deepEqual([...other.methods, ...profileTarget.methods], [], 'nothing drained');
    assert.deepEqual(lifecycleCalls(), [], 'nothing restarted');
  });
}

test('restart --drain refuses an explicit gateway that is not the service', async (t) => {
  const dev = await fakeGateway(t);
  const { profileTarget, errors, farmslot, lifecycleCalls } = await setup(t, dev.port, '127.0.0.1');
  const url = `ws://127.0.0.1:${profileTarget.port}`;
  await assert.rejects(
    farmslot('--url', url, 'gateway', 'restart', '--instance', 'dev', '--drain'),
    /exit 1/,
  );
  assert.match(
    errors.join(''),
    /--drain targets the installed com\.farmslot\.gateway\.dev service/,
  );
  assert.deepEqual([...dev.methods, ...profileTarget.methods], [], 'nothing drained');
  assert.deepEqual(lifecycleCalls(), [], 'nothing restarted');
});
