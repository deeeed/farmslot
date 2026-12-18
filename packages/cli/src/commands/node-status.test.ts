import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';

import { WebSocketServer } from 'ws';

import type { NodeInfo, NodesListResult } from '@farmslot/protocol';

import { stripAnsi } from '../colors.js';
import { profilesPath } from '../gateway-profiles.js';
import { nodeFreshnessChecks, nodeFreshnessSections } from '../onboarding/doctor-node-freshness.js';

import { formatNodeStatus } from './node.js';

const NOW = Date.parse('2026-12-18T12:00:00Z');

const node = (machine: string, fields: Partial<NodeInfo>): NodeInfo => ({
  machine,
  pid: 100,
  connectedAt: '2026-12-18T11:00:00Z',
  protocolVersion: '0.97.0',
  runtimeVersion: '0.54.0',
  versionMatch: true,
  uptime: 3600,
  ...fields,
});

const listing: NodesListResult = {
  gatewayProtocolVersion: '0.97.0',
  gatewayRuntimeVersion: '0.54.0',
  gatewayBuildSha: 'b'.repeat(40),
  gatewayBuiltAt: '2026-12-18T10:00:00Z',
  nodes: [
    node('macpro', {
      buildSha: 'b'.repeat(40),
      builtAt: '2026-12-18T10:00:00Z',
      freshness: 'current',
    }),
    node('macwork', {
      protocolVersion: '0.96.0',
      runtimeVersion: '0.53.0',
      buildSha: 'a'.repeat(40),
      builtAt: '2026-12-13T12:00:00Z',
      freshness: 'behind',
      freshnessReason: 'Node protocol 0.96.0 vs gateway 0.97.0.',
    }),
    node('mini', {
      freshness: 'unknown',
      nativeHostSkew: true,
      nativeHostRuntimeVersion: '0.53.0',
    }),
    node('old', {
      protocolVersion: '0.50.0',
      versionMatch: false,
      freshness: 'incompatible',
      compatibilityReason: 'protocol incompatibility: node old 0.50.0 is below the minimum.',
    }),
  ],
};

test('node status prints a BUILD column and CURRENT / BEHIND / UNKNOWN / INCOMPATIBLE', () => {
  const lines = stripAnsi(formatNodeStatus(listing, NOW)).split('\n');
  assert.equal(lines[1], 'Gateway build: bbbbbbb · 2h ago');
  assert.match(lines[3], /^MACHINE\s+PID\s+VERSION\s+BUILD\s+STATUS\s+CONNECTED\s+UPTIME$/);
  const row = (machine: string) => lines.find((line) => line.startsWith(`${machine} `)) ?? '';
  assert.match(row('macpro'), /bbbbbbb · 2h ago\s+✓ CURRENT /);
  assert.match(row('macwork'), /aaaaaaa · 5d ago\s+⚠ BEHIND /);
  assert.match(row('mini'), / -\s+\? UNKNOWN · HOST REFRESH /);
  assert.match(row('old'), /✗ INCOMPATIBLE /);
  assert.ok(!lines.some((line) => line.includes('COMPATIBLE') && line.includes('✓')));
  // Nodes to redeploy end the listing with the exact command.
  assert.deepEqual(lines.slice(-4), [
    '⚠ macwork: Node protocol 0.96.0 vs gateway 0.97.0.',
    '  Update: bash scripts/deploy-node.sh macwork',
    '✗ old: incompatible',
    '  Update: bash scripts/deploy-node.sh old',
  ]);
});

test('node status from a gateway without freshness keeps the compatibility labels', () => {
  const legacy: NodesListResult = {
    gatewayProtocolVersion: '0.96.0',
    nodes: [node('macwork', {}), node('mini', { versionMatch: undefined })],
  };
  const text = stripAnsi(formatNodeStatus(legacy, NOW));
  assert.match(text, /macwork .*✓ COMPATIBLE/);
  assert.match(text, /mini .*UNVERIFIED/);
  assert.doesNotMatch(text, /Gateway build/);
});

