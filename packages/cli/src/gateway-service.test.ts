import assert from 'node:assert/strict';
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

import { resolveInstallHost } from './commands/gateway.js';
import { parseLsofListeners } from './gateway-host-probes.js';
import {
  acquireInstallClaim,
  GatewayService,
  type GatewayServiceConfig,
  GatewayServiceError,
  parseGatewayPlist,
  releaseInstallClaim,
  renderGatewayPlist,
} from './gateway-service.js';
import { type FakeLaunchd, fakeLaunchd } from './gateway-service.test-support.js';
import { plistEnvironment, plistString } from './plist-xml.js';
import { fixtureCheckout } from './prod-runtime.test-support.js';

function config(root: string, home: string, port = 7777, host = '0.0.0.0'): GatewayServiceConfig {
  return { instance: 'prod', root, home, port, host, nodeBinary: '/opt/node/bin/node' };
}

const verbs = (launchd: FakeLaunchd) =>
  launchd.calls.map((call) => call[0]).filter((verb) => verb !== 'print');

/** A built fixture checkout, a fake launchd and a prod service on it. */
function setup(t: Parameters<typeof fakeLaunchd>[0]) {
  const checkout = fixtureCheckout(t);
  checkout.build('gateway');
  const launchd = fakeLaunchd(t);
  const home = join(checkout.root, 'home');
  const service = new GatewayService(launchd.host, 'prod', home);
  return { checkout, launchd, home, service };
}

test('install writes a launchd job for the compiled gateway and starts it', async (t) => {
  const { checkout, launchd, home, service } = setup(t);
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
  assert.match(plist, /<key>FARMSLOT_GATEWAY_TLS_PORT<\/key>\s*<string>7791<\/string>/);
  assert.equal(statSync(service.plist).mode & 0o777, 0o600);
  assert.ok(existsSync(join(home, 'logs')));
  assert.deepEqual(service.definition(), {
    root: checkout.root,
    home,
    port: 7790,
    host: '0.0.0.0',
    log: join(home, 'logs', 'gateway.log'),
  });
});

test('reinstall keeps values an operator added, but not a removed certificate', async (t) => {
  const { checkout, home, service } = setup(t);
  await service.install({
    ...config(checkout.root, home),
    env: { FARMSLOT_GATEWAY_TLS_CERT: '/old.pem', FARMSLOT_POOL_DIR: '/pool/old' },
  });
  writeFileSync(
    service.plist,
    readFileSync(service.plist, 'utf8').replace(
      '<key>FARMSLOT_HOME</key>',
      '<key>FARMSLOT_GATEWAY_TRUST_PROXY_HEADERS</key>\n\t<string>1</string>\n\t<key>NOTE</key>\n\t<string>a &amp; &lt;b&gt;</string>\n\t<key>FARMSLOT_HOME</key>',
    ),
  );
  const status = await service.install({
    ...config(checkout.root, home, 7777, '100.64.0.1'),
    env: { FARMSLOT_POOL_DIR: '/pool/new' },
  });
  assert.deepEqual(status.keptEnv, ['FARMSLOT_GATEWAY_TRUST_PROXY_HEADERS', 'NOTE']);
  const env = plistEnvironment(readFileSync(service.plist, 'utf8'));
  assert.equal(env.FARMSLOT_GATEWAY_TRUST_PROXY_HEADERS, '1');
  assert.equal(env.NOTE, 'a & <b>');
  assert.equal(env.GATEWAY_HOST, '100.64.0.1');
  assert.equal(env.FARMSLOT_POOL_DIR, '/pool/new');
  assert.equal(env.FARMSLOT_GATEWAY_TLS_CERT, undefined);
});

/** Rewrites the installed plist's PATH, as an operator's edit does. */
function editPath(plist: string, value: string) {
  const text = readFileSync(plist, 'utf8');
  const edited = text.replace(/(<key>PATH<\/key>\s*<string>)[^<]*/, `$1${value}`);
  assert.notEqual(edited, text);
  writeFileSync(plist, edited);
}

const DEFAULT_PATH = '/opt/node/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin';

