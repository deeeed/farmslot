import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { GatewayService } from '../gateway-service.js';
import { fakeLaunchd } from '../gateway-service.test-support.js';
import { fixtureCheckout } from '../prod-runtime.test-support.js';

import {
  captureHelperResultCheck,
  githubAccountsSection,
  poolSection,
  prodRuntimeSection,
  readinessSection,
  runDoctor,
} from './doctor.js';
import { readPool } from './pool-config.js';
import { workspaceAt, type WorkspaceState } from './workspace.js';

test('capture check surfaces env-override provenance on success', () => {
  const check = captureHelperResultCheck(
    '/opt/bin/capture-helper',
    'env:SITEED_CAPTURE_HELPER_BIN',
    {
      status: 0,
      stdout: '',
      stderr: '',
      error: undefined,
    },
  );
  assert.equal(check.ok, true);
  assert.equal(check.warn, undefined);
  assert.equal(
    check.detail,
    '/opt/bin/capture-helper doctor passed (via SITEED_CAPTURE_HELPER_BIN)',
  );
});

test('capture check surfaces env-override provenance on failure', () => {
  const check = captureHelperResultCheck('/opt/bin/capture-helper', 'env:CAPTURE_HELPER_PATH', {
    status: 1,
    stdout: '',
    stderr: 'permission denied',
    error: undefined,
  });
  assert.equal(check.ok, true);
  assert.equal(check.warn, true);
  assert.equal(
    check.detail,
    '/opt/bin/capture-helper doctor failed (via CAPTURE_HELPER_PATH): permission denied',
  );
});

test('capture check prints PATH resolution plainly, no provenance suffix', () => {
  const pass = captureHelperResultCheck('capture-helper', 'PATH', {
    status: 0,
    stdout: '',
    stderr: '',
  });
  assert.equal(pass.detail, 'capture-helper doctor passed');
  const fail = captureHelperResultCheck('capture-helper', 'PATH', {
    status: 1,
    stdout: '',
    stderr: 'boom',
  });
  assert.equal(fail.detail, 'capture-helper doctor failed: boom');
});

test('doctor rejects dated/versioned slot paths without blocking structural teardown reads', (t) => {
  const ws = workspaceAt(mkdtempSync(join(tmpdir(), 'pool-doctor-')));
  t.after(() => rmSync(ws.root, { recursive: true, force: true }));
  mkdirSync(join(ws.farmslotDir, 'pool'), { recursive: true });
  const state: WorkspaceState = {
    schema_version: 1,
    source: { mode: 'local', path: ws.farmslotDir },
    machine: 'm',
    pool_file: 'pool/test.json',
    packs: {},
    pool_migrations: { applied: [] },
  };
  const rejected = [
    '/repos/mobile-8.14.0/source',
    '/repos/release/v8.16.0',
    '/repos/mobile-20260930',
    '/repos/mobile-2026-09-30/source',
    '/repos/mobile_2026_09_30',
    '/repos/2026/09/30/mobile',
  ];
  const stable = ['/repos/mobile-pixel6/source', '/repos/app-2', '/repos/device-21261FDF6001SP'];
  const file = join(ws.farmslotDir, state.pool_file);
  for (const repo of [...rejected, ...stable]) {
    const slot = { id: 'm-app-1', repo, session: 'app-1' };
    writeFileSync(
      file,
      JSON.stringify({ machine: 'm', host: 'localhost', ssh_user: 'u', slots: [slot] }),
    );
    assert.deepEqual(readPool(file).slots, [slot], 'teardown still reads structurally valid slots');
    const checks = poolSection(ws, state).checks;
    assert.equal(
      checks.every((check) => check.ok),
      stable.includes(repo),
      repo,
    );
    if (rejected.includes(repo)) {
      assert.ok(
        checks.some(
          (check) => !check.ok && check.detail?.includes(slot.id) && check.hint?.includes('stable'),
        ),
      );
    }
  }
});

