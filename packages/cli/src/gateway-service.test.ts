import assert from 'node:assert/strict';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

import {
  GatewayService,
  type GatewayServiceConfig,
  GatewayServiceError,
  renderGatewayPlist,
} from './gateway-service.js';
import { type FakeLaunchd, fakeLaunchd } from './gateway-service.test-support.js';
import { fixtureCheckout } from './prod-runtime.test-support.js';

function config(root: string, home: string, port = 7777): GatewayServiceConfig {
  return {
    instance: 'prod',
    root,
    home,
    port,
    host: '0.0.0.0',
    nodeBinary: '/opt/node/bin/node',
  };
}

const verbs = (launchd: FakeLaunchd) =>
  launchd.calls.map((call) => call[0]).filter((verb) => verb !== 'print');

test('install writes a launchd job for the compiled gateway and starts it', async (t) => {
  const checkout = fixtureCheckout(t);
  checkout.build('gateway');
  const launchd = fakeLaunchd(t);
  const home = join(checkout.root, 'home');
  const service = new GatewayService(launchd.host, 'prod', home);
  const status = await service.install({
    ...config(checkout.root, home, 7790),
    env: { FARMSLOT_GATEWAY_TLS_PORT: '7791' },
  });
  assert.equal(status.label, 'com.farmslot.gateway');
  assert.equal(status.pid, 4242);
  assert.ok(status.installed && status.loaded);
  assert.deepEqual(verbs(launchd), ['enable', 'bootstrap']);
  assert.deepEqual(
    launchd.calls.find((call) => call[0] === 'bootstrap'),
    ['bootstrap', 'gui/501', service.plist],
  );
  const plist = readFileSync(service.plist, 'utf8');
  // Plain node on the compiled entry: no TSX loader, no watcher.
  assert.match(
    plist,
    new RegExp(
      `<string>/opt/node/bin/node</string>\\s*<string>${checkout.root}/services/gateway/dist/index.js</string>`,
    ),
  );
  assert.doesNotMatch(plist, /tsx|watch|src\/index\.ts/);
  assert.match(plist, /<key>GATEWAY_PORT<\/key>\s*<string>7790<\/string>/);
  assert.match(plist, /<key>FARMSLOT_GATEWAY_TLS_PORT<\/key>\s*<string>7791<\/string>/);
  assert.match(plist, new RegExp(`<key>StandardOutPath</key>\\s*<string>${home}/logs/gateway.log`));
  assert.equal(statSync(service.plist).mode & 0o777, 0o600);
  assert.ok(existsSync(join(home, 'logs')));
  assert.equal(service.installedPort(), 7790);
});

test('install refuses a missing or stale compiled gateway and a port it does not own', async (t) => {
  const checkout = fixtureCheckout(t);
  const launchd = fakeLaunchd(t);
  const home = join(checkout.root, 'home');
  const service = new GatewayService(launchd.host, 'prod', home);
  await assert.rejects(service.install(config(checkout.root, home)), /not built/);
  checkout.build('gateway');
  checkout.write('services/gateway/src/index.ts', 'export const edited = true;\n');
  await assert.rejects(service.install(config(checkout.root, home)), /stale/);
  checkout.build('gateway');
  launchd.foreignPort = true;
  await assert.rejects(service.install(config(checkout.root, home)), /already in use/);
  assert.deepEqual(verbs(launchd), []);
});

test('stop boots the job out and waits for its port; start bootstraps it again', async (t) => {
  const checkout = fixtureCheckout(t);
  checkout.build('gateway');
  const launchd = fakeLaunchd(t);
  const home = join(checkout.root, 'home');
  const service = new GatewayService(launchd.host, 'dev', home);
  assert.equal(service.label, 'com.farmslot.gateway.dev');
  await service.install(config(checkout.root, home));
  launchd.calls.length = 0;

  const stopped = await service.stop(7777);
  assert.equal(stopped.loaded, false);
  assert.equal(stopped.pid, null);
  assert.deepEqual(verbs(launchd), ['bootout']);
  assert.deepEqual(
    launchd.calls.find((call) => call[0] === 'bootout'),
    ['bootout', 'gui/501/com.farmslot.gateway.dev'],
  );

  launchd.calls.length = 0;
  assert.equal((await service.start(7777)).pid, 4242);
  assert.deepEqual(verbs(launchd), ['enable', 'bootstrap']);

  // Loaded but not running (crashed between throttles): kickstart, no reload.
  launchd.running = false;
  launchd.calls.length = 0;
  assert.equal((await service.start(7777)).pid, 4242);
  assert.deepEqual(verbs(launchd), ['kickstart']);
});