test('a fresh install writes the default PATH, and a reinstall over it changes nothing', async (t) => {
  const { checkout, home, service } = setup(t);
  for (let installs = 0; installs < 2; installs++) {
    await service.install(config(checkout.root, home));
    assert.equal(plistEnvironment(readFileSync(service.plist, 'utf8')).PATH, DEFAULT_PATH);
  }
});

test('reinstall keeps the installed PATH order behind the node it runs', async (t) => {
  const { checkout, home, service } = setup(t);
  await service.install({
    ...config(checkout.root, home),
    env: { FARMSLOT_GATEWAY_TRUST_PROXY_HEADERS: '1' },
  });
  // Duplicates, an empty entry, a default moved ahead, and two defaults missing.
  editPath(
    service.plist,
    '/old/node/bin:/Users/me/.npm-global/bin:/Users/me/.local/bin::/usr/bin:/opt/homebrew/bin:/Users/me/.npm-global/bin:/opt/node/bin:/usr/local/bin:/bin',
  );
  await service.install(config(checkout.root, home));
  const env = plistEnvironment(readFileSync(service.plist, 'utf8'));
  assert.equal(
    env.PATH,
    '/opt/node/bin:/old/node/bin:/Users/me/.npm-global/bin:/Users/me/.local/bin:/usr/bin:/opt/homebrew/bin:/usr/local/bin:/bin:/usr/sbin:/sbin',
  );
  assert.equal(env.FARMSLOT_GATEWAY_TRUST_PROXY_HEADERS, '1');
});

test('reinstall leaves a plist with an unreadable PATH untouched', async (t) => {
  const { checkout, home, service } = setup(t);
  await service.install(config(checkout.root, home));
  const readable = readFileSync(service.plist, 'utf8');
  const unreadable = readable.replace(
    /<key>PATH<\/key>\s*<string>[^<]*<\/string>/,
    '<key>PATH</key><array><string>/Users/me/.local/bin</string></array>',
  );
  assert.notEqual(unreadable, readable);
  writeFileSync(service.plist, unreadable);
  await assert.rejects(service.install(config(checkout.root, home)), /cannot read every/);
  assert.equal(readFileSync(service.plist, 'utf8'), unreadable);
});

test('reinstall ignores commented-out settings and refuses ones it cannot read', async (t) => {
  const { checkout, home, service } = setup(t);
  await service.install(config(checkout.root, home));
  const edit = (added: string) =>
    writeFileSync(
      service.plist,
      readFileSync(service.plist, 'utf8').replace(
        '<key>FARMSLOT_HOME</key>',
        `${added}<key>FARMSLOT_HOME</key>`,
      ),
    );
  edit('<!-- <key>OFF</key><string>1</string> --><key>ON</key><!-- why --><string>1</string>');
  assert.deepEqual((await service.install(config(checkout.root, home))).keptEnv, ['ON']);
  const readable = readFileSync(service.plist, 'utf8');
  for (const [from, to] of [
    ['<key>ON</key>', '<key>NUMBER</key><integer>1</integer><key>ON</key>'],
    ['<key>ON</key>', '<key >ON</key>'],
    ['<dict>\n        <key>GATEWAY_PORT', '<dict >\n        <key>GATEWAY_PORT'],
  ]) {
    const unreadable = readable.replace(from, to);
    assert.notEqual(unreadable, readable);
    writeFileSync(service.plist, unreadable);
    await assert.rejects(service.install(config(checkout.root, home)), /cannot read every/);
    assert.equal(readFileSync(service.plist, 'utf8'), unreadable);
  }
});

test('install refuses a missing or stale compiled gateway and a port another process holds', async (t) => {
  const checkout = fixtureCheckout(t);
  const launchd = fakeLaunchd(t);
  const home = join(checkout.root, 'home');
  const service = new GatewayService(launchd.host, 'prod', home);
  await assert.rejects(service.install(config(checkout.root, home)), /not built/);
  checkout.build('gateway');
  checkout.write('services/gateway/src/index.ts', 'export const edited = true;\n');
  await assert.rejects(service.install(config(checkout.root, home)), /stale/);
  checkout.build('gateway');
  launchd.foreign.set(7777, { pid: 999, address: '*' });
  await assert.rejects(
    service.install(config(checkout.root, home)),
    /port :7777 is held by pid 999, which com\.farmslot\.gateway does not run; nothing was installed/,
  );
  assert.deepEqual(verbs(launchd), []);
  assert.equal(existsSync(service.plist), false);
});

