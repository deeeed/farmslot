import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { type NetworkInterfaceInfo, tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { after } from 'node:test';

const homes: string[] = [];
after(() => {
  for (const home of homes) rmSync(home, { recursive: true, force: true });
});
function testHome(prefix: string): string {
  const home = mkdtempSync(join(tmpdir(), prefix));
  homes.push(home);
  return home;
}

import {
  type GatewayListener,
  type PairingCreateParams,
  parseTailscaleDnsNameFromStatus,
} from '@farmslot/protocol';

import { listenerScope } from '../core/listen-address.js';
import { createGatewayAuthRuntime, initializeGatewayIdentity } from '../security/auth.js';
import { parseCredentialWire } from '../security/credential-secret.js';
import { loadCredentialStore } from '../security/credential-store.js';

import {
  normalizePublicGatewayUrl,
  pairingCandidates,
  pairingCreate,
  pairingExchange,
  parseTailscaleServeHttpsUrls,
  parseTailscaleServeRoutes,
  reachablePairingCandidates,
  runTailscaleCommand,
  type TailscaleExec,
} from './pairing.js';

/** An open gateway socket; port 7778 is the TLS one. */
function socket(host: string, port = 7801): GatewayListener {
  return { host, port, tls: port === 7778, scope: listenerScope(host), state: 'listening' };
}

test('parseTailscaleDnsNameFromStatus extracts MagicDNS without trailing dot', () => {
  assert.equal(
    parseTailscaleDnsNameFromStatus(
      JSON.stringify({ Self: { DNSName: 'macwork.tail73dab7.ts.net.' } }),
    ),
    'macwork.tail73dab7.ts.net',
  );
});

test('parseTailscaleDnsNameFromStatus treats absent and malformed status as unavailable', () => {
  assert.equal(parseTailscaleDnsNameFromStatus(JSON.stringify({ Self: {} })), null);
  assert.equal(parseTailscaleDnsNameFromStatus('not json'), null);
});

test('pairing requires explicit authority and validates existing principals at create time', () => {
  const runtime = initializedRuntime();
  assert.throws(
    () =>
      pairingCreate(
        {
          gatewayUrl: 'ws://127.0.0.1:7777/ws',
        } as PairingCreateParams,
        runtime,
      ),
    /requires authority/u,
  );
  assert.throws(
    () =>
      pairingCreate(
        {
          gatewayUrl: 'ws://127.0.0.1:7777/ws',
          authority: { kind: 'existing-principal', principalId: 'missing' },
        },
        runtime,
      ),
    /does not exist/u,
  );
});

test('pairing cannot become the first issuance and rejects malformed role bindings', () => {
  const solo = createGatewayAuthRuntime({
    FARMSLOT_HOME: testHome('farmslot-pairing-solo-'),
    GATEWAY_HOST: '127.0.0.1',
  });
  initializeGatewayIdentity(solo, { host: '127.0.0.1' });
  assert.throws(
    () =>
      pairingCreate(
        {
          gatewayUrl: 'ws://127.0.0.1:7777/ws',
          authority: {
            kind: 'new-service-principal',
            displayName: 'phone',
            roles: [{ role: 'operator', scope: { kind: 'global' } }],
          },
        },
        solo,
      ),
    /activated gateway/u,
  );

  const runtime = initializedRuntime();
  assert.throws(
    () =>
      pairingCreate(
        {
          gatewayUrl: 'ws://127.0.0.1:7777/ws',
          authority: {
            kind: 'new-service-principal',
            displayName: 'phone',
            roles: [{ role: 'operator', scope: { kind: 'farm' } } as never],
          },
        },
        runtime,
      ),
    /requires displayName and roles/u,
  );
});

test('pairing exchange mints a separately revocable credential', async () => {
  const runtime = initializedRuntime();
  const issued = runtime.writer.issueCredential('test-automation', 'source-client');
  const code = pairingCreate(
    {
      gatewayUrl: 'ws://127.0.0.1:7777/ws',
      profileName: 'phone',
      authority: {
        kind: 'existing-principal',
        principalId: issued.record.principalId,
      },
    },
    runtime,
  );
  const exchanged = pairingExchange({ code: code.code }, runtime);
  assert.notEqual(exchanged.profile.secret, issued.secret);
  const parsed = parseCredentialWire(exchanged.profile.secret);
  assert.ok(parsed);
  const paired = runtime.store.findCredential(parsed.credentialId);
  assert.equal(paired?.origin, 'paired');
  assert.equal(paired?.principalId, issued.record.principalId);
  assert.equal((await runtime.resolver.resolveSecret(exchanged.profile.secret, 'token')).ok, true);

  runtime.writer.revokeCredential(parsed.credentialId);
  assert.equal((await runtime.resolver.resolveSecret(exchanged.profile.secret, 'token')).ok, false);
  assert.equal((await runtime.resolver.resolveSecret(issued.secret, 'token')).ok, true);
});

test('new service principal is provisioned only when its pairing code is redeemed', () => {
  const runtime = initializedRuntime();
  const before = runtime.store.snapshot().principals.length;
  const unredeemed = pairingCreate(
    {
      gatewayUrl: 'ws://127.0.0.1:7777/ws',
      authority: {
        kind: 'new-service-principal',
        displayName: 'unredeemed-phone',
        roles: [{ role: 'operator', scope: { kind: 'global' } }],
      },
    },
    runtime,
  );
  assert.ok(unredeemed.code);
  assert.equal(runtime.store.snapshot().principals.length, before);

  const redeemed = pairingCreate(
    {
      gatewayUrl: 'ws://127.0.0.1:7777/ws',
      authority: {
        kind: 'new-service-principal',
        displayName: 'redeemed-phone',
        roles: [{ role: 'operator', scope: { kind: 'global' } }],
      },
    },
    runtime,
  );
  const exchanged = pairingExchange({ code: redeemed.code }, runtime);
  const parsed = parseCredentialWire(exchanged.profile.secret);
  assert.ok(parsed);
  const credential = runtime.store.findCredential(parsed.credentialId);
  const principal = credential ? runtime.store.findPrincipal(credential.principalId) : undefined;
  assert.equal(principal?.subject.displayName, 'redeemed-phone');
  assert.deepEqual(principal?.roles, [{ role: 'operator', scope: { kind: 'global' } }]);
});

test('failed new-service pairing leaves the store unchanged and can be retried', () => {
  const runtime = initializedRuntime();
  const code = pairingCreate(
    {
      gatewayUrl: 'ws://127.0.0.1:7777/ws',
      profileName: 'retry-phone',
      authority: {
        kind: 'new-service-principal',
        displayName: 'retry-phone',
        roles: [{ role: 'operator', scope: { kind: 'global' } }],
      },
    },
    runtime,
  );
  const before = loadCredentialStore(runtime.store.path);
  const blockedTemporaryPath = `${runtime.store.path}.${process.pid}.tmp`;
  mkdirSync(blockedTemporaryPath);
  try {
    assert.throws(() => pairingExchange({ code: code.code }, runtime), /EISDIR/u);
    assert.deepEqual(loadCredentialStore(runtime.store.path), before);
  } finally {
    rmSync(blockedTemporaryPath, { recursive: true });
  }

  const exchanged = pairingExchange({ code: code.code }, runtime);
  const parsed = parseCredentialWire(exchanged.profile.secret);
  assert.ok(parsed);
  const after = loadCredentialStore(runtime.store.path);
  assert.equal(after.principals.length, before.principals.length + 1);
  assert.equal(after.credentials.length, before.credentials.length + 1);
  assert.equal(after.credentials.at(-1)?.id, parsed.credentialId);
});

function initializedRuntime() {
  const runtime = createGatewayAuthRuntime({
    FARMSLOT_HOME: testHome('farmslot-pairing-test-'),
    GATEWAY_HOST: '127.0.0.1',
  });
  initializeGatewayIdentity(runtime, { host: '127.0.0.1' });
  runtime.writer.createPrincipal({ type: 'service', displayName: 'test-automation' }, [
    { role: 'admin', scope: { kind: 'global' } },
  ]);
  runtime.writer.issueCredential('test-automation', 'test-client');
  return runtime;
}

function ipv4(address: string, internal = false): NetworkInterfaceInfo {
  return {
    address,
    internal,
    family: 'IPv4',
    netmask: '255.255.255.0',
    mac: '00:00:00:00:00:00',
    cidr: `${address}/24`,
  };
}

test('pairing prefers Tailscale then LAN and excludes WireGuard/tunnel addresses', () => {
  const candidates = reachablePairingCandidates(
    7801,
    {
      utun0: [ipv4('10.8.0.2')],
      en0: [ipv4('192.168.1.12'), ipv4('10.8.1.2')],
      utun1: [ipv4('100.101.102.103')],
      tun0: [ipv4('172.20.0.2')],
      lo0: [ipv4('127.0.0.1', true)],
    },
    'gateway.example.ts.net',
    'gateway',
  );
  assert.deepEqual(
    candidates.map(({ gatewayUrl, kind }) => ({ gatewayUrl, kind })),
    [
      { gatewayUrl: 'ws://gateway.example.ts.net:7801/ws', kind: 'tailnet' },
      { gatewayUrl: 'ws://100.101.102.103:7801/ws', kind: 'tailnet' },
      { gatewayUrl: 'ws://192.168.1.12:7801/ws', kind: 'lan' },
    ],
  );
});

test('pairing without Tailscale uses deduplicated LAN and refuses tunnel-only hosts', () => {
  assert.deepEqual(
    reachablePairingCandidates(7801, { utun0: [ipv4('10.8.0.2')] }, null, 'gateway'),
    [],
  );
  const candidates = reachablePairingCandidates(
    7801,
    { en0: [ipv4('192.168.1.12')], bridge0: [ipv4('192.168.1.12')] },
    null,
    'gateway',
  );
  assert.equal(candidates.length, 1);
  assert.equal(candidates[0]?.gatewayUrl, 'ws://192.168.1.12:7801/ws');
});

test('pairing retains public physical-interface fallback without advertising link-local addresses', () => {
  const candidates = reachablePairingCandidates(
    7801,
    { en0: [ipv4('203.0.113.12')], utun0: [ipv4('10.8.0.2')], en1: [ipv4('169.254.1.2')] },
    null,
    'gateway',
  );
  assert.deepEqual(
    candidates.map((c) => c.gatewayUrl),
    ['ws://203.0.113.12:7801/ws'],
  );
});

test('parseTailscaleServeHttpsUrls matches target port, omits :443, and ignores other routes', () => {
  const stdout = JSON.stringify({
    TCP: {
      '443': { HTTPS: true },
      '7843': { HTTPS: true },
      '7844': { HTTPS: false },
      '7845': { HTTP: true },
    },
    Web: {
      'macpro.tail73dab7.ts.net:443': {
        Handlers: { '/': { Proxy: 'http://127.0.0.1:3080' } },
      },
      'macpro.tail73dab7.ts.net:7843': {
        Handlers: { '/': { Proxy: 'http://127.0.0.1:7801' } },
      },
      'macpro.tail73dab7.ts.net:7844': {
        Handlers: { '/': { Proxy: 'http://127.0.0.1:7801' } },
      },
      'macpro.tail73dab7.ts.net:7845': {
        Handlers: { '/': { Proxy: 'http://127.0.0.1:7801' } },
      },
    },
  });
  assert.deepEqual(parseTailscaleServeHttpsUrls(stdout, 7801), [
    'wss://macpro.tail73dab7.ts.net:7843/ws',
  ]);
  assert.deepEqual(parseTailscaleServeHttpsUrls(stdout, 3080), [
    'wss://macpro.tail73dab7.ts.net/ws',
  ]);
});

test('parseTailscaleServeHttpsUrls matches localhost, [::1], and https proxy targets with dedup', () => {
  const stdout = JSON.stringify({
    TCP: {
      '443': { HTTPS: true },
      '7843': { HTTPS: true },
      '8443': { HTTPS: true },
    },
    Web: {
      'alpha.tail73dab7.ts.net:443': {
        Handlers: { '/': { Proxy: 'http://localhost:7801' } },
      },
      'ALPHA.tail73dab7.ts.net.:443': {
        Handlers: { '/': { Proxy: 'http://127.0.0.1:7801/' } },
      },
      'beta.tail73dab7.ts.net:7843': {
        Handlers: { '/': { Proxy: 'http://[::1]:7801' } },
      },
      'gamma.tail73dab7.ts.net:8443': {
        Handlers: { '/': { Proxy: 'https://127.0.0.1:7801' } },
      },
      'remote.tail73dab7.ts.net:8443': {
        Handlers: { '/': { Proxy: 'http://192.168.1.50:7801' } },
      },
    },
  });
  assert.deepEqual(parseTailscaleServeHttpsUrls(stdout, 7801), [
    'wss://alpha.tail73dab7.ts.net/ws',
    'wss://beta.tail73dab7.ts.net:7843/ws',
    'wss://gamma.tail73dab7.ts.net:8443/ws',
  ]);
});

test('parseTailscaleServeHttpsUrls resolves most-specific /ws handler over / fallback', () => {
  const stdout = JSON.stringify({
    TCP: {
      '7843': { HTTPS: true },
      '7844': { HTTPS: true },
      '7845': { HTTPS: true },
      '7846': { HTTPS: true },
    },
    Web: {
      'override-other.tail73dab7.ts.net:7843': {
        Handlers: {
          '/': { Proxy: 'http://127.0.0.1:7801' },
          '/ws': { Proxy: 'http://127.0.0.1:9999' },
        },
      },
      'override-slash.tail73dab7.ts.net:7844': {
        Handlers: {
          '/': { Proxy: 'http://127.0.0.1:7801' },
          '/ws/': { Proxy: 'http://127.0.0.1:9999' },
        },
      },
      'override-non-proxy.tail73dab7.ts.net:7845': {
        Handlers: {
          '/': { Proxy: 'http://127.0.0.1:7801' },
          '/ws': { Text: 'disabled' },
        },
      },
      'ws-targets-gateway.tail73dab7.ts.net:7846': {
        Handlers: {
          '/': { Proxy: 'http://127.0.0.1:3000' },
          '/ws': { Proxy: 'http://127.0.0.1:7801/ws' },
        },
      },
    },
  });
  assert.deepEqual(parseTailscaleServeHttpsUrls(stdout, 7801), [
    'wss://ws-targets-gateway.tail73dab7.ts.net:7846/ws',
  ]);
  assert.deepEqual(parseTailscaleServeRoutes(stdout, 7801), [
    {
      gatewayUrl: 'wss://ws-targets-gateway.tail73dab7.ts.net:7846/ws',
      servesUi: false,
    },
  ]);
});

test('parseTailscaleServeRoutes enforces strict upstream scheme matching when requested', () => {
  const stdout = JSON.stringify({
    TCP: { '7843': { HTTPS: true }, '7844': { HTTPS: true } },
    Web: {
      'plain-upstream.tail73dab7.ts.net:7843': {
        Handlers: { '/': { Proxy: 'http://127.0.0.1:7778' } },
      },
      'tls-upstream.tail73dab7.ts.net:7844': {
        Handlers: { '/': { Proxy: 'https://127.0.0.1:7778' } },
      },
    },
  });
  assert.deepEqual(parseTailscaleServeRoutes(stdout, 7778, { upstreamScheme: 'https' }), [
    { gatewayUrl: 'wss://tls-upstream.tail73dab7.ts.net:7844/ws', servesUi: true },
  ]);
  assert.deepEqual(parseTailscaleServeRoutes(stdout, 7778, { upstreamScheme: 'http' }), [
    { gatewayUrl: 'wss://plain-upstream.tail73dab7.ts.net:7843/ws', servesUi: true },
  ]);
});

test('parseTailscaleServeHttpsUrls safely returns empty array on malformed JSON or missing sections', () => {
  assert.deepEqual(parseTailscaleServeHttpsUrls('not json', 7801), []);
  assert.deepEqual(parseTailscaleServeHttpsUrls('', 7801), []);
  assert.deepEqual(parseTailscaleServeHttpsUrls('null', 7801), []);
  assert.deepEqual(parseTailscaleServeHttpsUrls(JSON.stringify({}), 7801), []);
  assert.deepEqual(
    parseTailscaleServeHttpsUrls(JSON.stringify({ Web: { 'host:443': {} } }), 7801),
    [],
  );
  assert.deepEqual(
    parseTailscaleServeHttpsUrls(
      JSON.stringify({
        TCP: { '443': { HTTPS: true } },
        Web: { 'host:443': { Handlers: { '/': { Proxy: 'not-a-url' } } } },
      }),
      7801,
    ),
    [],
  );
  assert.deepEqual(parseTailscaleServeHttpsUrls(JSON.stringify({ TCP: {}, Web: {} }), 0), []);
});

test('normalizePublicGatewayUrl accepts https/wss, preserves path prefix, and rejects insecure or malformed URLs', () => {
  assert.equal(
    normalizePublicGatewayUrl('https://macpro.tail73dab7.ts.net:7843/'),
    'wss://macpro.tail73dab7.ts.net:7843/ws',
  );
  assert.equal(
    normalizePublicGatewayUrl('https://macpro.tail73dab7.ts.net:443'),
    'wss://macpro.tail73dab7.ts.net/ws',
  );
  assert.equal(
    normalizePublicGatewayUrl('https://farm.example.com/farmslot///'),
    'wss://farm.example.com/farmslot/ws',
  );
  assert.equal(
    normalizePublicGatewayUrl('https://farm.example.com/farmslot/ws/'),
    'wss://farm.example.com/farmslot/ws',
  );
  assert.equal(
    normalizePublicGatewayUrl('wss://farm.example.com:8443/prefix/ws'),
    'wss://farm.example.com:8443/prefix/ws',
  );
  assert.equal(
    normalizePublicGatewayUrl('wss://farm.example.com/prefix'),
    'wss://farm.example.com/prefix/ws',
  );
  assert.equal(normalizePublicGatewayUrl('http://farm.example.com:7801'), null);
  assert.equal(normalizePublicGatewayUrl('ws://farm.example.com:7801/ws'), null);
  assert.equal(normalizePublicGatewayUrl('ftp://farm.example.com'), null);
  assert.equal(normalizePublicGatewayUrl('not a url'), null);
  assert.equal(normalizePublicGatewayUrl('   '), null);
  assert.equal(normalizePublicGatewayUrl(undefined), null);
});

test('reachablePairingCandidates orders secure wss:// first, deduplicates FARMSLOT_PUBLIC_URL, and retains ws:// fallbacks', () => {
  const candidates = reachablePairingCandidates(
    7801,
    {
      en0: [ipv4('192.168.1.12')],
      utun1: [ipv4('100.101.102.103')],
    },
    'macpro.tail73dab7.ts.net',
    'macpro',
    {
      publicUrl: 'https://macpro.tail73dab7.ts.net:7843/',
      tailscaleServeUrls: [
        'wss://macpro.tail73dab7.ts.net:7843/ws',
        'wss://macpro.tail73dab7.ts.net/ws',
      ],
    },
  );
  assert.deepEqual(candidates, [
    {
      gatewayUrl: 'wss://macpro.tail73dab7.ts.net:7843/ws',
      profileName: 'macpro (Tailscale HTTPS)',
      kind: 'tailnet',
      viaProxy: true,
    },
    {
      gatewayUrl: 'wss://macpro.tail73dab7.ts.net/ws',
      profileName: 'macpro (Tailscale HTTPS)',
      kind: 'tailnet',
      viaProxy: true,
    },
    {
      gatewayUrl: 'ws://macpro.tail73dab7.ts.net:7801/ws',
      profileName: 'macpro (Tailscale)',
      kind: 'tailnet',
    },
    {
      gatewayUrl: 'ws://100.101.102.103:7801/ws',
      profileName: 'macpro (Tailscale)',
      kind: 'tailnet',
    },
    {
      gatewayUrl: 'ws://192.168.1.12:7801/ws',
      profileName: 'macpro (LAN)',
      kind: 'lan',
    },
  ]);
});

test('reachablePairingCandidates marks non-Tailscale FARMSLOT_PUBLIC_URL as kind public and ignores insecure values', () => {
  const withCustom = reachablePairingCandidates(
    7801,
    { en0: [ipv4('192.168.1.12')] },
    null,
    'macpro',
    {
      publicUrl: 'https://farm.example.com/gw/',
      tailscaleServeUrls: ['wss://macpro.tail73dab7.ts.net:7843/ws'],
    },
  );
  assert.deepEqual(withCustom, [
    {
      gatewayUrl: 'wss://farm.example.com/gw/ws',
      profileName: 'macpro (HTTPS)',
      kind: 'public',
      viaProxy: true,
    },
    {
      gatewayUrl: 'wss://macpro.tail73dab7.ts.net:7843/ws',
      profileName: 'macpro (Tailscale HTTPS)',
      kind: 'tailnet',
      viaProxy: true,
    },
    {
      gatewayUrl: 'ws://192.168.1.12:7801/ws',
      profileName: 'macpro (LAN)',
      kind: 'lan',
    },
  ]);

  const withInsecure = reachablePairingCandidates(
    7801,
    { en0: [ipv4('192.168.1.12')] },
    null,
    'macpro',
    {
      publicUrl: 'http://farm.example.com:7801',
      tailscaleServeUrls: [],
    },
  );
  assert.deepEqual(withInsecure, [
    {
      gatewayUrl: 'ws://192.168.1.12:7801/ws',
      profileName: 'macpro (LAN)',
      kind: 'lan',
    },
  ]);
});

test('reachablePairingCandidates emits direct TLS wss:// candidates filtered by cert SANs and bound host', () => {
  const candidates = reachablePairingCandidates(
    7801,
    {
      en0: [ipv4('192.168.1.12'), ipv4('192.168.1.99')],
      utun1: [ipv4('100.101.102.103')],
    },
    'macpro.tail73dab7.ts.net',
    'macpro',
    {
      publicUrl: null,
      tailscaleServeUrls: [],
      directTlsPort: 7778,
      directTlsCertSans: {
        dnsNames: ['localhost', 'macpro.local'],
        ipAddresses: ['127.0.0.1', '192.168.1.12'],
      },
    },
  );
  assert.deepEqual(candidates, [
    {
      gatewayUrl: 'wss://192.168.1.12:7778/ws',
      profileName: 'macpro (LAN TLS)',
      kind: 'lan',
      directTls: true,
    },
    {
      gatewayUrl: 'ws://macpro.tail73dab7.ts.net:7801/ws',
      profileName: 'macpro (Tailscale)',
      kind: 'tailnet',
    },
    {
      gatewayUrl: 'ws://100.101.102.103:7801/ws',
      profileName: 'macpro (Tailscale)',
      kind: 'tailnet',
    },
    {
      gatewayUrl: 'ws://192.168.1.12:7801/ws',
      profileName: 'macpro (LAN)',
      kind: 'lan',
    },
    {
      gatewayUrl: 'ws://192.168.1.99:7801/ws',
      profileName: 'macpro (LAN)',
      kind: 'lan',
    },
  ]);

  const boundLanOnly = reachablePairingCandidates(
    7801,
    {
      en0: [ipv4('192.168.1.12'), ipv4('192.168.1.99')],
      utun1: [ipv4('100.101.102.103')],
    },
    'macpro.tail73dab7.ts.net',
    'macpro',
    {
      publicUrl: null,
      tailscaleServeUrls: [],
      directTlsPort: 7778,
      listeners: [socket('192.168.1.12'), socket('192.168.1.12', 7778)],
    },
  );
  assert.deepEqual(boundLanOnly, [
    {
      gatewayUrl: 'wss://192.168.1.12:7778/ws',
      profileName: 'macpro (LAN TLS)',
      kind: 'lan',
      directTls: true,
    },
    {
      gatewayUrl: 'ws://192.168.1.12:7801/ws',
      profileName: 'macpro (LAN)',
      kind: 'lan',
    },
  ]);
});

test('runTailscaleCommand falls back to macOS app bundle binary on ENOENT asynchronously', async () => {
  const calls: string[] = [];
  const fakeExec: TailscaleExec = async (command) => {
    calls.push(command);
    if (command === 'tailscale') {
      throw Object.assign(new Error('spawn tailscale ENOENT'), { code: 'ENOENT' });
    }
    return { stdout: '{"ok":true}' };
  };

  assert.equal(await runTailscaleCommand(['status', '--json'], fakeExec, 'darwin'), '{"ok":true}');
  assert.deepEqual(calls, ['tailscale', '/Applications/Tailscale.app/Contents/MacOS/Tailscale']);

  calls.length = 0;
  assert.equal(await runTailscaleCommand(['status', '--json'], fakeExec, 'linux'), null);
  assert.deepEqual(calls, ['tailscale']);
});

test('pairingCandidates matches Serve routes against bound listener port on loopback and omits unreachable direct interfaces', async () => {
  const execTailscale: TailscaleExec = async (_command, args) => {
    if (args[0] === 'status') {
      return { stdout: JSON.stringify({ Self: { DNSName: 'macpro.tail73dab7.ts.net.' } }) };
    }
    return {
      stdout: JSON.stringify({
        TCP: { '7843': { HTTPS: true }, '7844': { HTTPS: true } },
        Web: {
          'macpro.tail73dab7.ts.net:7843': {
            Handlers: { '/': { Proxy: 'http://127.0.0.1:7801' } },
          },
          'wrong-scheme.tail73dab7.ts.net:7844': {
            Handlers: { '/': { Proxy: 'https://127.0.0.1:7801' } },
          },
        },
      }),
    };
  };

  const result = await pairingCandidates(
    { port: 7843 },
    {
      listenSnapshot: {
        host: '127.0.0.1',
        port: 7801,
        remotePairingAllowed: false,
        listeners: [socket('127.0.0.1')],
      },
      interfaces: { en0: [ipv4('192.168.1.12')] },
      host: 'macpro',
      env: {
        // Configured TLS env must not advertise direct TLS when tlsPort is not bound.
        FARMSLOT_GATEWAY_TLS_CERT: '/tmp/cert.pem',
        FARMSLOT_GATEWAY_TLS_KEY: '/tmp/key.pem',
        FARMSLOT_GATEWAY_TLS_PORT: '7778',
      },
      execTailscale,
    },
  );
  assert.deepEqual(result.candidates, [
    {
      gatewayUrl: 'wss://macpro.tail73dab7.ts.net:7843/ws',
      profileName: 'macpro (Tailscale HTTPS)',
      kind: 'tailnet',
      viaProxy: true,
    },
  ]);
});

test('pairingCandidates preserves forwarded params.port for direct plaintext candidates while matching Serve on bound port', async () => {
  const execTailscale: TailscaleExec = async (_command, args) => {
    if (args[0] === 'status') {
      return { stdout: JSON.stringify({ Self: {} }) };
    }
    return {
      stdout: JSON.stringify({
        TCP: { '7843': { HTTPS: true } },
        Web: {
          'macpro.tail73dab7.ts.net:7843': {
            Handlers: {
              '/': { Proxy: 'http://127.0.0.1:3000' },
              '/ws': { Proxy: 'http://127.0.0.1:7801/ws' },
            },
          },
        },
      }),
    };
  };

  const result = await pairingCandidates(
    { port: 8801 },
    {
      listenSnapshot: {
        host: '0.0.0.0',
        port: 7801,
        remotePairingAllowed: true,
        listeners: [socket('0.0.0.0')],
      },
      interfaces: { en0: [ipv4('192.168.1.12')] },
      host: 'macpro',
      env: {},
      execTailscale,
    },
  );
  assert.deepEqual(result.candidates, [
    {
      gatewayUrl: 'wss://macpro.tail73dab7.ts.net:7843/ws',
      profileName: 'macpro (Tailscale HTTPS)',
      kind: 'tailnet',
      viaProxy: true,
      servesUi: false,
    },
    {
      gatewayUrl: 'ws://192.168.1.12:8801/ws',
      profileName: 'macpro (LAN)',
      kind: 'lan',
    },
  ]);
});

test('parseTailscaleServeRoutes verifies loopback upstream can reach bound listenHost', () => {
  const stdout = JSON.stringify({
    TCP: { '7843': { HTTPS: true }, '7844': { HTTPS: true } },
    Web: {
      'v4.tail73dab7.ts.net:7843': {
        Handlers: { '/': { Proxy: 'http://127.0.0.1:7801' } },
      },
      'v6.tail73dab7.ts.net:7844': {
        Handlers: { '/': { Proxy: 'http://[::1]:7801' } },
      },
    },
  });
  assert.deepEqual(
    parseTailscaleServeRoutes(stdout, 7801, {
      upstreamScheme: 'http',
      listeners: [socket('192.168.1.10')],
    }),
    [],
  );
  assert.deepEqual(
    parseTailscaleServeRoutes(stdout, 7801, {
      upstreamScheme: 'http',
      listeners: [socket('127.0.0.1')],
    }),
    [{ gatewayUrl: 'wss://v4.tail73dab7.ts.net:7843/ws', servesUi: true }],
  );
  assert.deepEqual(
    parseTailscaleServeRoutes(stdout, 7801, { upstreamScheme: 'http', listeners: [socket('::1')] }),
    [{ gatewayUrl: 'wss://v6.tail73dab7.ts.net:7844/ws', servesUi: true }],
  );
  assert.deepEqual(
    parseTailscaleServeRoutes(stdout, 7801, {
      upstreamScheme: 'http',
      listeners: [socket('0.0.0.0')],
    }),
    [
      { gatewayUrl: 'wss://v4.tail73dab7.ts.net:7843/ws', servesUi: true },
      { gatewayUrl: 'wss://v6.tail73dab7.ts.net:7844/ws', servesUi: true },
    ],
  );
});

test('reachablePairingCandidates merges servesUi:false from Serve when deduplicating FARMSLOT_PUBLIC_URL and ignores unresolved DNS listenHost', () => {
  const candidates = reachablePairingCandidates(
    7801,
    { en0: [ipv4('192.168.1.12')] },
    null,
    'macpro',
    {
      publicUrl: 'https://macpro.tail73dab7.ts.net:7843/',
      tailscaleServeRoutes: [
        { gatewayUrl: 'wss://macpro.tail73dab7.ts.net:7843/ws', servesUi: false },
      ],
      listeners: [socket('macpro.local')],
    },
  );
  assert.deepEqual(candidates, [
    {
      gatewayUrl: 'wss://macpro.tail73dab7.ts.net:7843/ws',
      profileName: 'macpro (Tailscale HTTPS)',
      kind: 'tailnet',
      viaProxy: true,
      servesUi: false,
    },
    {
      gatewayUrl: 'ws://192.168.1.12:7801/ws',
      profileName: 'macpro (LAN)',
      kind: 'lan',
    },
  ]);
});

test('pairingCandidates follows the open sockets, not the configured host', async () => {
  const execTailscale: TailscaleExec = async (_command, args) => {
    if (args[0] === 'status')
      return { stdout: JSON.stringify({ Self: { DNSName: 'macpro.tail73dab7.ts.net.' } }) };
    return {
      stdout: JSON.stringify({
        TCP: { '7843': { HTTPS: true } },
        Web: {
          'macpro.tail73dab7.ts.net:7843': {
            Handlers: { '/': { Proxy: 'http://127.0.0.1:7801' } },
          },
        },
      }),
    };
  };
  const urls = async (listeners: GatewayListener[]) =>
    (
      await pairingCandidates(
        { port: 7801 },
        {
          listenSnapshot: {
            host: '100.101.102.103',
            port: 7801,
            remotePairingAllowed: true,
            tlsPort: 7778,
            listeners,
          },
          interfaces: { en0: [ipv4('192.168.1.12')], utun1: [ipv4('100.101.102.103')] },
          host: 'macpro',
          env: {},
          execTailscale,
        },
      )
    ).candidates.map(({ gatewayUrl }) => gatewayUrl);
  const serve = 'wss://macpro.tail73dab7.ts.net:7843/ws';
  const direct = ['ws://macpro.tail73dab7.ts.net:7801/ws', 'ws://100.101.102.103:7801/ws'];
  const waitingTls: GatewayListener = { ...socket('100.101.102.103', 7778), state: 'waiting' };

  assert.deepEqual(await urls([socket('100.101.102.103')]), direct);
  assert.deepEqual(await urls([socket('127.0.0.1'), socket('100.101.102.103'), waitingTls]), [
    serve,
    ...direct,
  ]);
  assert.deepEqual(
    await urls([socket('127.0.0.1'), { ...socket('100.101.102.103'), state: 'waiting' }]),
    [serve],
  );
});

test('pairingCandidates includes bound direct TLS port filtered by SANs and strictly matches https:// Serve upstream', async () => {
  const execTailscale: TailscaleExec = async (_command, args) => {
    if (args[0] === 'status') return { stdout: '{}' };
    return {
      stdout: JSON.stringify({
        TCP: { '8443': { HTTPS: true }, '8444': { HTTPS: true } },
        Web: {
          'bad-http.tail73dab7.ts.net:8443': {
            Handlers: { '/': { Proxy: 'http://127.0.0.1:7778' } },
          },
          'good-https.tail73dab7.ts.net:8444': {
            Handlers: { '/': { Proxy: 'https://127.0.0.1:7778' } },
          },
        },
      }),
    };
  };
  const result = await pairingCandidates(
    { port: 7801 },
    {
      listenSnapshot: {
        host: '0.0.0.0',
        port: 7801,
        remotePairingAllowed: true,
        tlsPort: 7778,
        tlsCertSans: { dnsNames: ['localhost'], ipAddresses: ['127.0.0.1', '192.168.1.12'] },
        listeners: [socket('0.0.0.0'), socket('0.0.0.0', 7778)],
      },
      interfaces: { en0: [ipv4('192.168.1.12')], utun1: [ipv4('100.101.102.103')] },
      host: 'macpro',
      env: {},
      execTailscale,
    },
  );
  assert.deepEqual(result.candidates, [
    {
      gatewayUrl: 'wss://good-https.tail73dab7.ts.net:8444/ws',
      profileName: 'macpro (Tailscale HTTPS)',
      kind: 'tailnet',
      viaProxy: true,
    },
    {
      gatewayUrl: 'wss://192.168.1.12:7778/ws',
      profileName: 'macpro (LAN TLS)',
      kind: 'lan',
      directTls: true,
    },
    {
      gatewayUrl: 'ws://100.101.102.103:7801/ws',
      profileName: 'macpro (Tailscale)',
      kind: 'tailnet',
    },
    {
      gatewayUrl: 'ws://192.168.1.12:7801/ws',
      profileName: 'macpro (LAN)',
      kind: 'lan',
    },
  ]);
});