test('stop fails when another process keeps the port after bootout', async (t) => {
  const checkout = fixtureCheckout(t);
  checkout.build('gateway');
  const launchd = fakeLaunchd(t);
  const home = join(checkout.root, 'home');
  const service = new GatewayService(launchd.host, 'prod', home);
  await service.install(config(checkout.root, home));
  launchd.foreignPort = true;
  await assert.rejects(service.stop(7777, 0), /still in use/);
});

test('restart reloads the job; bootstrap is retried before it fails', async (t) => {
  const checkout = fixtureCheckout(t);
  checkout.build('gateway');
  const launchd = fakeLaunchd(t);
  const home = join(checkout.root, 'home');
  const service = new GatewayService(launchd.host, 'prod', home);
  await service.install(config(checkout.root, home));
  launchd.calls.length = 0;
  launchd.bootstrapFailures = 2;
  assert.equal((await service.restart(7777)).pid, 4242);
  assert.deepEqual(verbs(launchd), ['bootout', 'enable', 'bootstrap', 'bootstrap', 'bootstrap']);

  await service.stop(7777);
  launchd.bootstrapFailures = 5;
  await assert.rejects(service.start(7777), /bootstrap failed after 5 attempts/);
});

test('start fails when the gateway never answers /health', async (t) => {
  const checkout = fixtureCheckout(t);
  checkout.build('gateway');
  const launchd = fakeLaunchd(t);
  const home = join(checkout.root, 'home');
  const service = new GatewayService(launchd.host, 'prod', home);
  await service.install(config(checkout.root, home));
  await service.stop(7777);
  launchd.host.healthy = async () => false;
  await assert.rejects(service.start(7777, 0), /did not become healthy/);
});

test('uninstall stops the job and removes its plist, keeping the log', async (t) => {
  const checkout = fixtureCheckout(t);
  checkout.build('gateway');
  const launchd = fakeLaunchd(t);
  const home = join(checkout.root, 'home');
  const service = new GatewayService(launchd.host, 'prod', home);
  await service.install(config(checkout.root, home));
  const status = await service.uninstall(7777);
  assert.equal(status.installed, false);
  assert.equal(status.loaded, false);
  assert.equal(existsSync(service.plist), false);
  assert.equal(service.installedPort(), null);
  await assert.rejects(service.start(7777), /not installed; run: farmslot gateway install/);
});

test('logs tails the service log, following only on request', (t) => {
  const launchd = fakeLaunchd(t);
  const service = new GatewayService(launchd.host, 'prod', '/farm/home');
  assert.deepEqual(service.logsCommand(50, false), {
    command: 'tail',
    args: ['-n', '50', '/farm/home/logs/gateway.log'],
  });
  assert.deepEqual(service.logsCommand(10, true).args, [
    '-n',
    '10',
    '-F',
    '/farm/home/logs/gateway.log',
  ]);
});

test('lifecycle commands refuse a host without launchd', async (t) => {
  const checkout = fixtureCheckout(t);
  checkout.build('gateway');
  const launchd = fakeLaunchd(t, 'linux');
  const home = join(checkout.root, 'home');
  const service = new GatewayService(launchd.host, 'prod', home);
  for (const run of [
    () => service.install(config(checkout.root, home)),
    () => service.start(7777),
    () => service.stop(7777),
    () => service.restart(7777),
    () => service.uninstall(7777),
  ])
    await assert.rejects(run(), GatewayServiceError);
  assert.equal(service.status().loaded, false);
  assert.deepEqual(launchd.calls, []);
});

test('the plist escapes XML in paths and environment', () => {
  const plist = renderGatewayPlist({
    ...config('/farm/a&b', '/home/<me>'),
    env: { NOTE: '"quoted"' },
  });
  assert.match(plist, /<string>\/farm\/a&amp;b\/services\/gateway\/dist\/index\.js<\/string>/);
  assert.match(plist, /<string>\/home\/&lt;me&gt;<\/string>/);
  assert.match(plist, /<string>&quot;quoted&quot;<\/string>/);
});