test('reinstall onto a port another process holds keeps the running installation', async (t) => {
  const { checkout, launchd, home, service } = setup(t);
  await service.install(config(checkout.root, home, 7777));
  const before = readFileSync(service.plist, 'utf8');
  launchd.foreign.set(7800, { pid: 999, address: '*' });
  launchd.calls.length = 0;
  await assert.rejects(
    service.install(config(checkout.root, home, 7800)),
    /held by pid 999.*the installed service is unchanged/,
  );
  assert.deepEqual(verbs(launchd), []);
  assert.equal(readFileSync(service.plist, 'utf8'), before);
  assert.equal(await service.notServing(service.definition()!), null);
});

test('a replacement that cannot start is rolled back to the previous definition', async (t) => {
  const { checkout, launchd, home, service } = setup(t);
  await service.install(config(checkout.root, home, 7777));
  const before = readFileSync(service.plist, 'utf8');
  // The new bind is an address nothing on this machine answers on: the job never serves.
  launchd.host.healthy = async (address, port) => address !== '10.9.9.9' && port === 7777;
  await assert.rejects(
    service.install(config(checkout.root, home, 7777, '10.9.9.9')),
    /did not start: pid \d+ does not answer \/health on 10\.9\.9\.9:7777.*the previous definition is restored and running/,
  );
  assert.equal(readFileSync(service.plist, 'utf8'), before);
  assert.equal(service.status().pid !== null, true);
});

test('a gateway bound to a LAN address is probed on that address', async (t) => {
  const { checkout, home, service } = setup(t);
  const status = await service.install(config(checkout.root, home, 7777, '192.168.1.5'));
  assert.equal(status.pid, 4242);
  assert.equal(await service.notServing(service.definition()!), null);
});

test('a bind the checkout .env overrides is probed where the job really listens', async (t) => {
  const { checkout, launchd, home, service } = setup(t);
  // The plist says wildcard; the gateway's .env binds it to a LAN address.
  launchd.effectiveBind.set('com.farmslot.gateway', '192.168.1.5');
  const status = await service.install(config(checkout.root, home, 7777, '0.0.0.0'));
  assert.equal(status.pid, 4242);
  assert.equal(await service.notServing(service.definition()!), null);
});

test('another process answering on a different address of the port is not the service', async (t) => {
  const { checkout, launchd, home, service } = setup(t);
  launchd.effectiveBind.set('com.farmslot.gateway', '192.168.1.5');
  await service.install(config(checkout.root, home, 7777, '0.0.0.0'));
  // The job's own socket stops answering while a foreign one on 127.0.0.1:7777 still does.
  launchd.foreign.set(7777, { pid: 999, address: '127.0.0.1' });
  launchd.silent.add(4242);
  assert.equal(
    await service.notServing(service.definition()!),
    'pid 4242 does not answer /health on 192.168.1.5:7777',
  );
});

test('a failed replacement leaves a stopped installation stopped', async (t) => {
  const { checkout, launchd, home, service } = setup(t);
  await service.install(config(checkout.root, home, 7777));
  await service.stop();
  const before = readFileSync(service.plist, 'utf8');
  launchd.crashing.add('com.farmslot.gateway');
  await assert.rejects(
    service.install(config(checkout.root, home, 7778)),
    /did not start: launchd has no running com\.farmslot\.gateway process.*the previous definition is restored, stopped as it was/,
  );
  assert.equal(readFileSync(service.plist, 'utf8'), before);
  assert.equal(service.status().loaded, false);
  assert.equal(existsSync(`${service.plist}.previous`), false);
});