test('doctor reports missing, stale and current compiled gateway, node and UI', async (t) => {
  const checkout = fixtureCheckout(t);
  const home = join(checkout.root, 'home');
  const launchd = fakeLaunchd(t);
  const byName = async () =>
    new Map(
      (await prodRuntimeSection(checkout.root, home, launchd.host)).checks.map((check) => [
        check.name,
        check,
      ]),
    );

  let checks = await byName();
  for (const name of ['compiled gateway', 'compiled node', 'Command Center UI']) {
    const check = checks.get(name)!;
    assert.equal(check.ok, true, name);
    assert.equal(check.warn, true, name);
    assert.match(String(check.detail), /not built/, name);
  }
  assert.match(
    String(checks.get('compiled gateway')!.hint),
    /build-dist-atomic\.mjs .*@farmslot\/gateway @farmslot\/node/,
  );
  assert.match(
    String(checks.get('Command Center UI')!.hint),
    /workspace @farmslot\/command-center-ui build/,
  );
  assert.match(String(checks.get('gateway service')!.detail), /not installed/);

  checkout.build('gateway');
  checkout.build('node');
  checkout.buildUi();
  checks = await byName();
  for (const name of ['compiled gateway', 'compiled node', 'Command Center UI']) {
    assert.equal(checks.get(name)!.warn, undefined, name);
    assert.match(String(checks.get(name)!.detail), /\(current\)$/, name);
  }

  // A source edit after the build: the dist (input hash) and the UI (mtime) are stale.
  checkout.write('services/node/src/index.ts', 'export const edited = true;\n');
  checkout.touch('apps/command-center/ui/src/main.ts');
  checks = await byName();
  assert.match(String(checks.get('compiled node')!.detail), /older than its sources/);
  assert.equal(checks.get('compiled node')!.warn, true);
  assert.match(String(checks.get('Command Center UI')!.detail), /older than its sources/);
  assert.equal(checks.get('compiled gateway')!.warn, undefined);

  // An edit only to a workspace package the UI builds from also leaves the built UI stale.
  checkout.buildUi();
  assert.match(String((await byName()).get('Command Center UI')!.detail), /\(current\)$/);
  checkout.touch('packages/theme/src/index.ts');
  assert.match(String((await byName()).get('Command Center UI')!.detail), /older than its sources/);
});

test('doctor reports the gateway service health', async (t) => {
  const checkout = fixtureCheckout(t);
  checkout.build('gateway');
  const home = join(checkout.root, 'home');
  const launchd = fakeLaunchd(t);
  const service = new GatewayService(launchd.host, 'prod', home);
  await service.install({
    instance: 'prod',
    root: checkout.root,
    home,
    port: 7796,
    host: '127.0.0.1',
    nodeBinary: process.execPath,
  });
  const serviceCheck = async () =>
    (await prodRuntimeSection(checkout.root, home, launchd.host)).checks.find(
      (check) => check.name === 'gateway service com.farmslot.gateway',
    )!;
  assert.deepEqual(await serviceCheck(), {
    name: 'gateway service com.farmslot.gateway',
    ok: true,
    detail: `running pid 4242 on 127.0.0.1:7796 from ${checkout.root}`,
  });
  // A process launchd does not run answering on the port is not the service being healthy.
  const healthy = launchd.host.healthy;
  launchd.host.healthy = async () => false;
  assert.equal((await serviceCheck()).detail, 'pid 4242 does not answer /health on 127.0.0.1:7796');
  assert.equal((await serviceCheck()).hint, 'run: farmslot gateway logs');
  launchd.host.healthy = healthy;
  await service.stop();
  launchd.foreign.set(7796, { pid: 999, address: '*' });
  assert.equal((await serviceCheck()).detail, 'installed but not running');
  assert.equal((await serviceCheck()).hint, 'run: farmslot gateway start');

  // Headless macOS without a GUI launchd domain degrades to a warning instead of throwing.
  const realLaunchctl = launchd.host.launchctl;
  launchd.host.launchctl = (args) =>
    args[0] === 'print'
      ? { status: 1, stdout: '', stderr: 'Domain does not support specified action' }
      : realLaunchctl(args);
  const degraded = await serviceCheck();
  assert.equal(degraded.ok, true);
  assert.equal(degraded.warn, true);
  assert.match(String(degraded.detail), /launchd probe unavailable/);
});

