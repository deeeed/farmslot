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
