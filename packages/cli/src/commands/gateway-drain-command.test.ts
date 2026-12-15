// `gateway stop|restart --drain` drains the installed service it acts on: two real WebSocket
// gateways stand in for the dev service and for the operator's FARMSLOT_URL target.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';

import { Command } from 'commander';
import { WebSocketServer } from 'ws';

import { gatewayPlistPath, renderGatewayPlist } from '../gateway-service.js';
import { fakeLaunchd } from '../gateway-service.test-support.js';

import { registerServiceSubcommands } from './gateway.js';

/** A gateway that answers every drain as drained and records the methods it was asked. */
async function fakeGateway(t: TestContext): Promise<{ port: number; methods: string[] }> {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  await once(server, 'listening');
  const methods: string[] = [];
  server.on('connection', (socket) =>
    socket.on('message', (data) => {
      const { id, method } = JSON.parse(String(data)) as { id: string; method: string };
      if (method !== 'auth.connect') methods.push(method);
      const payload =
        method === 'gateway.drain' ? { draining: true, drained: true, blocking: [] } : {};
      socket.send(JSON.stringify({ type: 'res', id, ok: true, payload }));
    }),
  );
  return { port: (server.address() as AddressInfo).port, methods };
}

async function setup(t: TestContext) {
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
  const [dev, other] = [await fakeGateway(t), await fakeGateway(t)];
  const home = path.join(sandbox, 'home');
  mkdirSync(home, { recursive: true });
  // No stored profile: the operator's own profiles never leak into the test.
  Object.assign(process.env, {
    HOME: home,
    FARMSLOT_HOME: home,
    FARMSLOT_URL: `ws://127.0.0.1:${other.port}`,
  });
  const launchd = fakeLaunchd(t);
  writeFileSync(
    gatewayPlistPath(launchd.host, 'dev'),
    renderGatewayPlist({
      instance: 'dev',
      root: sandbox,
      home,
      port: dev.port,
      host: '127.0.0.1',
      nodeBinary: process.execPath,
    }),
  );
  t.mock.method(process, 'exit', (code?: number) => {
    throw new Error(`exit ${code}`);
  });
  const errors: string[] = [];
  t.mock.method(process.stderr, 'write', (chunk: string | Uint8Array) => {
    errors.push(String(chunk));
    return true;
  });
  t.mock.method(process.stdout, 'write', () => true);
  const farmslot = (...args: string[]) => {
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
    return program.parseAsync(['node', 'farmslot', ...args]);
  };
  return { dev, other, launchd, errors, farmslot };
}

test('gateway stop --drain drains the installed instance, never FARMSLOT_URL', async (t) => {
  const { dev, other, farmslot } = await setup(t);
  await farmslot('gateway', 'stop', '--instance', 'dev', '--drain', '--drain-timeout', '5');
  assert.deepEqual(dev.methods, ['gateway.drain'], 'the dev service it stops was drained');
  assert.deepEqual(other.methods, [], 'the inherited FARMSLOT_URL gateway is untouched');
});

test('gateway restart --drain refuses an explicit gateway that is not the service', async (t) => {
  const { dev, other, launchd, errors, farmslot } = await setup(t);
  const url = `ws://127.0.0.1:${other.port}`;
  await assert.rejects(
    farmslot('--url', url, 'gateway', 'restart', '--instance', 'dev', '--drain'),
    /exit 1/,
  );
  assert.match(
    errors.join(''),
    /--drain targets the installed com\.farmslot\.gateway\.dev service/,
  );
  assert.deepEqual([...dev.methods, ...other.methods], [], 'nothing drained');
  assert.deepEqual(launchd.calls, [], 'nothing restarted');
});