test('readinessSection fails red requires, warns yellow ones and prints the exact fix', () => {
  const section = readinessSection({
    status: 'red',
    projectsDir: '/farm/projects',
    summary: { green: 1, yellow: 1, red: 1 },
    projects: [
      {
        project: 'app-farm',
        status: 'red',
        checks: [
          {
            id: 'a',
            kind: 'tool',
            name: 'git',
            status: 'green',
            detail: 'git 2.44.0',
            fix: 'unused',
          },
          {
            id: 'b',
            kind: 'env',
            name: 'SKILLS',
            status: 'yellow',
            detail: 'unset; detected /s',
            fix: 'export SKILLS=/s',
          },
          {
            id: 'c',
            kind: 'file',
            name: 'fixtures/.env',
            status: 'red',
            detail: 'missing',
            hint: 'ask the team for the token',
          },
        ],
      },
    ],
  });
  assert.equal(section.title, 'Readiness');
  assert.deepEqual(
    section.checks.map((check) => [check.name, check.ok, check.warn, check.hint]),
    [
      ['app-farm: tool git', true, false, undefined],
      ['app-farm: env SKILLS', true, true, 'export SKILLS=/s'],
      ['app-farm: file fixtures/.env', false, false, 'ask the team for the token'],
    ],
  );
  const none = readinessSection({
    status: 'green',
    projectsDir: '/farm/projects',
    summary: { green: 0, yellow: 0, red: 0 },
    projects: [],
  });
  assert.deepEqual(
    none.checks.map((check) => check.ok),
    [true],
  );
});

test('doctor diagnoses local GitHub owner mappings, active gh disagreements, missing accounts, and corrupt files', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'gh-doctor-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, 'home');
  const projectsDir = join(root, 'projects');
  mkdirSync(home, { recursive: true });
  mkdirSync(join(projectsDir, 'mobile'), { recursive: true });
  mkdirSync(join(projectsDir, 'personal'), { recursive: true });
  writeFileSync(
    join(projectsDir, 'mobile', 'project.json'),
    JSON.stringify({ ci: { repo: 'MetaMask/metamask-mobile' } }),
  );
  writeFileSync(
    join(projectsDir, 'personal', 'project.json'),
    JSON.stringify({ repo_url: 'git@github.com:deeeed/farmslot.git' }),
  );
  const env: NodeJS.ProcessEnv = { FARMSLOT_HOME: home };

  // 1. Multiple owners without local mapping -> warns.
  const unconfigured = githubAccountsSection(projectsDir, {
    env,
    probeGhAuth: () => ({
      available: true,
      accounts: [{ host: 'github.com', login: 'deeeed', active: true, state: 'success' }],
    }),
  });
  assert.equal(unconfigured.title, 'GitHub accounts');
  assert.equal(unconfigured.checks[0]?.ok, true);
  assert.equal(unconfigured.checks[0]?.warn, true);
  assert.match(String(unconfigured.checks[0]?.detail), /multiple GitHub owners/);

  // 2. Mapped account missing from gh keyring -> warns.
  writeFileSync(
    join(home, 'github-accounts.json'),
    JSON.stringify({ MetaMask: 'abretonc7s', deeeed: 'deeeed' }),
  );
  const missingKeyring = githubAccountsSection(projectsDir, {
    env,
    probeGhAuth: () => ({
      available: true,
      accounts: [{ host: 'github.com', login: 'deeeed', active: true, state: 'success' }],
    }),
  });
  const missingCheck = missingKeyring.checks.find((c) => c.name === 'gh keyring');
  assert.equal(missingCheck?.ok, true);
  assert.equal(missingCheck?.warn, true);
  assert.match(String(missingCheck?.detail), /abretonc7s/);

  // 3. Both accounts authenticated, active gh user disagrees with a mapped owner -> warns.
  const disagrees = githubAccountsSection(projectsDir, {
    env,
    probeGhAuth: () => ({
      available: true,
      accounts: [
        { host: 'github.com', login: 'deeeed', active: true, state: 'success' },
        { host: 'github.com', login: 'abretonc7s', active: false, state: 'success' },
      ],
    }),
  });
  const disagreeCheck = disagrees.checks.find((c) => c.name === 'gh keyring');
  assert.equal(disagreeCheck?.ok, true);
  assert.equal(disagreeCheck?.warn, true);
  assert.match(String(disagreeCheck?.detail), /active gh user is deeeed/);
  assert.match(String(disagreeCheck?.detail), /MetaMask -> abretonc7s/);

  // 4. All owners aligned with active gh user -> green with no warnings.
  writeFileSync(
    join(home, 'github-accounts.json'),
    JSON.stringify({ MetaMask: 'abretonc7s', deeeed: 'abretonc7s' }),
  );
  const aligned = githubAccountsSection(projectsDir, {
    env,
    probeGhAuth: () => ({
      available: true,
      accounts: [{ host: 'github.com', login: 'abretonc7s', active: true, state: 'success' }],
    }),
  });
  assert.ok(aligned.checks.every((check) => check.ok && !check.warn));

  // 5. Invalid JSON fails doctor cleanly without leaking tokens.
  const secret = 'ghp_DoctorSecretShouldNeverLeak12345';
  writeFileSync(join(home, 'github-accounts.json'), `{"MetaMask": "${secret}"`);
  const invalid = githubAccountsSection(projectsDir, { env });
  assert.equal(invalid.checks[0]?.ok, false);
  assert.ok(!String(invalid.checks[0]?.detail).includes(secret));
});

