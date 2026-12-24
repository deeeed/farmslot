import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import type { WorkerCliHealth } from '@farmslot/protocol';

import { main as probeProviderRoots } from '../../../../scripts/lib/provider-root-probe.mjs';
import { markMachineOnline, updateMachineMetrics } from '../fleet/node-health.js';
import type { ProviderRootFact, ProviderRootRequest } from '../host-services/provider-roots.js';

import { nodeRedeployCommand } from './gateway-doctor-deploy-parity.js';
import { type NodeParityReport, nodeParitySection } from './gateway-doctor-parity.js';

const GATEWAY = 'a'.repeat(40);
const request = (root: string): ProviderRootRequest => ({
  env: 'ACME_PACKAGE_ROOT',
  root,
  module: '@acme/harness/provider',
  packages: ['@acme/harness', '@legacy/harness'],
});
const installed = (version: string): ProviderRootFact => ({
  root: `/p/${version}/lib/node_modules/@acme/harness`,
  name: '@acme/harness',
  version,
  sourceCheckout: false,
  resolved: `/p/${version}/lib/node_modules/@acme/harness/provider.mjs`,
  binMismatch: null,
});
const node = (
  machine: string,
  changes: Partial<NodeParityReport> = {},
  fact: ProviderRootFact = installed('1.2.3'),
): NodeParityReport => ({
  machine,
  host: `${machine}.local`,
  deploy: { instance: 'prod' },
  home: '/Users/me/.farmslot',
  build: { buildSha: GATEWAY },
  providers: [{ request: request(fact.root), fact }],
  ...changes,
});
const section = async (reports: NodeParityReport[], gateway = { buildSha: GATEWAY }) =>
  new Map(
    (await nodeParitySection(async () => reports, gateway)).checks.map((check) => [
      check.id,
      check,
    ]),
  );

test('nodes on the gateway build with one installed provider version pass', async () => {
  const checks = await section([node('a'), node('b')]);
  for (const id of [
    'build-sha',
    'provider-root:ACME_PACKAGE_ROOT',
    'provider-version:ACME_PACKAGE_ROOT',
  ]) {
    assert.equal(checks.get(id)?.ok, true, id);
    assert.equal(checks.get(id)?.warn, undefined, id);
  }
  assert.match(checks.get('provider-version:ACME_PACKAGE_ROOT')!.detail, /@acme\/harness@1\.2\.3/);
  // A passing check still shows each node's root.
  const { detail } = checks.get('provider-root:ACME_PACKAGE_ROOT')!;
  for (const machine of ['a', 'b'])
    assert.ok(detail.includes(`${machine}: @acme/harness@1.2.3 at ${installed('1.2.3').root}`));
});

test('a node on another build fails with a drained deploy command for its instance', async () => {
  const checks = await section([
    node('a'),
    node('b', {
      home: '/Users/me/.farmslot-dev',
      build: { buildSha: 'b'.repeat(40), freshnessReason: 'Node build is older.' },
    }),
    node('c', { build: {} }),
  ]);
  const build = checks.get('build-sha')!;
  assert.equal(build.ok, false);
  assert.match(
    build.detail,
    /gateway aaaaaaa; b: bbbbbbb \(Node build is older\.\), c: no build SHA/,
  );
  assert.equal(
    build.hint,
    'bash scripts/deploy-node.sh b --instance dev --drain\nbash scripts/deploy-node.sh c --instance prod --drain',
  );
  assert.deepEqual(
    build.fixes?.map(({ machine }) => machine),
    ['b', 'c'],
  );
});

test('a gateway without a build SHA warns instead of passing silently', async () => {
  const build = (await section([node('a')], { buildSha: '' })).get('build-sha')!;
  assert.equal(build.ok, true);
  assert.equal(build.warn, true);
});

test('a node whose native host outlived its deploy warns, and never fails', async () => {
  const ids = (checks: Map<string, unknown>) =>
    [...checks.keys()].filter((id) => id.startsWith('native-host-skew'));
  assert.deepEqual(ids(await section([node('a'), node('b')])), []);
  const build = { buildSha: GATEWAY, nativeHostSkew: true };
  const checks = await section([
    node('a'),
    node('b', { build: { ...build, nativeHostRuntimeVersion: '0.53.0' } }),
    node('c', { build }),
  ]);
  assert.deepEqual(ids(checks), ['native-host-skew:b', 'native-host-skew:c']);
  const skew = checks.get('native-host-skew:b')!;
  assert.equal(skew.ok, true);
  assert.equal(skew.warn, true);
  assert.equal(skew.detail, 'b: native/host.js still runs runtime 0.53.0');
  assert.match(skew.hint!, /sessions on b go idle/);
  assert.equal(
    checks.get('native-host-skew:c')!.detail,
    'c: native/host.js still runs runtime of an older build',
  );
  assert.equal(checks.get('build-sha')?.ok, true, 'the node service itself is current');
});