test('a replacement that cannot be stopped keeps the previous definition and the first error', async (t) => {
  const { checkout, launchd, home, service } = setup(t);
  await service.install(config(checkout.root, home, 7777));
  const before = readFileSync(service.plist, 'utf8');
  // The replacement never serves, and its cleanup bootout is refused.
  launchd.silent.add(4243);
  const healthy = launchd.host.healthy;
  launchd.host.healthy = async (address, port) => {
    launchd.bootoutRefusals = 1;
    return healthy(address, port);
  };
  await assert.rejects(
    service.install(config(checkout.root, home, 7777, '127.0.0.1')),
    new RegExp(
      `did not start: pid 4243 does not answer /health on 127\\.0\\.0\\.1:7777.*stopping the failed replacement also failed: launchctl bootout .* failed \\(exit 5\\).*the previous definition is kept at ${service.plist.replace(/[.]/g, '\\.')}\\.previous`,
    ),
  );
  assert.equal(readFileSync(`${service.plist}.previous`, 'utf8'), before);
  // A retry neither overwrites nor removes that recovery definition.
  launchd.host.healthy = healthy;
  launchd.silent.clear();
  await assert.rejects(
    service.install(config(checkout.root, home, 7777)),
    /an earlier replacement of com\.farmslot\.gateway did not finish; its previous definition is kept at .*\.previous/,
  );
  assert.equal(readFileSync(`${service.plist}.previous`, 'utf8'), before);
});

test('an install overlapping another of the same label is refused and cannot touch its rollback file', async (t) => {
  const { checkout, launchd, home, service } = setup(t);
  await service.install(config(checkout.root, home, 7777));
  const good = readFileSync(service.plist, 'utf8');
  // The first replacement is in flight: it waits inside its health probe.
  let release = () => {};
  const gate = new Promise<void>((resolve) => (release = resolve));
  const healthy = launchd.host.healthy;
  launchd.host.healthy = async (address, port) => {
    await gate;
    return healthy(address, port);
  };
  const first = service.install(config(checkout.root, home, 7777, '127.0.0.1'));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(readFileSync(`${service.plist}.previous`, 'utf8'), good);
  await assert.rejects(
    new GatewayService(launchd.host, 'prod', home).install(config(checkout.root, home, 7777)),
    new RegExp(
      `another install of com\\.farmslot\\.gateway is in progress \\(pid ${process.pid}\\)`,
    ),
  );
  assert.equal(readFileSync(`${service.plist}.previous`, 'utf8'), good, 'rollback file untouched');
  // Uninstall must also refuse while an install holds the per-label claim.
  await assert.rejects(
    new GatewayService(launchd.host, 'prod', home).uninstall(),
    new RegExp(
      `another install of com\\.farmslot\\.gateway is in progress \\(pid ${process.pid}\\)`,
    ),
  );
  assert.equal(existsSync(service.plist), true);
  release();
  await first;
  assert.equal(existsSync(`${service.plist}.install-claim`), false);
  assert.equal(existsSync(`${service.plist}.previous`), false);
});

test('a claim left by an installer that died is taken over', async (t) => {
  const { checkout, home, service } = setup(t);
  // A pid that is not running (pids stay below 2^22 on macOS and Linux).
  writeFileSync(`${service.plist}.install-claim`, '4194399\n');
  assert.equal((await service.install(config(checkout.root, home))).pid, 4242);
  assert.equal(existsSync(`${service.plist}.install-claim`), false);
});

test('install claim serializes competing dead-owner reclaim under flock without moving a live claim', (t) => {
  const { service } = setup(t);
  const claim = `${service.plist}.install-claim`;
  const livePids = [5150, 5151];

  // Seed a dead installer claim; first reclaimer atomically replaces it under flock, and a
  // second reclaimer sees the live owner inside the same lock without moving or clobbering it.
  writeFileSync(claim, `${JSON.stringify({ pid: 4194399, token: 'dead-token' })}\n`, {
    mode: 0o600,
  });
  const winner = acquireInstallClaim(claim, service.label, { pid: 5150, livePids });
  const winnerIno = statSync(claim).ino;
  assert.throws(
    () => acquireInstallClaim(claim, service.label, { pid: 5151, livePids }),
    /another install of com\.farmslot\.gateway is in progress \(pid 5150\)/,
  );
  assert.equal(statSync(claim).ino, winnerIno, 'live claim inode was never moved');
  assert.deepEqual(JSON.parse(readFileSync(claim, 'utf8')), winner);
  assert.equal(statSync(claim).mode & 0o777, 0o600);
  assert.equal(existsSync(`${claim}.stage-${winner.token}`), false);
  releaseInstallClaim(claim, winner);
  assert.equal(existsSync(claim), false);
});