test('doctor quiets "not built" warnings on packaged/hosted installs without local source trees', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'prod-runtime-packaged-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, 'home');
  const launchd = fakeLaunchd(t);

  // Pure packaged/hosted install: no services/*/src and no apps/command-center/ui/src.
  const packaged = await prodRuntimeSection(root, home, launchd.host);
  assert.equal(packaged.title, 'Prod runtime');
  assert.ok(
    packaged.checks.every((check) => check.ok && !check.warn),
    'packaged/hosted install emits zero build warnings',
  );
  assert.ok(
    packaged.checks.every((check) => !String(check.detail ?? '').includes('not built')),
    'packaged/hosted install never reports "not built"',
  );
  const runtimeCheck = packaged.checks.find((check) => check.name === 'local source build');
  assert.equal(runtimeCheck?.ok, true);
  assert.match(String(runtimeCheck?.detail), /no local monorepo sources/);

  // Packaged prebuilt dist without local source files reports (packaged) without warning.
  mkdirSync(join(root, 'services', 'gateway', 'dist'), { recursive: true });
  writeFileSync(join(root, 'services', 'gateway', 'dist', 'index.js'), 'export {};\n');
  const withPrebuilt = await prodRuntimeSection(root, home, launchd.host);
  const gwCheck = withPrebuilt.checks.find((check) => check.name === 'compiled gateway');
  assert.equal(gwCheck?.ok, true);
  assert.equal(gwCheck?.warn, undefined);
  assert.match(String(gwCheck?.detail), /\(packaged\)$/);
  assert.equal(
    withPrebuilt.checks.find((check) => check.name === 'Command Center UI'),
    undefined,
  );
});

