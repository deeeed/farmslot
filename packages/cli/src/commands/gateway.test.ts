import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { Command } from 'commander';

import { gatewayPlistPath, parseGatewayPlist } from '../gateway-service.js';
import { fakeLaunchd } from '../gateway-service.test-support.js';
import { plistString } from '../plist-xml.js';
import { fixtureCheckout } from '../prod-runtime.test-support.js';

import { isGatewayHomeActivated, redactProfile, registerServiceSubcommands } from './gateway.js';

test('redactProfile never exposes the secret in any output shape', () => {
  const entry = redactProfile(
    'lab',
    { url: 'wss://lab:7777', authMode: 'token', secret: 'topsecret' },
    'lab',
  );
  assert.deepEqual(entry, {
    name: 'lab',
    url: 'wss://lab:7777',
    active: true,
    authMode: 'token',
    loggedIn: true,
  });
  assert.ok(!JSON.stringify(entry).includes('topsecret'));
});

test('isGatewayHomeActivated inspects the target FARMSLOT_HOME rather than default ~/.farmslot', (t) => {
  const activatedHome = mkdtempSync(path.join(tmpdir(), 'farmslot-gw-activated-'));
  const unactivatedHome = mkdtempSync(path.join(tmpdir(), 'farmslot-gw-empty-'));
  t.after(() => {
    rmSync(activatedHome, { recursive: true, force: true });
    rmSync(unactivatedHome, { recursive: true, force: true });
  });
  const v1Store = JSON.stringify({
    schemaVersion: 1,
    activatedAt: '2026-08-08T03:02:51.230Z',
    principals: [],
    credentials: [],
  });
  const storeFile = path.join(activatedHome, 'credentials.json');
  writeFileSync(storeFile, v1Store);
  assert.equal(isGatewayHomeActivated(activatedHome), true);
  // Read-only activation check must not rewrite or migrate schema-v1 stores before install succeeds.
  assert.equal(readFileSync(storeFile, 'utf8'), v1Store);
  assert.equal(isGatewayHomeActivated(unactivatedHome), false);
});