test('a source checkout, an unresolved provider and a version drift each fail', async () => {
  const checks = await section([
    node('a'),
    node('b', {}, { ...installed('0.100.0'), root: '/src/harness', sourceCheckout: true }),
    node('c', {}, { ...installed('1.2.3'), resolved: null }),
  ]);
  const pin = checks.get('provider-root:ACME_PACKAGE_ROOT')!;
  assert.equal(pin.ok, false);
  assert.match(pin.detail, /b: ACME_PACKAGE_ROOT=\/src\/harness is a source checkout/);
  assert.match(pin.detail, /PROVIDER_MISSING: @acme\/harness\/provider does not resolve .* on c/);
  assert.deepEqual(
    pin.fixes?.map(({ machine }) => machine),
    ['b', 'c'],
  );
  const version = checks.get('provider-version:ACME_PACKAGE_ROOT')!;
  assert.equal(version.ok, false);
  assert.match(version.detail, /@acme\/harness@1\.2\.3 on a; @acme\/harness@0\.100\.0 on b/);
  // The CLI's --machine and --fix read the failures per node, so each one names its nodes.
  assert.deepEqual(
    version.fixes?.map(({ machine, detail }) => [machine, detail]),
    [
      ['a', 'a: @acme/harness@1.2.3'],
      ['b', 'b: @acme/harness@0.100.0'],
    ],
  );
  for (const check of checks.values()) assert.ok(check.ok || check.fixes?.length, check.id);
});

test('a root nothing names, another package behind the root and a stray binary each fail', async () => {
  const fact = installed('1.2.3');
  const checks = await section([
    node('a'),
    node('b', {}, { ...fact, root: '', name: null, version: null, resolved: null }),
    node('c', {}, { ...fact, name: 'other', version: '9.9.9' }),
    node('d', {}, { ...fact, binMismatch: '@acme/harness@0.9.0 at /src/harness' }),
    node('e', { providers: undefined, providerError: 'Project config not found: gone' }),
  ]);
  const pin = checks.get('provider-root:ACME_PACKAGE_ROOT')!;
  assert.deepEqual(
    pin.fixes?.map(({ machine }) => machine),
    ['b', 'c', 'd'],
  );
  assert.match(pin.detail, /SOURCE_ROOT_MISSING: ACME_PACKAGE_ROOT names no provider root on b/);
  assert.match(pin.detail, /PROVIDER_SOURCE_MISMATCH: .* on c to other@9\.9\.9/);
  assert.match(pin.detail, /d: the provider binary .* is @acme\/harness@0\.9\.0 at \/src\/harness/);
  // The healthy node's root stays in view beside the failures.
  assert.ok(pin.detail.includes(`a: @acme/harness@1.2.3 at ${fact.root}`));
  const unread = checks.get('provider-probe:e')!;
  assert.equal(unread.ok, false);
  assert.match(unread.detail, /e: Project config not found: gone/);
});

test('a farm home outside the default instances keeps its --home', () => {
  assert.equal(
    nodeRedeployCommand('m', '/opt/farm'),
    "bash scripts/deploy-node.sh m --home '/opt/farm' --drain",
  );
});