test('doctor keeps source-build checks for services present while omitting absent hosted UI sources', async (t) => {
  const checkout = fixtureCheckout(t);
  rmSync(join(checkout.root, 'apps', 'command-center', 'ui'), { recursive: true, force: true });
  const home = join(checkout.root, 'home');
  const launchd = fakeLaunchd(t);

  const section = await prodRuntimeSection(checkout.root, home, launchd.host, {});
  const byName = new Map(section.checks.map((check) => [check.name, check]));
  assert.equal(byName.get('compiled gateway')?.warn, true);
  assert.match(String(byName.get('compiled gateway')?.detail), /not built/);
  assert.equal(byName.get('compiled node')?.warn, true);
  assert.match(String(byName.get('compiled node')?.detail), /not built/);
  assert.equal(byName.has('Command Center UI'), false);
});

test('doctor suppresses "not built" warnings in FARMSLOT_MINIMAL, remote-gateway, and non-service TLS modes even with monorepo sources on disk', async (t) => {
  const checkout = fixtureCheckout(t);
  const home = join(checkout.root, 'home');
  mkdirSync(home, { recursive: true });
  const launchd = fakeLaunchd(t);
  const byName = async (env: NodeJS.ProcessEnv = {}) =>
    new Map(
      (await prodRuntimeSection(checkout.root, home, launchd.host, env)).checks.map((check) => [
        check.name,
        check,
      ]),
    );

  // 1. Any non-empty FARMSLOT_MINIMAL matches install.sh (`[ -n "${FARMSLOT_MINIMAL:-}" ]`)
  // and replaces all three "not built" warnings with [OK] informational checks.
  for (const val of ['1', '0', 'false']) {
    const minimal = await byName({ FARMSLOT_MINIMAL: val });
    for (const name of ['compiled gateway', 'compiled node', 'Command Center UI']) {
      const check = minimal.get(name)!;
      assert.equal(check.ok, true, `${name} with FARMSLOT_MINIMAL=${val}`);
      assert.equal(check.warn, undefined, `${name} with FARMSLOT_MINIMAL=${val}`);
      assert.equal(check.hint, undefined, `${name} with FARMSLOT_MINIMAL=${val}`);
      assert.match(String(check.detail), /skipped \(FARMSLOT_MINIMAL\)/, name);
      assert.doesNotMatch(String(check.detail), /not built/, name);
    }
  }

  // Unset or empty FARMSLOT_MINIMAL keeps genuine local-source "not built" warnings.
  for (const env of [{}, { FARMSLOT_MINIMAL: '' }]) {
    const nonMinimal = await byName(env);
    for (const name of ['compiled gateway', 'compiled node', 'Command Center UI']) {
      assert.equal(nonMinimal.get(name)?.warn, true, name);
      assert.match(String(nonMinimal.get(name)?.detail), /not built/);
    }
  }

  // 2. Remote FARMSLOT_URL suppresses "not built"; loopback FARMSLOT_URL keeps local warnings.
  const remoteEnv = await byName({ FARMSLOT_URL: 'wss://gateway.team.example:7778/ws' });
  for (const name of ['compiled gateway', 'compiled node', 'Command Center UI']) {
    assert.equal(remoteEnv.get(name)?.warn, undefined, name);
    assert.match(String(remoteEnv.get(name)?.detail), /remote gateway via FARMSLOT_URL/, name);
  }
  const loopbackEnv = await byName({ FARMSLOT_URL: 'ws://127.0.0.1:7777/ws' });
  for (const name of ['compiled gateway', 'compiled node', 'Command Center UI']) {
    assert.equal(loopbackEnv.get(name)?.warn, true, name);
    assert.match(String(loopbackEnv.get(name)?.detail), /not built/, name);
  }

  // 3. Active remote profile in gateways.json suppresses "not built"; active loopback profile does not.
  const gatewaysPath = join(home, 'gateways.json');
  writeFileSync(
    gatewaysPath,
    JSON.stringify({
      active: 'team',
      gateways: {
        team: { url: 'wss://team-gw.example/ws' },
        local: { url: 'ws://localhost:7777/ws' },
      },
    }),
  );
  const remoteProfile = await byName({});
  for (const name of ['compiled gateway', 'compiled node', 'Command Center UI']) {
    assert.equal(remoteProfile.get(name)?.warn, undefined, name);
    assert.match(String(remoteProfile.get(name)?.detail), /remote gateway profile 'team'/, name);
  }
  // Explicit loopback FARMSLOT_URL overrides the active remote profile.
  const loopbackOverride = await byName({ FARMSLOT_URL: 'ws://localhost:7777/ws' });
  assert.equal(loopbackOverride.get('compiled gateway')?.warn, true);
  assert.match(String(loopbackOverride.get('compiled gateway')?.detail), /not built/);

  // Switching active profile to loopback restores local "not built" warnings.
  writeFileSync(
    gatewaysPath,
    JSON.stringify({
      active: 'local',
      gateways: {
        team: { url: 'wss://team-gw.example/ws' },
        local: { url: 'ws://localhost:7777/ws' },
      },
    }),
  );
  const localProfile = await byName({});
  for (const name of ['compiled gateway', 'compiled node', 'Command Center UI']) {
    assert.equal(localProfile.get(name)?.warn, true, name);
    assert.match(String(localProfile.get(name)?.detail), /not built/, name);
  }

  // Corrupt gateways.json degrades cleanly without throwing (gatewaySection reports the failure).
  writeFileSync(gatewaysPath, '{not valid json');
  const corruptProfile = await byName({});
  assert.equal(corruptProfile.get('compiled gateway')?.warn, true);
  rmSync(gatewaysPath);

  // 4. Provisioned TLS certs skip local Command Center UI "not built" when no local launchd
  // gateway service is installed, while keeping local compiled gateway/node checks active.
  mkdirSync(join(home, 'certs'), { recursive: true });
  writeFileSync(join(home, 'certs', 'farmslot-local.pem'), 'cert\n');
  writeFileSync(join(home, 'certs', 'farmslot-local-key.pem'), 'key\n');
  const tlsHosted = await byName({});
  assert.equal(tlsHosted.get('Command Center UI')?.ok, true);
  assert.equal(tlsHosted.get('Command Center UI')?.warn, undefined);
  assert.match(String(tlsHosted.get('Command Center UI')?.detail), /hosted Command Center via TLS/);
  assert.equal(tlsHosted.get('compiled gateway')?.warn, true);
  assert.match(String(tlsHosted.get('compiled gateway')?.detail), /not built/);
  assert.equal(tlsHosted.get('compiled node')?.warn, true);

  // 5. Once a local launchd gateway service is installed, neither TLS certs nor remote profiles
  // hide missing local UI or compiled-service builds (only explicit FARMSLOT_MINIMAL does).
  checkout.build('gateway');
  const service = new GatewayService(launchd.host, 'prod', home);
  await service.install({
    instance: 'prod',
    root: checkout.root,
    home,
    port: 7796,
    host: '127.0.0.1',
    nodeBinary: process.execPath,
  });
  const withLocalService = await byName({ FARMSLOT_URL: 'wss://gateway.team.example:7778/ws' });
  assert.match(String(withLocalService.get('compiled gateway')?.detail), /\(current\)$/);
  for (const name of ['compiled node', 'Command Center UI']) {
    assert.equal(withLocalService.get(name)?.warn, true, `${name} with installed local service`);
    assert.match(String(withLocalService.get(name)?.detail), /not built/, name);
  }
  const minimalWithService = await byName({ FARMSLOT_MINIMAL: '1' });
  for (const name of ['compiled node', 'Command Center UI']) {
    assert.equal(minimalWithService.get(name)?.warn, undefined, name);
    assert.match(String(minimalWithService.get(name)?.detail), /skipped \(FARMSLOT_MINIMAL\)/);
  }
  rmSync(service.plist, { force: true });
  rmSync(join(home, 'certs'), { recursive: true, force: true });

  // 6. Built-and-stale artifacts still warn under FARMSLOT_MINIMAL=1; built-and-current stay (current).
  checkout.write('services/gateway/src/index.ts', 'export const stale = true;\n');
  checkout.build('node');
  const mixedMinimal = await byName({ FARMSLOT_MINIMAL: '1' });
  assert.equal(mixedMinimal.get('compiled gateway')?.warn, true);
  assert.match(String(mixedMinimal.get('compiled gateway')?.detail), /older than its sources/);
  assert.equal(mixedMinimal.get('compiled node')?.warn, undefined);
  assert.match(String(mixedMinimal.get('compiled node')?.detail), /\(current\)$/);
  assert.equal(mixedMinimal.get('Command Center UI')?.warn, undefined);
  assert.match(
    String(mixedMinimal.get('Command Center UI')?.detail),
    /skipped \(FARMSLOT_MINIMAL\)/,
  );
});