test('install claim release verifies owner token and never removes another installer claim', (t) => {
  const { service } = setup(t);
  const claim = `${service.plist}.install-claim`;
  const livePids = [5150, 5151];

  const first = acquireInstallClaim(claim, service.label, { pid: 5150, livePids });
  // Simulate another installer owning the claim file when first runs release.
  const second = { pid: 5151, token: '5151-replacement' };
  writeFileSync(claim, `${JSON.stringify(second)}\n`, { mode: 0o600 });
  releaseInstallClaim(claim, first);
  assert.deepEqual(JSON.parse(readFileSync(claim, 'utf8')), second);
  releaseInstallClaim(claim, second);
  assert.equal(existsSync(claim), false);
});

test('fresh unreadable install claim is refused during grace window and reclaimed once stale', (t) => {
  const { service } = setup(t);
  const claim = `${service.plist}.install-claim`;
  writeFileSync(claim, '');
  const mtime = statSync(claim).mtimeMs;
  assert.throws(
    () =>
      acquireInstallClaim(claim, service.label, {
        pid: 5150,
        livePids: [],
        nowMs: mtime + 1_000,
      }),
    /another install of com\.farmslot\.gateway is starting/,
  );
  const owner = acquireInstallClaim(claim, service.label, {
    pid: 5150,
    livePids: [],
    nowMs: mtime + 10_000,
  });
  assert.deepEqual(JSON.parse(readFileSync(claim, 'utf8')), owner);
  releaseInstallClaim(claim, owner);
  assert.equal(existsSync(claim), false);
});

test('gateway install defaults to loopback when unactivated and rejects non-loopback bind', (t) => {
  const { service } = setup(t);
  assert.equal(resolveInstallHost(service, {}, false), '127.0.0.1');
  assert.equal(resolveInstallHost(service, {}, true), '0.0.0.0');
  assert.throws(
    () => resolveInstallHost(service, { host: '0.0.0.0' }, false),
    /refusing to bind com\.farmslot\.gateway to 0\.0\.0\.0 before the credential store/,
  );
  assert.equal(resolveInstallHost(service, { host: '127.0.0.1' }, false), '127.0.0.1');
  assert.equal(resolveInstallHost(service, { host: '[::1]' }, false), '::1');
});

test('install refuses a second gateway instance sharing the same checkout run store', async (t) => {
  const { checkout, launchd, home, service } = setup(t);
  await service.install(config(checkout.root, home, 7777));
  const devService = new GatewayService(launchd.host, 'dev', join(checkout.root, 'dev-home'));
  await assert.rejects(
    devService.install({
      ...config(checkout.root, join(checkout.root, 'dev-home'), 7801),
      instance: 'dev',
    }),
    /com\.farmslot\.gateway is already installed for .* refusing to run two gateways against the same checkout run store/,
  );
  // Explicit isolated FARMSLOT_RUNS_DIR on both instances allows co-existence.
  await service.install({
    ...config(checkout.root, home, 7777),
    env: { FARMSLOT_RUNS_DIR: join(checkout.root, 'prod-runs') },
  });
  const devIsolated = await devService.install({
    ...config(checkout.root, join(checkout.root, 'dev-home'), 7801),
    instance: 'dev',
    env: { FARMSLOT_RUNS_DIR: join(checkout.root, 'dev-runs') },
  });
  assert.equal(devIsolated.loaded, true);
  assert.equal(
    plistString(
      '<key>FARMSLOT_HOME</key><string>/Volumes/My Farm/it&#x27;s home</string>',
      'FARMSLOT_HOME',
    ),
    "/Volumes/My Farm/it's home",
  );
});