test('the node probe tells an installed provider from a source checkout and a missing export', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'provider-root-probe-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const write = async (dir: string, manifest: object, files: Record<string, string> = {}) => {
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, 'package.json'), JSON.stringify(manifest));
    for (const [file, content] of Object.entries(files))
      await writeFile(path.join(dir, file), content);
  };
  const exportsProvider = { exports: { './provider': './provider.mjs' } };
  const pinned = path.join(root, '1.2.3/lib/node_modules/@acme/harness');
  await write(
    pinned,
    { name: '@acme/harness', version: '1.2.3', ...exportsProvider },
    { 'provider.mjs': '' },
  );
  // An alias-named checkout resolves its own name first.
  const checkout = path.join(root, 'checkout');
  await write(
    checkout,
    { name: '@legacy/harness', version: '0.100.0', ...exportsProvider },
    { 'provider.mjs': '' },
  );
  const stale = path.join(root, 'stale');
  await write(stale, { name: '@acme/harness', version: '0.9.0', exports: { '.': './x.js' } });
  const facts = await Promise.all(
    [pinned, checkout, stale, path.join(root, 'absent')].map(
      async (dir) => (await probeProviderRoots({ providers: [request(dir)] })).facts[0],
    ),
  );
  assert.deepEqual(
    facts.map((fact) => [fact?.version, fact?.sourceCheckout, Boolean(fact?.resolved)]),
    [
      ['1.2.3', false, true],
      ['0.100.0', true, true],
      ['0.9.0', true, false],
      [null, false, false],
    ],
  );
  assert.match(facts[1]!.resolved!, /checkout\/provider\.mjs$/);
  // A root that only depends on the provider reports the package that loads, not itself.
  const host = path.join(root, 'host');
  await write(host, { name: 'host-app', version: '5.0.0' });
  await write(
    path.join(host, 'node_modules/@acme/harness'),
    { name: '@acme/harness', version: '1.4.0', ...exportsProvider },
    { 'provider.mjs': '' },
  );
  const { facts: hosted } = await probeProviderRoots({ providers: [request(host)] });
  assert.deepEqual(
    [hosted[0]?.name, hosted[0]?.version, hosted[0]?.sourceCheckout],
    ['@acme/harness', '1.4.0', false],
  );
  // The named binary: the resolved copy's own (also through a link), an operator's wrapper, another
  // copy, an unrelated installed package's, and one that is gone.
  for (const dir of [pinned, checkout]) await writeFile(path.join(dir, 'cli'), '');
  await symlink(path.join(pinned, 'cli'), path.join(root, 'linked-cli'));
  await writeFile(path.join(root, 'wrapper'), '');
  const unrelated = path.join(root, 'global/node_modules/other-tool');
  await write(unrelated, { name: 'other-tool', version: '3.0.0' }, { cli: '' });
  const bins = [
    `${pinned}/cli`,
    `${root}/linked-cli`,
    `${root}/wrapper`,
    `${checkout}/cli`,
    `${unrelated}/cli`,
    '/gone',
  ];
  const { facts: binaries } = await probeProviderRoots({
    providers: bins.map((bin) => ({
      ...request(pinned),
      packages: ['@acme/harness', '@legacy/harness'],
      bin,
    })),
  });
  assert.deepEqual(
    binaries.map(({ binMismatch }) => binMismatch?.replace(/ at .*/, '') ?? null),
    [null, null, null, '@legacy/harness@0.100.0', 'other-tool@3.0.0', 'missing'],
  );
  // A variable the pool leaves out is read from the node's environment; a blank one is not.
  const { root: _root, ...unset } = request(pinned);
  process.env.ACME_PACKAGE_ROOT = pinned;
  t.after(() => delete process.env.ACME_PACKAGE_ROOT);
  const { facts: ambient } = await probeProviderRoots({ providers: [unset, request(' ')] });
  assert.deepEqual(
    ambient.map((fact) => Boolean(fact.resolved)),
    [true, false],
  );
});

test('a worker CLI that cannot log in fails its node, and an unverified one warns', async () => {
  const checkedAt = '2026-12-24T01:00:00.000Z';
  const report = (machine: string, workerCliHealth?: WorkerCliHealth) =>
    updateMachineMetrics(machine, {
      cpuPercent: 1,
      memoryPercent: 1,
      memoryUsedGb: 1,
      memoryTotalGb: 2,
      diskPercent: 1,
      loadAvg1: 0,
      loadAvg5: 0,
      collectedAt: checkedAt,
      workerCliHealth,
    });
  report('wc-good', { ok: true, checkedAt });
  report('wc-bad', { ok: false, checkedAt, reason: 'no profile in /h/config/gateways.json' });
  report('wc-new');

  const passing = await section([node('wc-good')]);
  assert.deepEqual(passing.get('worker-cli'), {
    id: 'worker-cli',
    label: 'Worker CLI gateway login',
    ok: true,
    detail: 'verified on wc-good',
  });

  const checks = await section([
    node('wc-good'),
    node('wc-bad', { home: '/Users/me/.farmslot-fleet-child' }),
    node('wc-new'),
  ]);
  const failed = checks.get('worker-cli');
  assert.equal(failed?.ok, false);
  assert.deepEqual(failed?.fixes, [
    {
      machine: 'wc-bad',
      detail: `wc-bad: no profile in /h/config/gateways.json (checked ${checkedAt})`,
      hint: "bash scripts/deploy-node.sh wc-bad --home '/Users/me/.farmslot-fleet-child' --cli-only",
      manualReason: 'a worker login needs a credential from a gateway admin',
    },
  ]);
  const unverified = [...checks.values()].filter(({ id }) => id.startsWith('worker-cli-'));
  assert.deepEqual(unverified, [
    {
      id: 'worker-cli-unverified:wc-new',
      label: 'Worker CLI gateway login',
      ok: true,
      warn: true,
      detail: 'wc-new: no deploy has verified it',
      hint: 'bash scripts/deploy-node.sh wc-new --instance prod --cli-only',
    },
  ]);
});

test('a node that cannot crop simulators warns with its own reason and still passes', async () => {
  const stream = (machine: string, status: 'supported' | 'partial', reason?: string) =>
    markMachineOnline(machine, [{ capability: 'capture.stream', status, reason }]);
  stream('denied', 'partial', 'accessibility_not_trusted: enable the node binary');
  stream('granted', 'supported');
  const checks = await section([node('denied'), node('granted'), node('older')]);
  const found = [...checks.values()].filter(({ id }) => id.startsWith('capture-stream'));
  assert.deepEqual(found, [
    {
      id: 'capture-stream:denied',
      label: 'Simulator input',
      ok: true,
      warn: true,
      detail: 'denied: accessibility_not_trusted: enable the node binary',
    },
  ]);
});