test('doctor warns on behind nodes and fails on incompatible ones with the deploy command', () => {
  const checks = nodeFreshnessChecks(listing, NOW);
  const byName = new Map(checks.map((check) => [check.name, check]));
  assert.deepEqual(byName.get('node macpro'), {
    name: 'node macpro',
    ok: true,
    detail: 'current · bbbbbbb · 2h ago',
  });
  assert.deepEqual(byName.get('node macwork'), {
    name: 'node macwork',
    ok: true,
    warn: true,
    detail:
      'behind the gateway: Node protocol 0.96.0 vs gateway 0.97.0. (gateway bbbbbbb · 2h ago)',
    hint: 'run: bash scripts/deploy-node.sh macwork',
  });
  assert.equal(byName.get('node mini')?.warn, true);
  assert.match(
    byName.get('node mini')?.detail ?? '',
    /native host refresh pending \(runtime 0\.53\.0\)/,
  );
  assert.deepEqual(byName.get('node old'), {
    name: 'node old',
    ok: false,
    detail: 'incompatible: protocol incompatibility: node old 0.50.0 is below the minimum.',
    hint: 'run: bash scripts/deploy-node.sh old',
  });
});

test('doctor skips node builds under FARMSLOT_MINIMAL and when the gateway is offline', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'doctor-node-freshness-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  // A port that was free a moment ago: nothing answers there.
  const port = await new Promise<number>((resolve) => {
    const server = createServer().listen(0, '127.0.0.1', () => {
      const { port } = server.address() as { port: number };
      server.close(() => resolve(port));
    });
  });
  const env = { FARMSLOT_HOME: home, FARMSLOT_URL: `ws://127.0.0.1:${port}` };
  assert.deepEqual(await nodeFreshnessSections({ ...env, FARMSLOT_MINIMAL: '1' }), []);
  const started = Date.now();
  assert.deepEqual(await nodeFreshnessSections(env, 1_000), []);
  assert.ok(Date.now() - started < 2_000, 'an offline gateway costs at most the bounded timeout');
});

test('doctor gives up on a gateway that stalls credential renewal while it streams events', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'doctor-node-renewal-'));
  const previousHome = process.env.FARMSLOT_HOME;
  process.env.FARMSLOT_HOME = home;
  // Never answers a request, and keeps every socket busy with events.
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  server.on('connection', (ws) => {
    const tick = setInterval(() => ws.send(JSON.stringify({ type: 'event', event: 'tick' })), 50);
    ws.on('close', () => clearInterval(tick));
  });
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(async () => {
    for (const ws of server.clients) ws.terminate();
    await new Promise((resolve) => server.close(resolve));
    if (previousHome === undefined) delete process.env.FARMSLOT_HOME;
    else process.env.FARMSLOT_HOME = previousHome;
    rmSync(home, { recursive: true, force: true });
  });
  const { port } = server.address() as { port: number };
  const url = `ws://127.0.0.1:${port}`;
  const file = profilesPath();
  mkdirSync(dirname(file), { recursive: true });
  const session = {
    id: 'a'.repeat(32),
    principalId: 'person',
    principalGeneration: 0,
    deviceName: 'Fixture',
    deviceKind: 'cli',
    createdAt: '2026-10-16T00:00:00.000Z',
    lastRefreshedAt: '2026-10-16T00:00:00.000Z',
    refreshExpiresAt: '2099-01-01T00:00:00.000Z',
    revokedAt: null,
  };
  const personSession = { refreshToken: `fsr_${'a'.repeat(32)}_${'r'.repeat(43)}`, session };
  writeFileSync(
    file,
    JSON.stringify({ active: 'farm', gateways: { farm: { url, personSession } } }),
  );
  const started = Date.now();
  assert.deepEqual(await nodeFreshnessSections({ FARMSLOT_HOME: home }, 500), []);
  assert.ok(Date.now() - started < 1_500, 'the deadline covers the renewal inside connect');
});
