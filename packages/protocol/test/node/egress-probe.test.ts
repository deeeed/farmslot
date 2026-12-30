// The egress probe against real sockets and the real system resolver on this host.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { type AddressInfo, createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { createServer as createTlsServer } from 'node:tls';

import {
  checkEgress,
  egressCanaryEnabled,
  egressTargets,
  probeEgressTarget,
  readEgressHealth,
} from '../../src/node/egress-probe.js';

const openssl = spawnSync('openssl', ['version'], { stdio: 'ignore' }).status === 0;

async function listen(t: TestContext, server: Server): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  return `127.0.0.1:${(server.address() as AddressInfo).port}`;
}

/** A port nothing listens on: bound once, then closed. */
async function refusedTarget(): Promise<string> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise((resolve) => server.close(resolve));
  return `127.0.0.1:${port}`;
}

function tlsTarget(t: TestContext): Promise<string> {
  const dir = mkdtempSync(path.join(tmpdir(), 'egress-probe-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const [key, cert] = [path.join(dir, 'key.pem'), path.join(dir, 'cert.pem')];
  const request = ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1'];
  execFileSync(
    'openssl',
    [...request, '-nodes', '-days', '1', '-subj', '/CN=probe', '-keyout', key, '-out', cert],
    { stdio: 'ignore' },
  );
  return listen(t, createTlsServer({ key: readFileSync(key), cert: readFileSync(cert) }));
}

test(
  'a reachable, a partly reachable and a dead network read ok, degraded and down',
  { skip: !openssl },
  async (t) => {
    const reachable = await tlsTarget(t);
    const refused = await refusedTarget();
    const check = (...targets: string[]) => checkEgress(targets, { confirmDelayMs: 1 });
    assert.deepEqual((await check(reachable)).targets, [{ target: reachable, ok: true }]);
    assert.equal((await check(reachable)).status, 'ok');
    assert.equal((await check(reachable, refused)).status, 'degraded');
    const down = await check(refused);
    assert.equal(down.status, 'down');
    assert.deepEqual(down.targets, [
      { target: refused, ok: false, stage: 'connect', error: 'ECONNREFUSED' },
    ]);
  },
);

test('a lookup failure and a silent peer name the stage they stopped at', async (t) => {
  const dns = await probeEgressTarget('no-such-host.invalid');
  assert.equal(dns.ok, false);
  assert.equal(dns.stage, 'dns');
  for (const target of ['localhost:65536', 'api..example:443'])
    assert.equal((await probeEgressTarget(target)).error, 'INVALID_TARGET');

  // A blackholing VPN: the connection opens and nothing ever comes back.
  const silent = await listen(
    t,
    createServer((socket) => {
      socket.on('error', () => {});
      t.after(() => socket.destroy());
    }),
  );
  const startedAt = Date.now();
  assert.deepEqual(await probeEgressTarget(silent, 100), {
    target: silent,
    ok: false,
    stage: 'tls',
    error: 'TIMEOUT',
  });
  assert.ok(Date.now() - startedAt < 1_000, 'the probe is bounded by its timeout');
});

test('one blip is confirmed before a host reads down', { skip: !openssl }, async (t) => {
  const target = await tlsTarget(t);
  let refusals = 1;
  const [host, port] = target.split(':');
  const gate = await listen(
    t,
    createServer((socket) => {
      socket.on('error', () => {});
      if (refusals-- > 0) return void socket.destroy();
      import('node:net').then(({ connect }) => {
        const upstream = connect(Number(port), host);
        upstream.on('error', () => {});
        socket.pipe(upstream).pipe(socket);
      }, assert.ifError);
    }),
  );
  assert.equal((await checkEgress([gate], { confirmDelayMs: 1 })).status, 'ok');
});

test('the canary is configurable, bounded, and off in test processes', () => {
  assert.deepEqual(egressTargets({}), ['github.com:443', 'api.anthropic.com:443']);
  assert.deepEqual(egressTargets({ FARMSLOT_EGRESS_TARGETS: 'a, b:8443,,c,d' }), [
    'a',
    'b:8443',
    'c',
  ]);
  const typos = 'localhost:65536,https://a.example,b:0,:443,api..example:443,.example';
  assert.deepEqual(egressTargets({ FARMSLOT_EGRESS_TARGETS: `${typos},ok.example` }), [
    'ok.example',
  ]);
  assert.deepEqual(egressTargets({ FARMSLOT_EGRESS_TARGETS: typos }), egressTargets({}));
  assert.equal(egressCanaryEnabled({}), true);
  assert.equal(egressCanaryEnabled({ FARMSLOT_EGRESS_CANARY: '0' }), false);
  assert.equal(egressCanaryEnabled({ NODE_TEST_CONTEXT: 'child-v8' }), false);
  assert.equal(readEgressHealth(), undefined);
});
