import assert from 'node:assert/strict';
import { readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test, { type TestContext } from 'node:test';

import { Command } from 'commander';

import { GatewayService } from '../gateway-service.js';
import { type FakeLaunchd, fakeLaunchd } from '../gateway-service.test-support.js';
import { fixtureCheckout } from '../prod-runtime.test-support.js';

import { registerServiceSubcommands } from './gateway.js';
import { registerGatewayDeployCommand } from './gateway-deploy-command.js';

const MINUTE = 60_000;

/** Runs a command with its output captured; `process.exit` throws so a failure ends it. */
async function invoke(t: TestContext, register: (gateway: Command) => void, args: string[]) {
  const program = new Command().option('--json').option('--url <url>').option('--gateway <name>');
  register(program.command('gateway'));
  const text = { stdout: '', stderr: '' };
  const mocks = (['stdout', 'stderr'] as const).map((name) =>
    t.mock.method(process[name], 'write', (chunk: string | Uint8Array) => {
      text[name] += String(chunk);
      return true;
    }),
  );
  let failed = false;
  const exit = t.mock.method(process, 'exit', () => {
    failed = true;
    throw new Error('process.exit');
  });
  try {
    await program.parseAsync(['node', 'farmslot', ...args]);
  } catch (error) {
    if (!failed) throw error;
  } finally {
    for (const mock of [...mocks, exit]) mock.mock.restore();
  }
  return { ...text, failed };
}

/** A current checkout whose prod gateway service runs, its process `startedAgo` ms old. */
async function deployable(t: TestContext, { install = true, startedAgo = 0 } = {}) {
  const launchd = fakeLaunchd(t);
  const checkout = fixtureCheckout(t);
  checkout.build('gateway');
  checkout.build('node');
  const home = path.join(checkout.root, 'home');
  const service = new GatewayService(launchd.host, 'prod', home);
  if (install)
    await service.install({
      instance: 'prod',
      root: checkout.root,
      home,
      port: 7777,
      host: '127.0.0.1',
      nodeBinary: process.execPath,
    });
  const entry = path.join(checkout.root, 'services/gateway/dist/.build-hash');
  const gatewayProcess = { started: statSync(entry).mtimeMs + MINUTE - startedAgo };
  const startedAt = () => gatewayProcess.started;
  launchd.calls.length = 0;
  const builds: string[][] = [];
  /** What the next build script rebuilds, the gateway `built` ms after its process started. */
  const changes = { gateway: false, ui: false, built: MINUTE };
  const deploy = (...args: string[]) =>
    invoke(
      t,
      (gateway) =>
        registerGatewayDeployCommand(gateway, {
          serviceFor: () => service,
          root: () => checkout.root,
          startedAt,
          build: (script, scriptArgs) => {
            builds.push([script, ...scriptArgs]);
            if (script === 'build-dist-atomic.mjs' && changes.gateway) {
              checkout.write('services/gateway/src/index.ts', `// ${Math.random()}\n`);
              checkout.build('gateway');
              const later = new Date(gatewayProcess.started + changes.built);
              utimesSync(entry, later, later);
            }
            if (script === 'build-ui-atomic.mjs' && changes.ui)
              checkout.write('apps/command-center/ui/dist/.build-hash', 'next\n');
          },
        }),
      ['--json', ...args.filter((arg) => arg.startsWith('--url=')), 'gateway', 'deploy'].concat(
        args.filter((arg) => !arg.startsWith('--url=')),
      ),
    );
  return { launchd, checkout, service, builds, changes, deploy, gatewayProcess };
}

const restarts = (launchd: FakeLaunchd) =>
  launchd.calls.filter(([verb]) => verb === 'bootout' || verb === 'bootstrap').map(([v]) => v);
const RESTARTED = ['bootout', 'bootstrap'];

test('gateway deploy restarts for a rebuilt gateway, not for a rebuilt UI', async (t) => {
  const f = await deployable(t);
  f.changes.ui = true;
  const ui = JSON.parse((await f.deploy()).stdout);
  assert.deepEqual(
    [ui.gateway, ui.node, ui.ui, ui.restarted],
    ['current', 'current', 'rebuilt', null],
  );
  assert.deepEqual(restarts(f.launchd), []);
  assert.deepEqual(f.builds, [
    ['build-dist-atomic.mjs', f.checkout.root, '@farmslot/gateway', '@farmslot/node'],
    ['build-ui-atomic.mjs', f.checkout.root],
  ]);

  f.changes.ui = false;
  f.changes.gateway = true;
  const gateway = JSON.parse((await f.deploy()).stdout);
  assert.deepEqual([gateway.gateway, gateway.ui], ['rebuilt', 'current']);
  assert.equal(gateway.restarted, 'gateway rebuilt');
  assert.deepEqual(restarts(f.launchd), RESTARTED);
});

test('gateway deploy restarts a process older than a build nobody restarted it onto', async (t) => {
  const f = await deployable(t, { startedAgo: 2 * MINUTE });
  const result = JSON.parse((await f.deploy()).stdout);
  assert.equal(result.gateway, 'current');
  assert.match(result.restarted, /predates the current build/);
  assert.deepEqual(restarts(f.launchd), RESTARTED);
});

test('gateway deploy keeps a process started within the second its build finished', async (t) => {
  const f = await deployable(t, { startedAgo: MINUTE + 999 });
  assert.equal(JSON.parse((await f.deploy()).stdout).restarted, null);
  assert.deepEqual(restarts(f.launchd), []);
});

test('gateway deploy does not restart again a gateway already restarted onto its build', async (t) => {
  const f = await deployable(t);
  f.changes.gateway = true;
  f.gatewayProcess.started += 10 * MINUTE;
  f.changes.built = -5 * MINUTE;
  const result = JSON.parse((await f.deploy()).stdout);
  assert.deepEqual([result.gateway, result.restarted], ['rebuilt', null]);
  assert.deepEqual(restarts(f.launchd), []);
});

test('gateway deploy never restarts a service stopped or reinstalled while it built', async (t) => {
  const other = fixtureCheckout(t);
  other.build('gateway');
  for (const reinstall of [false, true]) {
    const f = await deployable(t);
    f.changes.gateway = true;
    // Between the decision to restart and the restart itself.
    const status = f.service.status.bind(f.service);
    t.mock.method(f.service, 'status', () => {
      const seen = status();
      const plist = readFileSync(f.service.plist, 'utf8');
      if (reinstall) writeFileSync(f.service.plist, plist.replaceAll(f.checkout.root, other.root));
      else f.launchd.host.launchctl(['bootout', 'gui/501/com.farmslot.gateway']);
      f.launchd.calls.length = 0;
      return seen;
    });
    const result = await f.deploy();
    assert.equal(result.failed, true);
    assert.match(
      result.stderr,
      reinstall ? /deploy from that checkout/ : /stopped or reinstalled during the deploy/,
    );
    assert.deepEqual(restarts(f.launchd), []);
  }
});

test('gateway deploy keeps the running gateway when the build has no entry point', async (t) => {
  const f = await deployable(t);
  rmSync(path.join(f.checkout.root, 'services/gateway/dist/index.js'));
  const result = await f.deploy('--restart');
  assert.equal(result.failed, true);
  assert.match(result.stderr, /missing from its build; run again with --force/);
  assert.deepEqual(restarts(f.launchd), []);
});

test('gateway deploy --force rebuilds and restarts, --restart only restarts, --skip-ui leaves the UI', async (t) => {
  const f = await deployable(t);
  assert.equal(JSON.parse((await f.deploy('--force')).stdout).restarted, '--force');
  assert.deepEqual(
    f.builds.map((build) => build[1]),
    ['--force', '--force'],
  );
  f.builds.length = 0;
  f.launchd.calls.length = 0;
  const result = JSON.parse((await f.deploy('--restart', '--skip-ui')).stdout);
  assert.deepEqual([result.restarted, result.ui], ['--restart', 'skipped']);
  assert.deepEqual(
    f.builds.map(([script]) => script),
    ['build-dist-atomic.mjs'],
  );
  assert.deepEqual(restarts(f.launchd), RESTARTED);
});

test('gateway deploy --drain drains before the restart, and never another gateway', async (t) => {
  const f = await deployable(t);
  f.changes.gateway = true;
  const result = await f.deploy('--drain', '--url=ws://127.0.0.1:1');
  assert.equal(result.failed, true);
  assert.match(result.stderr, /--drain targets the installed com\.farmslot\.gateway service/);
  assert.deepEqual(restarts(f.launchd), [], 'no restart without its drain');
});

test('gateway deploy leaves a stopped service stopped and builds where none is installed', async (t) => {
  const stopped = await deployable(t);
  await stopped.service.stop();
  stopped.launchd.calls.length = 0;
  stopped.changes.gateway = true;
  assert.equal(JSON.parse((await stopped.deploy()).stdout).restarted, null);
  assert.deepEqual(restarts(stopped.launchd), []);
  assert.ok(JSON.parse((await stopped.deploy('--restart')).stdout).service.pid, 'asked to restart');

  const absent = await deployable(t, { install: false });
  assert.equal(JSON.parse((await absent.deploy()).stdout).service.installed, false);
  assert.equal(absent.builds.length, 2);
});

test('gateway deploy refuses, before building, a service it cannot put on this build', async (t) => {
  const absent = await deployable(t, { install: false });
  const missing = await absent.deploy('--restart');
  assert.equal(missing.failed, true);
  assert.match(missing.stderr, /not installed; run: farmslot gateway install/);
  assert.deepEqual(absent.builds, []);

  const f = await deployable(t);
  const other = fixtureCheckout(t);
  const result = await invoke(
    t,
    (gateway) =>
      registerGatewayDeployCommand(gateway, {
        serviceFor: () => f.service,
        root: () => other.root,
        startedAt: () => null,
        build: () => assert.fail('built for another checkout'),
      }),
    ['gateway', 'deploy'],
  );
  assert.equal(result.failed, true);
  assert.match(result.stderr, /deploy from that checkout/);
});

test('gateway restart warns when the gateway or UI it serves is not built from its sources', async (t) => {
  const f = await deployable(t);
  const restart = () =>
    invoke(
      t,
      (gateway) =>
        registerServiceSubcommands(
          gateway,
          () => f.launchd.host,
          () => f.checkout.root,
        ),
      ['--json', 'gateway', 'restart'],
    );
  f.checkout.write('services/gateway/src/index.ts', 'export const edited = true;\n');
  const stale = await restart();
  assert.equal(stale.failed, false);
  assert.equal(JSON.parse(stale.stdout).action, 'restarted');
  assert.match(
    stale.stderr,
    /warning:.* gateway stale, UI not built in .*farmslot gateway deploy\n/,
  );
  assert.deepEqual(restarts(f.launchd), RESTARTED);

  f.checkout.build('gateway');
  f.checkout.buildUi();
  assert.equal((await restart()).stderr, '');

  // A checkout the check cannot read is reported, and still restarts.
  f.checkout.write('apps/command-center/ui/package.json', '{');
  const unreadable = await restart();
  assert.equal(unreadable.failed, false);
  assert.match(unreadable.stderr, /could not compare the build/);
});