test('runDoctor hides advisory Pack parity by default while preserving structured packParity, hard failures, and opt-in output', async (t) => {
  const wsRoot = mkdtempSync(join(tmpdir(), 'doctor-pack-parity-'));
  t.after(() => rmSync(wsRoot, { recursive: true, force: true }));
  const ws = workspaceAt(wsRoot);
  const home = join(wsRoot, 'home');
  mkdirSync(join(ws.farmslotDir, 'projects', 'sample-farm'), { recursive: true });
  mkdirSync(join(ws.farmslotDir, 'pool'), { recursive: true });
  mkdirSync(home, { recursive: true });
  writeFileSync(
    join(ws.farmslotDir, 'projects', 'sample-farm', 'project.json'),
    JSON.stringify({ name: 'sample-farm' }),
  );
  // Isolate PATH and FARMSLOT_HOME so real runDoctor stays fast (<1s) without probing host tools/gateways.
  const prevPath = process.env.PATH;
  const prevHome = process.env.FARMSLOT_HOME;
  const prevParity = process.env.FARMSLOT_DOCTOR_PACK_PARITY;
  const prevVerbose = process.env.FARMSLOT_DOCTOR_VERBOSE;
  process.env.PATH = '';
  process.env.FARMSLOT_HOME = home;
  delete process.env.FARMSLOT_DOCTOR_PACK_PARITY;
  delete process.env.FARMSLOT_DOCTOR_VERBOSE;
  t.after(() => {
    if (prevPath === undefined) delete process.env.PATH;
    else process.env.PATH = prevPath;
    if (prevHome === undefined) delete process.env.FARMSLOT_HOME;
    else process.env.FARMSLOT_HOME = prevHome;
    if (prevParity === undefined) delete process.env.FARMSLOT_DOCTOR_PACK_PARITY;
    else process.env.FARMSLOT_DOCTOR_PACK_PARITY = prevParity;
    if (prevVerbose === undefined) delete process.env.FARMSLOT_DOCTOR_VERBOSE;
    else process.env.FARMSLOT_DOCTOR_VERBOSE = prevVerbose;
  });

  const env: NodeJS.ProcessEnv = { ...process.env, FARMSLOT_HOME: home };
  const defaultReport = await runDoctor(ws, { env });
  assert.equal(
    defaultReport.sections.some((section) => section.title === 'Pack parity'),
    false,
    'default doctor omits maintainer-only advisory Pack parity section',
  );
  assert.equal(defaultReport.packParity.length, 1);
  assert.equal(defaultReport.packParity[0]?.project, 'sample-farm');

  const explicitReport = await runDoctor(ws, { env, includePackParity: true });
  const explicitSection = explicitReport.sections.find(
    (section) => section.title === 'Pack parity',
  );
  assert.ok(explicitSection, 'explicit includePackParity shows Pack parity section');
  assert.match(String(explicitSection?.checks[0]?.detail), /parity/);

  const envOptIn = await runDoctor(ws, {
    env: { ...env, FARMSLOT_DOCTOR_PACK_PARITY: '1' },
  });
  assert.ok(
    envOptIn.sections.some((section) => section.title === 'Pack parity'),
    'FARMSLOT_DOCTOR_PACK_PARITY=1 shows Pack parity section',
  );

  // Hard failure (ambiguous execution templates) still surfaces in default doctor and fails report.ok.
  mkdirSync(join(ws.farmslotDir, 'projects', 'ambiguous-farm', 'templates', 'worker'), {
    recursive: true,
  });
  writeFileSync(
    join(ws.farmslotDir, 'projects', 'ambiguous-farm', 'project.json'),
    JSON.stringify({ name: 'ambiguous-farm', execution_templates: { sources: [], defaults: [] } }),
  );
  writeFileSync(
    join(ws.farmslotDir, 'projects', 'ambiguous-farm', 'templates', 'worker', 'dev.md'),
    '# dev\n',
  );
  writeFileSync(
    join(ws.farmslotDir, 'projects', 'ambiguous-farm', 'templates', 'worker', 'dev-interactive.md'),
    '# dev interactive\n',
  );
  const failingReport = await runDoctor(ws, { env });
  const failingParity = failingReport.sections.find((section) => section.title === 'Pack parity');
  assert.equal(failingReport.ok, false);
  assert.equal(failingParity?.checks.length, 1);
  assert.equal(failingParity?.checks[0]?.name, 'ambiguous-farm execution templates');
  assert.equal(failingParity?.checks[0]?.ok, false);
});