test('lsof listener output is read per process and address', () => {
  assert.deepEqual(
    parseLsofListeners('p4242\nf12\nn*:7777\nf13\nn[::1]:7777\np999\nf4\nn192.168.1.5:7777\n'),
    [
      { pid: 4242, address: '*' },
      { pid: 4242, address: '::1' },
      { pid: 999, address: '192.168.1.5' },
    ],
  );
  assert.deepEqual(parseLsofListeners(''), []);
});

test('start does not accept a /health answer from a process launchd does not run', async (t) => {
  const { checkout, launchd, home, service } = setup(t);
  await service.install(config(checkout.root, home));
  await service.stop();
  launchd.crashing.add('com.farmslot.gateway');
  launchd.foreign.set(7777, { pid: 999, address: '*' });
  await assert.rejects(
    service.start(0),
    /did not start: launchd has no running com\.farmslot\.gateway process/,
  );
});

test('stop boots the job out and waits for its process; start bootstraps it again', async (t) => {
  const checkout = fixtureCheckout(t);
  checkout.build('gateway');
  const launchd = fakeLaunchd(t);
  const home = join(checkout.root, 'home');
  const service = new GatewayService(launchd.host, 'dev', home);
  assert.equal(service.label, 'com.farmslot.gateway.dev');
  await service.install({ ...config(checkout.root, home), instance: 'dev' });
  launchd.calls.length = 0;

  const stopped = await service.stop();
  assert.equal(stopped.loaded, false);
  assert.equal(stopped.pid, null);
  assert.deepEqual(
    launchd.calls.find((call) => call[0] === 'bootout'),
    ['bootout', 'gui/501/com.farmslot.gateway.dev'],
  );

  launchd.calls.length = 0;
  assert.equal((await service.start()).pid, 4243);
  assert.deepEqual(verbs(launchd), ['enable', 'bootstrap']);

  // Loaded but not running (crashed between throttles): kickstart, no reload.
  launchd.jobs.get('com.farmslot.gateway.dev')!.pid = null;
  launchd.calls.length = 0;
  assert.equal((await service.start()).pid, 4244);
  assert.deepEqual(verbs(launchd), ['kickstart']);
});

test('stop reports a refused bootout apart from a process that outlives the unload', async (t) => {
  const { checkout, launchd, home, service } = setup(t);
  await service.install(config(checkout.root, home));
  launchd.bootoutRefusals = 1;
  await assert.rejects(
    service.stop(0),
    /launchctl bootout gui\/501\/com\.farmslot\.gateway failed \(exit 5\): Boot-out failed: 5: Input\/output error/,
  );
  assert.equal(service.status().loaded, true);
  launchd.lingerOnBootout = true;
  await assert.rejects(
    service.stop(0),
    /com\.farmslot\.gateway was unloaded but its process 4242 is still running/,
  );
  // A retry keeps waiting on the lingering process (never succeeds early or lets uninstall delete the plist).
  await assert.rejects(
    service.stop(0),
    /com\.farmslot\.gateway was unloaded but its process 4242 is still running/,
  );
  await assert.rejects(service.start(0), /previous process 4242 is still running after unload/);
  assert.equal(existsSync(service.plist), true);
  // Once the process exits, stop succeeds and clears the stopping-pid marker.
  launchd.lingering.delete(4242);
  await service.stop(0);
  assert.equal(existsSync(`${service.plist}.stopping-pid`), false);
});

test('launchctl print probe errors propagate instead of reporting unloaded', async (t) => {
  const { checkout, launchd, home, service } = setup(t);
  await service.install(config(checkout.root, home));
  const realLaunchctl = launchd.host.launchctl;
  launchd.host.launchctl = (args) =>
    args[0] === 'print'
      ? { status: 1, stdout: '', stderr: 'Operation not permitted' }
      : realLaunchctl(args);
  assert.throws(
    () => service.loaded(),
    /launchctl print gui\/501\/com\.farmslot\.gateway failed \(exit 1\): Operation not permitted/,
  );
  await assert.rejects(
    service.stop(0),
    /launchctl print gui\/501\/com\.farmslot\.gateway failed \(exit 1\): Operation not permitted/,
  );
});