test('gateway install resolves relative FARMSLOT_HOME and binds 0.0.0.0 when activated or 127.0.0.1 when unactivated', async (t) => {
  const checkout = fixtureCheckout(t);
  checkout.build('gateway');
  const launchd = fakeLaunchd(t);
  const sandbox = realpathSync(mkdtempSync(path.join(tmpdir(), 'farmslot-gw-install-cmd-')));
  const emptyUserHome = path.join(sandbox, 'user-home');
  const activatedHome = path.join(sandbox, 'dev-home');
  const unactivatedHome = path.join(sandbox, 'fresh-home');
  mkdirSync(emptyUserHome, { recursive: true });
  mkdirSync(activatedHome, { recursive: true });
  mkdirSync(unactivatedHome, { recursive: true });
  writeFileSync(
    path.join(activatedHome, 'credentials.json'),
    JSON.stringify({
      schemaVersion: 2,
      activatedAt: '2026-08-08T03:02:51.230Z',
      principals: [],
      credentials: [],
      personSessions: [],
      personAccessTokens: [],
    }),
  );

  const prevHome = process.env.HOME;
  const prevFarmslotHome = process.env.FARMSLOT_HOME;
  const prevPoolDir = process.env.FARMSLOT_POOL_DIR;
  const prevProjectsDir = process.env.FARMSLOT_PROJECTS_DIR;
  const prevCwd = process.cwd();
  t.after(() => {
    process.chdir(prevCwd);
    if (prevPoolDir === undefined) delete process.env.FARMSLOT_POOL_DIR;
    else process.env.FARMSLOT_POOL_DIR = prevPoolDir;
    if (prevProjectsDir === undefined) delete process.env.FARMSLOT_PROJECTS_DIR;
    else process.env.FARMSLOT_PROJECTS_DIR = prevProjectsDir;
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    if (prevFarmslotHome === undefined) delete process.env.FARMSLOT_HOME;
    else process.env.FARMSLOT_HOME = prevFarmslotHome;
    rmSync(sandbox, { recursive: true, force: true });
  });

  const runInstall = async (args: string[]) => {
    const program = new Command().option('--json', 'json output');
    const gateway = program.command('gateway');
    registerServiceSubcommands(
      gateway,
      () => launchd.host,
      () => checkout.root,
    );
    const stdoutWrite = process.stdout.write;
    process.stdout.write = (() => true) as typeof process.stdout.write;
    try {
      await program.parseAsync(['node', 'farmslot', '--json', 'gateway', 'install', ...args]);
    } finally {
      process.stdout.write = stdoutWrite;
    }
  };

  process.env.HOME = emptyUserHome;
  process.chdir(sandbox);
  process.env.FARMSLOT_HOME = './dev-home';
  const certsDir = path.join(activatedHome, 'certs');
  mkdirSync(certsDir, { recursive: true });
  writeFileSync(path.join(certsDir, 'farmslot-local.pem'), 'cert');
  writeFileSync(path.join(certsDir, 'farmslot-local-key.pem'), 'key');
  // The shell's pool/projects overrides are where onboarding registered packs and slots.
  process.env.FARMSLOT_POOL_DIR = './pool-override';
  process.env.FARMSLOT_PROJECTS_DIR = path.join(sandbox, 'projects-override');
  await runInstall(['--instance', 'dev', '--port', '7801']);
  delete process.env.FARMSLOT_POOL_DIR;
  delete process.env.FARMSLOT_PROJECTS_DIR;
  const devPlistRaw = readFileSync(gatewayPlistPath(launchd.host, 'dev'), 'utf8');
  const devPlist = parseGatewayPlist(devPlistRaw);
  assert.ok(devPlist);
  assert.equal(devPlist.home, path.resolve(activatedHome));
  assert.equal(devPlist.host, '0.0.0.0');
  assert.equal(devPlist.port, 7801);
  assert.equal(plistString(devPlistRaw, 'FARMSLOT_POOL_DIR'), path.join(sandbox, 'pool-override'));
  assert.equal(
    plistString(devPlistRaw, 'FARMSLOT_PROJECTS_DIR'),
    path.join(sandbox, 'projects-override'),
  );
  assert.equal(
    plistString(devPlistRaw, 'FARMSLOT_GATEWAY_TLS_CERT'),
    path.resolve(certsDir, 'farmslot-local.pem'),
  );
  assert.equal(
    plistString(devPlistRaw, 'FARMSLOT_GATEWAY_TLS_KEY'),
    path.resolve(certsDir, 'farmslot-local-key.pem'),
  );

  process.env.FARMSLOT_HOME = unactivatedHome;
  const prodLaunchd = fakeLaunchd(t);
  const program = new Command().option('--json', 'json output');
  registerServiceSubcommands(
    program.command('gateway'),
    () => prodLaunchd.host,
    () => checkout.root,
  );
  const stdoutWrite = process.stdout.write;
  process.stdout.write = (() => true) as typeof process.stdout.write;
  try {
    await program.parseAsync([
      'node',
      'farmslot',
      '--json',
      'gateway',
      'install',
      '--instance',
      'prod',
      '--port',
      '7777',
    ]);
  } finally {
    process.stdout.write = stdoutWrite;
  }
  const prodPlistRaw = readFileSync(gatewayPlistPath(prodLaunchd.host, 'prod'), 'utf8');
  assert.equal(plistString(prodPlistRaw, 'FARMSLOT_POOL_DIR'), undefined);
  const prodPlist = parseGatewayPlist(prodPlistRaw);
  assert.ok(prodPlist);
  assert.equal(prodPlist.home, path.resolve(unactivatedHome));
  assert.equal(prodPlist.host, '127.0.0.1');
});