test('runDoctor forwards env to prodRuntimeSection so FARMSLOT_MINIMAL=1 quiets source-checkout "not built" warnings', async (t) => {
  const wsRoot = mkdtempSync(join(tmpdir(), 'doctor-minimal-env-'));
  t.after(() => rmSync(wsRoot, { recursive: true, force: true }));
  const ws = workspaceAt(wsRoot);
  const home = join(wsRoot, 'home');
  mkdirSync(join(ws.farmslotDir, 'services', 'gateway', 'src'), { recursive: true });
  mkdirSync(join(ws.farmslotDir, 'services', 'node', 'src'), { recursive: true });
  mkdirSync(join(ws.farmslotDir, 'apps', 'command-center', 'ui', 'src'), { recursive: true });
  mkdirSync(home, { recursive: true });
  writeFileSync(
    join(ws.farmslotDir, 'services', 'gateway', 'package.json'),
    '{"name":"@farmslot/gateway"}',
  );
  writeFileSync(join(ws.farmslotDir, 'services', 'gateway', 'src', 'index.ts'), 'export {};\n');
  writeFileSync(
    join(ws.farmslotDir, 'services', 'node', 'package.json'),
    '{"name":"@farmslot/node"}',
  );
  writeFileSync(join(ws.farmslotDir, 'services', 'node', 'src', 'index.ts'), 'export {};\n');
  writeFileSync(
    join(ws.farmslotDir, 'apps', 'command-center', 'ui', 'package.json'),
    '{"name":"@farmslot/command-center-ui"}',
  );
  writeFileSync(
    join(ws.farmslotDir, 'apps', 'command-center', 'ui', 'src', 'main.ts'),
    'export {};\n',
  );

  const prevPath = process.env.PATH;
  const prevHome = process.env.FARMSLOT_HOME;
  process.env.PATH = '';
  process.env.FARMSLOT_HOME = home;
  t.after(() => {
    if (prevPath === undefined) delete process.env.PATH;
    else process.env.PATH = prevPath;
    if (prevHome === undefined) delete process.env.FARMSLOT_HOME;
    else process.env.FARMSLOT_HOME = prevHome;
  });

  const minimalReport = await runDoctor(ws, {
    env: { PATH: '', FARMSLOT_HOME: home, FARMSLOT_MINIMAL: '1' },
  });
  const prod = minimalReport.sections.find((section) => section.title === 'Prod runtime');
  assert.ok(prod);
  assert.ok(prod.checks.every((check) => check.ok && !check.warn));
  assert.ok(prod.checks.every((check) => !String(check.detail ?? '').includes('not built')));
  assert.ok(prod.checks.some((check) => check.detail === 'skipped (FARMSLOT_MINIMAL)'));
});