test('stopping-pid marker ignores a reused PID with a different start time', async (t) => {
  const { checkout, launchd, home, service } = setup(t);
  await service.install(config(checkout.root, home));
  let startStamp = 'Mon Nov 30 15:00:00 2026';
  launchd.host.processStartTime = () => startStamp;
  launchd.lingerOnBootout = true;
  await assert.rejects(
    service.stop(0),
    /com\.farmslot\.gateway was unloaded but its process 4242 is still running/,
  );
  // PID 4242 is now held by an unrelated newer process with a different start timestamp.
  startStamp = 'Mon Nov 30 15:05:00 2026';
  await service.stop(0);
  assert.equal(existsSync(`${service.plist}.stopping-pid`), false);
});

test('restart reloads the job; bootstrap is retried before it fails', async (t) => {
  const { checkout, launchd, home, service } = setup(t);
  await service.install(config(checkout.root, home));
  launchd.calls.length = 0;
  launchd.bootstrapFailures = 2;
  assert.equal((await service.restart()).pid, 4243);
  assert.deepEqual(verbs(launchd), ['bootout', 'enable', 'bootstrap', 'bootstrap', 'bootstrap']);

  await service.stop();
  launchd.bootstrapFailures = 5;
  await assert.rejects(service.start(), /bootstrap failed after 5 attempts/);
});

test('uninstall stops the job and removes its plist, keeping the log', async (t) => {
  const { checkout, home, service } = setup(t);
  await service.install(config(checkout.root, home));
  const status = await service.uninstall();
  assert.equal(status.installed, false);
  assert.equal(status.loaded, false);
  assert.equal(existsSync(service.plist), false);
  assert.equal(service.installedPort(), null);
  await assert.rejects(service.start(), /not installed; run: farmslot gateway install/);
});

test('logs tails the installed job log, whatever home the caller has', async (t) => {
  const { checkout, launchd, home, service } = setup(t);
  assert.deepEqual(service.logsCommand(50, false), {
    command: 'tail',
    args: ['-n', '50', join(home, 'logs', 'gateway.log')],
  });
  await service.install(config(checkout.root, home));
  const otherCaller = new GatewayService(launchd.host, 'prod', '/another/home');
  assert.deepEqual(otherCaller.logsCommand(10, true).args, [
    '-n',
    '10',
    '-F',
    join(home, 'logs', 'gateway.log'),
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
    () => service.start(),
    () => service.stop(),
    () => service.restart(),
    () => service.uninstall(),
  ])
    await assert.rejects(run(), GatewayServiceError);
  assert.equal(service.status().loaded, false);
  assert.deepEqual(launchd.calls, []);
});

test('the plist escapes XML in paths and environment and reads back', () => {
  const plist = renderGatewayPlist({
    ...config('/farm/a&b', '/home/<me>'),
    env: { NOTE: '"quoted"' },
  });
  assert.match(plist, /<string>\/farm\/a&amp;b\/services\/gateway\/dist\/index\.js<\/string>/);
  assert.match(plist, /<string>\/home\/&lt;me&gt;<\/string>/);
  assert.match(plist, /<string>&quot;quoted&quot;<\/string>/);
  assert.deepEqual(parseGatewayPlist(plist), {
    root: '/farm/a&b',
    home: '/home/<me>',
    port: 7777,
    host: '0.0.0.0',
    log: '/home/<me>/logs/gateway.log',
  });
});

test('the gateway plist abandons its process group so a reload leaves detached Chat hosts running', () => {
  const plist = renderGatewayPlist(config('/farm', '/home/me'));
  assert.match(plist, /<key>AbandonProcessGroup<\/key>\s*<true\/>/);
  assert.match(plist, /<key>KeepAlive<\/key>\s*<true\/>/);
});
