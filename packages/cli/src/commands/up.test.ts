import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  CredentialStoreRuntime,
  CredentialStoreWriter,
  loadCredentialStore,
  parseCredentialWire,
} from '@farmslot/credential-store';

import { loadProfiles, profilesPath, saveProfiles } from '../gateway-profiles.js';
import { resolveGatewayTlsPort } from '../gateway-tls.js';
import { classifyHostIPv4s } from '../host-network.js';
import { buildHostedGatewayCandidates } from '../hosted-connect.js';
import { OutputContext } from '../output.js';

import {
  bootstrapLocalOwner,
  ensureLocalCredential,
  readSetupMarker,
  verifiedLocalProfile,
  withLocalSetupLock,
  writeUpResult,
} from './up.js';

const TOKEN = 'test-gateway-token-abc123';

class CaptureOutput extends OutputContext {
  text = '';
  data: Record<string, unknown> | null = null;
  override write(text: string): void {
    this.text += text;
  }
  override writeJson(data: unknown): void {
    this.data = data as Record<string, unknown>;
  }
}

function runUpResult(opts: {
  json?: boolean;
  printConnectUrl?: boolean;
  status?: 'gateway up' | 'gateway already running';
  open?: (url: string) => boolean;
  tlsPort?: number;
  dashboardBuilt?: boolean;
}): CaptureOutput {
  const output = new CaptureOutput(opts.json ?? false);
  writeUpResult({
    output,
    status: opts.status ?? 'gateway up',
    pid: 4242,
    port: 7777,
    token: TOKEN,
    localActive: true,
    dashboardBuilt: opts.dashboardBuilt ?? false,
    openBrowser: opts.open !== undefined,
    printConnectUrl: opts.printConnectUrl ?? false,
    tls: opts.tlsPort ? { port: opts.tlsPort, sans: null } : null,
    open: opts.open,
  });
  return output;
}

function connectPayloads(text: string): Array<Record<string, unknown>> {
  return [...text.matchAll(/connect=([A-Za-z0-9_-]+)/g)].map(
    (m) => JSON.parse(Buffer.from(m[1], 'base64url').toString('utf8')) as Record<string, unknown>,
  );
}

const net = (lanIps: string[], vpnIps: string[] = [], tailnetDns: string | null = null) => ({
  host: 'mac',
  lanIps,
  vpnIps,
  tailnetDns,
});

test('hosted candidates are ws:// only when TLS is inactive', () => {
  const candidates = buildHostedGatewayCandidates({ port: 7777, tls: null }, net(['192.168.1.5']));
  assert.deepEqual(
    candidates.map((c) => c.url),
    ['ws://localhost:7777/ws', 'ws://192.168.1.5:7777/ws'],
  );
});

test('hosted candidates lead with wss:// when TLS is active, keeping ws:// as fallback', () => {
  const candidates = buildHostedGatewayCandidates(
    { port: 7777, tls: { port: 7778, sans: null } },
    net(['192.168.1.5']),
  );
  assert.deepEqual(
    candidates.map((c) => c.url),
    [
      'wss://localhost:7778/ws',
      'wss://192.168.1.5:7778/ws',
      'ws://localhost:7777/ws',
      'ws://192.168.1.5:7777/ws',
    ],
  );
  // A hosted HTTPS Command Center picks the first reachable candidate — it must be wss://.
  assert.match(candidates[0].url, /^wss:\/\//);
});

test('hosted candidates cover every LAN address on both transports', () => {
  const candidates = buildHostedGatewayCandidates(
    { port: 7777, tls: { port: 7778, sans: null } },
    net(['10.0.0.2', '10.0.0.3']),
  );
  assert.deepEqual(
    candidates.map((c) => c.url),
    [
      'wss://localhost:7778/ws',
      'wss://10.0.0.2:7778/ws',
      'wss://10.0.0.3:7778/ws',
      'ws://localhost:7777/ws',
      'ws://10.0.0.2:7777/ws',
      'ws://10.0.0.3:7777/ws',
    ],
  );
});

test('hosted candidates lead with the Tailscale MagicDNS wss:// when a cert covers it', () => {
  const network = net(['192.168.1.5'], ['100.101.1.2'], 'mini.tail1.ts.net');
  const both = {
    dnsNames: ['mini.tail1.ts.net', 'localhost'],
    ipAddresses: ['192.168.1.5', '100.101.1.2'],
  };
  assert.deepEqual(
    buildHostedGatewayCandidates({ port: 7777, tls: { port: 7778, sans: both } }, network).map(
      (c) => c.url,
    ),
    [
      'wss://mini.tail1.ts.net:7778/ws',
      'wss://localhost:7778/ws',
      'wss://192.168.1.5:7778/ws',
      'wss://100.101.1.2:7778/ws',
      'ws://localhost:7777/ws',
      'ws://192.168.1.5:7777/ws',
      'ws://100.101.1.2:7777/ws',
      'ws://mini.tail1.ts.net:7777/ws',
    ],
  );
  // Unknown coverage never offers the MagicDNS name over wss:// (it would fail TLS).
  const uncovered = buildHostedGatewayCandidates(
    { port: 7777, tls: { port: 7778, sans: null } },
    network,
  );
  assert.equal(uncovered[0].url, 'wss://localhost:7778/ws');
  assert.ok(!uncovered.some((c) => c.url.startsWith('wss://mini.tail1.ts.net')));
});

test('Tailscale-only TLS advertises wss:// only for the MagicDNS name its cert covers', () => {
  const network = net(['192.168.1.5'], ['100.101.1.2'], 'mini.tail1.ts.net');
  const tailscaleOnly = { dnsNames: ['mini.tail1.ts.net'], ipAddresses: [] };
  const urls = buildHostedGatewayCandidates(
    { port: 7777, tls: { port: 7778, sans: tailscaleOnly } },
    network,
  ).map((c) => c.url);
  assert.deepEqual(
    urls.filter((url) => url.startsWith('wss://')),
    ['wss://mini.tail1.ts.net:7778/ws'],
  );
  // A listener whose certs cover none of this host's names advertises no wss:// at all.
  const none = buildHostedGatewayCandidates(
    { port: 7777, tls: { port: 7778, sans: { dnsNames: [], ipAddresses: [] } } },
    network,
  );
  assert.ok(!none.some((c) => c.url.startsWith('wss://')));
});

test('host IPv4s split into LAN and VPN (Tailscale CGNAT, tunnel interfaces)', () => {
  const iface = (address: string, internal = false) => ({
    address,
    netmask: '255.255.255.0',
    family: 'IPv4' as const,
    mac: '00:00:00:00:00:00',
    internal,
    cidr: null,
  });
  assert.deepEqual(
    classifyHostIPv4s({
      lo0: [iface('127.0.0.1', true)],
      en0: [iface('192.168.1.5')],
      utun4: [iface('100.101.1.2')],
      utun7: [iface('10.8.0.3')],
      wg0: [iface('172.20.0.2')],
    }),
    { lanIps: ['192.168.1.5'], vpnIps: ['100.101.1.2', '10.8.0.3', '172.20.0.2'] },
  );
});

test('TLS port derives from --port, with --tls-port and env overrides', () => {
  assert.equal(resolveGatewayTlsPort(7777, null, {}), 7778);
  assert.equal(resolveGatewayTlsPort(17890, null, {}), 17891);
  assert.equal(resolveGatewayTlsPort(7777, 9443, {}), 9443);
  assert.equal(resolveGatewayTlsPort(17890, null, { FARMSLOT_GATEWAY_TLS_PORT: '9444' }), 9444);
  assert.equal(resolveGatewayTlsPort(17890, 9443, { FARMSLOT_GATEWAY_TLS_PORT: '9444' }), 9443);
  assert.throws(
    () => resolveGatewayTlsPort(7777, null, { FARMSLOT_GATEWAY_TLS_PORT: 'nope' }),
    /FARMSLOT_GATEWAY_TLS_PORT is invalid/,
  );
});

test('up output hides the token-bearing connect link by default and hints the opt-in flag', () => {
  const { text } = runUpResult({});
  assert.ok(!text.includes(TOKEN));
  const payloads = connectPayloads(text);
  assert.equal(payloads.length, 1);
  assert.equal(payloads[0].token, undefined);
  assert.ok(Array.isArray(payloads[0].gateways) && payloads[0].gateways.length > 0);
  assert.match(text, /farmslot up --print-connect-url/);
});

test('up --print-connect-url prints the full auto-connect link', () => {
  const { text } = runUpResult({ printConnectUrl: true });
  assert.ok(connectPayloads(text).some((payload) => payload.token === TOKEN));
  assert.doesNotMatch(text, /--print-connect-url/);
});

test('up --print-connect-url is honoured when the gateway is already running', () => {
  const quiet = runUpResult({ status: 'gateway already running' }).text;
  assert.match(quiet, /gateway already running/);
  assert.ok(!connectPayloads(quiet).some((payload) => payload.token === TOKEN));
  const printed = runUpResult({ status: 'gateway already running', printConnectUrl: true }).text;
  assert.ok(connectPayloads(printed).some((payload) => payload.token === TOKEN));
});

test('up --json carries no token by default; token and connectUrl only with --print-connect-url', () => {
  const quiet = runUpResult({ json: true }).data!;
  assert.equal(connectPayloads(String(quiet.hostedDashboard))[0].token, undefined);
  assert.equal('connectUrl' in quiet, false);
  assert.equal('token' in quiet, false);
  assert.ok(!JSON.stringify(quiet).includes(TOKEN));
  const printed = runUpResult({ json: true, printConnectUrl: true }).data!;
  assert.equal(connectPayloads(String(printed.connectUrl))[0].token, TOKEN);
  assert.equal(printed.token, TOKEN);
  assert.equal(connectPayloads(String(printed.hostedDashboard))[0].token, undefined);
});

test('up reports the browser open on its own line, without promising a connection', () => {
  const opened: string[] = [];
  const { text } = runUpResult({
    dashboardBuilt: true,
    open: (url) => {
      opened.push(url);
      return true;
    },
  });
  // The browser gets the token-bearing link; stdout still never shows the token.
  assert.equal(connectPayloads(opened[0])[0].token, TOKEN);
  assert.ok(!text.includes(TOKEN));
  const dashboardLine = text.split('\n').find((line) => line.includes('dashboard'));
  assert.doesNotMatch(String(dashboardLine), /opened|auto-connect/);
  assert.match(text, /\n {2}browser {8}opened the auto-connect link\n/);

  const tls = runUpResult({ open: () => true, tlsPort: 7778 }).text;
  assert.match(tls, /\n {2}browser {8}opened the auto-connect link\n/);

  assert.doesNotMatch(
    runUpResult({ dashboardBuilt: true, open: () => false }).text,
    /\n {2}browser /,
  );
});

test('up without TLS and without a built UI opens nothing and names the build', () => {
  const opened: string[] = [];
  const { text } = runUpResult({
    dashboardBuilt: false,
    open: (url) => {
      opened.push(url);
      return true;
    },
  });
  // The hosted HTTPS page cannot reach ws://, and the local one does not exist yet.
  assert.deepEqual(opened, []);
  assert.doesNotMatch(text, /\n {2}browser /);
  assert.doesNotMatch(text, /farmslot\.io\/cc#/);
  assert.match(text, /\n {2}ui not built {3}.*workspace @farmslot\/command-center-ui build/);
  // The printed link is the same-origin one, which works once the UI is built.
  assert.match(text, /\n {2}dashboard {6}http:\/\/localhost:7777#connect=/);
  const json = runUpResult({ json: true, printConnectUrl: true }).data!;
  assert.equal(json.uiBuildRequired, true);
  assert.match(String(json.connectUrl), /^http:\/\/localhost:7777#connect=/);
});

test('up without TLS opens the same-origin Command Center the gateway serves', () => {
  const opened: string[] = [];
  const { text } = runUpResult({
    dashboardBuilt: true,
    open: (url) => {
      opened.push(url);
      return true;
    },
  });
  // http:// page + ws:// gateway on the same origin: no mixed-content refusal.
  assert.match(opened[0], /^http:\/\/localhost:7777#connect=[A-Za-z0-9_-]+$/);
  const payload = connectPayloads(opened[0])[0];
  assert.equal(payload.token, TOKEN);
  assert.deepEqual(
    (payload.gateways as Array<{ url: string }>).map((gateway) => gateway.url)[0],
    'ws://localhost:7777/ws',
  );
  assert.ok(!(payload.gateways as Array<{ url: string }>).some((g) => g.url.startsWith('wss:')));
  assert.match(text, /\n {2}dashboard {6}http:\/\/localhost:7777#connect=/);
  assert.match(text, /\n {2}browser {8}opened the auto-connect link\n/);
  assert.doesNotMatch(text, /farmslot\.io\/cc#/);
  assert.ok(!text.includes(TOKEN));

  const json = runUpResult({ json: true, dashboardBuilt: true, printConnectUrl: true }).data!;
  assert.equal(json.sameOrigin, true);
  assert.match(String(json.connectUrl), /^http:\/\/localhost:7777#connect=/);
});

test('up keeps the hosted HTTPS Command Center when TLS is configured', () => {
  const opened: string[] = [];
  runUpResult({
    dashboardBuilt: true,
    tlsPort: 7778,
    open: (url) => {
      opened.push(url);
      return true;
    },
  });
  assert.match(opened[0], /^https:\/\/farmslot\.io\/cc#doctor\?connect=/);
  const gateways = connectPayloads(opened[0])[0].gateways as Array<{ url: string }>;
  assert.equal(gateways[0].url, 'wss://localhost:7778/ws');
  assert.equal(
    runUpResult({ json: true, dashboardBuilt: true, tlsPort: 7778 }).data!.sameOrigin,
    false,
  );
});

test('first local bootstrap and restart preserve one refresh-only person device', async (t) => {
  const previousHome = process.env.FARMSLOT_HOME;
  const input = Object.getOwnPropertyDescriptor(process.stdin, 'isTTY');
  const output = Object.getOwnPropertyDescriptor(process.stdout, 'isTTY');
  const home = mkdtempSync(join(tmpdir(), 'local-session-bootstrap-'));
  t.after(() => {
    if (previousHome === undefined) delete process.env.FARMSLOT_HOME;
    else process.env.FARMSLOT_HOME = previousHome;
    if (input) Object.defineProperty(process.stdin, 'isTTY', input);
    else Reflect.deleteProperty(process.stdin, 'isTTY');
    if (output) Object.defineProperty(process.stdout, 'isTTY', output);
    else Reflect.deleteProperty(process.stdout, 'isTTY');
    rmSync(home, { recursive: true, force: true });
  });
  process.env.FARMSLOT_HOME = home;
  Object.defineProperty(process.stdin, 'isTTY', { configurable: true, value: true });
  Object.defineProperty(process.stdout, 'isTTY', { configurable: true, value: true });
  saveProfiles({
    gateways: {
      local: {
        url: 'ws://localhost:8801',
        authMode: 'token',
        secret: 'opaque-existing-credential',
      },
    },
  });
  const before = readFileSync(profilesPath(), 'utf8');
  await assert.rejects(ensureLocalCredential(8801), /unverified credential/);
  assert.equal(readFileSync(profilesPath(), 'utf8'), before);
  saveProfiles({ gateways: {} });
  await assert.rejects(
    ensureLocalCredential(8801, async () => 'too short'),
    /at least 10/,
  );
  assert.equal(existsSync(join(home, 'credentials.json')), false);
  const first = await ensureLocalCredential(8801, async () => 'first owner password');
  assert.ok(first.personSession);
  assert.equal(first.token, undefined);
  const store = loadCredentialStore(join(home, 'credentials.json'));
  assert.deepEqual(
    store.personPasswords?.map((record) => [record.principalId, record.secret.scheme]),
    [[first.personSession.session.principalId, 'scrypt-v1']],
  );
  assert.equal((statSync(join(home, 'node.secret')).mode & 0o777).toString(8), '600');
  const again = await ensureLocalCredential(8801, async () => {
    throw new Error('a configured home must not ask again');
  });
  assert.equal(again.personSession?.session.id, first.personSession.session.id);
  assert.equal(again.personSession?.refreshToken, first.personSession.refreshToken);
  assert.equal(loadProfiles().gateways.local.secret, undefined);
  assert.ok(!readFileSync(profilesPath(), 'utf8').includes('fsa_'));
});

test('startup browser handoff never puts a person access token in output or a URL', () => {
  const access = `fsa_${'a'.repeat(32)}_${'s'.repeat(43)}`;
  const output = new CaptureOutput(true);
  const opened: string[] = [];
  writeUpResult({
    output,
    status: 'gateway up',
    pid: 1,
    port: 7777,
    token: access,
    pairingCode: 'one-use-invitation',
    localActive: true,
    dashboardBuilt: false,
    openBrowser: false,
    printConnectUrl: true,
    tls: null,
    open: (url) => {
      opened.push(url);
      return true;
    },
  });
  const rendered = JSON.stringify(output.data);
  assert.ok(!rendered.includes(access));
  assert.equal(output.data?.token, undefined);
  const payload = connectPayloads(String(output.data?.connectUrl))[0];
  assert.equal(payload.code, 'one-use-invitation');
  assert.equal(payload.token, undefined);
});

test('interrupted owner setup resumes from its setup record and revokes only what it issued', async (t) => {
  const previousHome = process.env.FARMSLOT_HOME;
  const home = mkdtempSync(join(tmpdir(), 'local-owner-resume-'));
  t.after(() => {
    if (previousHome === undefined) delete process.env.FARMSLOT_HOME;
    else process.env.FARMSLOT_HOME = previousHome;
    rmSync(home, { recursive: true, force: true });
  });
  process.env.FARMSLOT_HOME = home;
  const markerPath = join(home, 'auth-setup.json');
  const writeMarker = (issued: Array<{ id: string; kind: 'cli' | 'node' }>) =>
    writeFileSync(
      markerPath,
      JSON.stringify({ version: 1, principalId: 'resumed', port: 8801, issued }),
      { mode: 0o600 },
    );
  const runtime = new CredentialStoreRuntime();
  const writer = new CredentialStoreWriter(runtime, true);
  // Interrupted after activation: the CLI credential was issued, its login never saved.
  writer.createPrincipal(
    { type: 'person', displayName: 'resumed' },
    [{ role: 'admin', scope: { kind: 'global' } }],
    'resumed',
  );
  const lost = writer.issueCredential('resumed', 'local-cli');
  const unrelated = writer.issueCredential('resumed', 'local-cli');
  writeMarker([{ id: lost.record.id, kind: 'cli' }]);
  writeFileSync(join(home, 'node.secret'), '', { mode: 0o600 });

  const first = await bootstrapLocalOwner(8801, 'resumed', 'resumed owner password');
  assert.ok(first.credential.personSession);
  assert.equal(existsSync(markerPath), false);
  const store = () => loadCredentialStore(join(home, 'credentials.json'));
  assert.ok(store().credentials.find((record) => record.id === lost.record.id)?.revokedAt);
  // A credential with the same label that setup did not record is left alone.
  assert.equal(
    store().credentials.find((record) => record.id === unrelated.record.id)?.revokedAt,
    null,
  );
  const nodeSecret = readFileSync(join(home, 'node.secret'), 'utf8').trim();
  const nodeId = parseCredentialWire(nodeSecret)?.credentialId;
  assert.equal(store().credentials.find((record) => record.id === nodeId)?.revokedAt, null);
  assert.equal(statSync(join(home, 'node.secret')).mode & 0o777, 0o600);
  assert.ok(verifiedLocalProfile(runtime, 8801));

  // Without a setup record an activated home is configured, not interrupted.
  await assert.rejects(
    bootstrapLocalOwner(8801, 'resumed', 'changed owner password'),
    /already set up/,
  );

  // Interrupted after the login was saved and the node credential issued, before the file landed.
  rmSync(join(home, 'node.secret'));
  writeMarker([{ id: nodeId!, kind: 'node' }]);
  const second = await bootstrapLocalOwner(8801, 'resumed', 'resumed owner password');
  assert.equal(
    second.credential.personSession?.session.id,
    first.credential.personSession.session.id,
  );
  assert.ok(store().credentials.find((record) => record.id === nodeId)?.revokedAt);
  const replacement = parseCredentialWire(
    readFileSync(join(home, 'node.secret'), 'utf8').trim(),
  )?.credentialId;
  assert.equal(store().credentials.find((record) => record.id === replacement)?.revokedAt, null);
  assert.equal(existsSync(markerPath), false);

  // A node credential setup did not issue may be installed elsewhere: refuse, never revoke it.
  rmSync(join(home, 'node.secret'));
  writeMarker([]);
  await assert.rejects(
    bootstrapLocalOwner(8801, 'resumed', 'resumed owner password'),
    /did not issue/,
  );
  assert.equal(store().credentials.find((record) => record.id === replacement)?.revokedAt, null);
});

test('a saved local login counts only when its refresh token verifies', async (t) => {
  const previousHome = process.env.FARMSLOT_HOME;
  const home = mkdtempSync(join(tmpdir(), 'local-owner-proof-'));
  t.after(() => {
    if (previousHome === undefined) delete process.env.FARMSLOT_HOME;
    else process.env.FARMSLOT_HOME = previousHome;
    rmSync(home, { recursive: true, force: true });
  });
  process.env.FARMSLOT_HOME = home;
  const { credential } = await bootstrapLocalOwner(8801, 'owner-proof', 'owner proof password');
  const runtime = new CredentialStoreRuntime();
  assert.ok(verifiedLocalProfile(runtime, 8801));
  assert.equal(verifiedLocalProfile(runtime, 8802), undefined);
  const profiles = loadProfiles();
  const saved = profiles.gateways.local.personSession!;
  profiles.gateways.local.personSession = {
    ...saved,
    refreshToken: `fsr_${saved.session.id}_${'z'.repeat(43)}`,
  };
  saveProfiles(profiles);
  assert.equal(verifiedLocalProfile(runtime, 8801), undefined);
  assert.ok(credential.personSession);
});

test('first setup validates owner and offline preconditions before publishing auth-setup.json', async (t) => {
  const previousHome = process.env.FARMSLOT_HOME;
  const home = mkdtempSync(join(tmpdir(), 'local-owner-precheck-'));
  t.after(() => {
    if (previousHome === undefined) delete process.env.FARMSLOT_HOME;
    else process.env.FARMSLOT_HOME = previousHome;
    rmSync(home, { recursive: true, force: true });
  });
  process.env.FARMSLOT_HOME = home;
  const markerPath = join(home, 'auth-setup.json');

  // Empty or whitespace-only owner IDs must be rejected before writing auth-setup.json.
  for (const badId of ['', '   ', ' alice ']) {
    await assert.rejects(
      bootstrapLocalOwner(8801, badId, 'valid owner password'),
      /cannot be empty|whitespace/i,
    );
    assert.equal(existsSync(markerPath), false);
  }

  // Reserved virtual principal IDs must be rejected before writing auth-setup.json.
  await assert.rejects(
    bootstrapLocalOwner(8801, 'local-admin', 'valid owner password'),
    /reserved for a virtual principal/,
  );
  assert.equal(existsSync(markerPath), false);

  // An existing non-admin principal must be rejected before writing auth-setup.json.
  const runtime = new CredentialStoreRuntime();
  const writer = new CredentialStoreWriter(runtime, true);
  writer.createPrincipal(
    { type: 'person', displayName: 'viewer' },
    [{ role: 'operator', scope: { kind: 'global' } }],
    'viewer',
  );
  await assert.rejects(
    bootstrapLocalOwner(8801, 'viewer', 'valid owner password'),
    /not an admin person/,
  );
  assert.equal(existsSync(markerPath), false);

  // Subsequent setup with a valid owner ID succeeds without being pinned to the rejected ID.
  const result = await bootstrapLocalOwner(8801, 'real-owner', 'valid owner password');
  assert.equal(result.credential.personSession?.session.principalId, 'real-owner');
  assert.equal(existsSync(markerPath), false);
});

test('setup journals planned CLI and node credential IDs in auth-setup.json before issuance commits', async (t) => {
  const previousHome = process.env.FARMSLOT_HOME;
  const home = mkdtempSync(join(tmpdir(), 'local-owner-journal-'));
  t.after(() => {
    if (previousHome === undefined) delete process.env.FARMSLOT_HOME;
    else process.env.FARMSLOT_HOME = previousHome;
    rmSync(home, { recursive: true, force: true });
  });
  process.env.FARMSLOT_HOME = home;
  const originalIssue = CredentialStoreWriter.prototype.issueCredential;
  const originalIssueNode = CredentialStoreWriter.prototype.issueExclusiveLocalNodeCredential;
  const markerSeenBeforeCommit: Array<{ kind: 'cli' | 'node'; id: string; present: boolean }> = [];
  let crashNodeOnce = true;
  t.after(() => {
    CredentialStoreWriter.prototype.issueCredential = originalIssue;
    CredentialStoreWriter.prototype.issueExclusiveLocalNodeCredential = originalIssueNode;
  });
  CredentialStoreWriter.prototype.issueCredential = function (
    principalId,
    displayName,
    origin,
    expectedPrincipalGeneration,
    options,
  ) {
    const marker = readSetupMarker();
    const plannedId = options?.credentialId;
    const kind = displayName === 'local-cli' ? 'cli' : 'node';
    markerSeenBeforeCommit.push({
      kind,
      id: plannedId ?? '',
      present: Boolean(
        plannedId && marker?.issued.some((entry) => entry.id === plannedId && entry.kind === kind),
      ),
    });
    return originalIssue.call(
      this,
      principalId,
      displayName,
      origin,
      expectedPrincipalGeneration,
      options,
    );
  };
  CredentialStoreWriter.prototype.issueExclusiveLocalNodeCredential = function (machine, options) {
    const marker = readSetupMarker();
    const plannedId = options?.credentialId;
    markerSeenBeforeCommit.push({
      kind: 'node',
      id: plannedId ?? '',
      present: Boolean(
        plannedId &&
        marker?.issued.some((entry) => entry.id === plannedId && entry.kind === 'node'),
      ),
    });
    const issued = originalIssueNode.call(this, machine, options);
    if (crashNodeOnce) {
      crashNodeOnce = false;
      throw new Error('simulated crash immediately after node credential issuance');
    }
    return issued;
  };

  await assert.rejects(
    bootstrapLocalOwner(8801, 'journaled-owner', 'journaled owner password'),
    /simulated crash/,
  );
  // Both CLI and node credential IDs were written to auth-setup.json BEFORE issueCredential ran.
  assert.equal(markerSeenBeforeCommit.length, 2);
  assert.equal(markerSeenBeforeCommit[0].kind, 'cli');
  assert.equal(markerSeenBeforeCommit[0].present, true);
  assert.equal(markerSeenBeforeCommit[1].kind, 'node');
  assert.equal(markerSeenBeforeCommit[1].present, true);

  // Rerunning after the simulated crash revokes the journaled node credential and finishes setup
  // instead of refusing it as a foreign credential.
  const crashedNodeId = markerSeenBeforeCommit[1].id;
  const recovered = await bootstrapLocalOwner(8801, 'journaled-owner', 'journaled owner password');
  assert.ok(recovered.credential.personSession);
  const store = loadCredentialStore(join(home, 'credentials.json'));
  assert.ok(store.credentials.find((record) => record.id === crashedNodeId)?.revokedAt);
  const finalNodeId = parseCredentialWire(
    readFileSync(join(home, 'node.secret'), 'utf8').trim(),
  )?.credentialId;
  assert.ok(finalNodeId && finalNodeId !== crashedNodeId);
  assert.equal(store.credentials.find((record) => record.id === finalNodeId)?.revokedAt, null);
  assert.equal(existsSync(join(home, 'auth-setup.json')), false);
});

test('owner setup serializes via auth-setup.lock and reclaims stale dead-PID locks', async (t) => {
  const previousHome = process.env.FARMSLOT_HOME;
  const home = mkdtempSync(join(tmpdir(), 'local-owner-lock-'));
  t.after(() => {
    if (previousHome === undefined) delete process.env.FARMSLOT_HOME;
    else process.env.FARMSLOT_HOME = previousHome;
    rmSync(home, { recursive: true, force: true });
  });
  process.env.FARMSLOT_HOME = home;
  const lockPath = join(home, 'auth-setup.lock');
  const markerPath = join(home, 'auth-setup.json');

  // Seed an active setup's live lock + journaled credential: a second setup must refuse without
  // revoking the first setup's credential or disturbing its marker.
  const runtime = new CredentialStoreRuntime();
  const writer = new CredentialStoreWriter(runtime, true);
  writer.createPrincipal(
    { type: 'person', displayName: 'concurrent-owner' },
    [{ role: 'admin', scope: { kind: 'global' } }],
    'concurrent-owner',
  );
  const inFlight = writer.issueCredential('concurrent-owner', 'local-cli');
  writeFileSync(
    markerPath,
    JSON.stringify({
      version: 1,
      principalId: 'concurrent-owner',
      port: 8801,
      issued: [{ id: inFlight.record.id, kind: 'cli' }],
    }),
    { mode: 0o600 },
  );
  writeFileSync(lockPath, `${process.pid}:live-token\n`, { mode: 0o600 });

  await assert.rejects(
    bootstrapLocalOwner(8801, 'concurrent-owner', 'concurrent owner password'),
    /already running/i,
  );
  assert.equal(
    loadCredentialStore(join(home, 'credentials.json')).credentials.find(
      (record) => record.id === inFlight.record.id,
    )?.revokedAt,
    null,
    'live lock must prevent a second invocation from revoking the first invocation credential',
  );
  assert.equal(existsSync(lockPath), true);

  // A stale lock from a dead PID is reclaimed automatically.
  writeFileSync(lockPath, '99999999:stale-token\n', { mode: 0o600 });
  const recovered = await bootstrapLocalOwner(
    8801,
    'concurrent-owner',
    'concurrent owner password',
  );
  assert.ok(recovered.credential.personSession);
  assert.equal(existsSync(lockPath), false);
  assert.equal(existsSync(markerPath), false);
});

test('first startup honors skipLocalNode / FARMSLOT_SKIP_LOCAL_NODE without provisioning a node credential', async (t) => {
  const previousHome = process.env.FARMSLOT_HOME;
  const previousSkip = process.env.FARMSLOT_SKIP_LOCAL_NODE;
  const home = mkdtempSync(join(tmpdir(), 'local-owner-no-node-'));
  t.after(() => {
    if (previousHome === undefined) delete process.env.FARMSLOT_HOME;
    else process.env.FARMSLOT_HOME = previousHome;
    if (previousSkip === undefined) delete process.env.FARMSLOT_SKIP_LOCAL_NODE;
    else process.env.FARMSLOT_SKIP_LOCAL_NODE = previousSkip;
    rmSync(home, { recursive: true, force: true });
  });
  process.env.FARMSLOT_HOME = home;
  const result = await bootstrapLocalOwner(8801, 'no-node-owner', 'no node owner password', {
    skipLocalNode: true,
  });
  assert.equal(result.nodeSecretPath, undefined);
  assert.equal(existsSync(join(home, 'node.secret')), false);
  const store = loadCredentialStore(join(home, 'credentials.json'));
  assert.equal(
    store.principals.some((principal) => principal.subject.type === 'node'),
    false,
  );

  // Also verify FARMSLOT_SKIP_LOCAL_NODE=1 env var is honored automatically.
  const homeEnv = mkdtempSync(join(tmpdir(), 'local-owner-no-node-env-'));
  t.after(() => rmSync(homeEnv, { recursive: true, force: true }));
  process.env.FARMSLOT_HOME = homeEnv;
  process.env.FARMSLOT_SKIP_LOCAL_NODE = '1';
  const envResult = await bootstrapLocalOwner(8801, 'env-no-node', 'no node env password');
  assert.equal(envResult.nodeSecretPath, undefined);
  assert.equal(existsSync(join(homeEnv, 'node.secret')), false);
});

test('offline setup refuses ambiguous node principals for the current machine', async (t) => {
  const previousHome = process.env.FARMSLOT_HOME;
  const home = mkdtempSync(join(tmpdir(), 'local-owner-ambiguous-node-'));
  t.after(() => {
    if (previousHome === undefined) delete process.env.FARMSLOT_HOME;
    else process.env.FARMSLOT_HOME = previousHome;
    rmSync(home, { recursive: true, force: true });
  });
  process.env.FARMSLOT_HOME = home;
  const machine = hostname().replace(/\.local$/, '');
  const runtime = new CredentialStoreRuntime();
  const writer = new CredentialStoreWriter(runtime, true);
  writer.createPrincipal({ type: 'node', displayName: `node-${machine}-a`, machine }, [], 'node-a');
  writer.createPrincipal({ type: 'node', displayName: `node-${machine}-b`, machine }, [], 'node-b');

  await assert.rejects(
    bootstrapLocalOwner(8801, 'owner-ambiguous', 'owner ambiguous password'),
    /Consolidate node principals/,
  );
  const store = loadCredentialStore(join(home, 'credentials.json'));
  assert.equal(
    store.credentials.some(
      (record) => record.principalId === 'node-a' || record.principalId === 'node-b',
    ),
    false,
  );
  assert.equal(existsSync(join(home, 'node.secret')), false);
});

test('ensureLocalCredential refuses to reuse the local profile while auth-setup.json is still pending', async (t) => {
  const previousHome = process.env.FARMSLOT_HOME;
  const home = mkdtempSync(join(tmpdir(), 'local-owner-unfinished-setup-'));
  t.after(() => {
    if (previousHome === undefined) delete process.env.FARMSLOT_HOME;
    else process.env.FARMSLOT_HOME = previousHome;
    rmSync(home, { recursive: true, force: true });
  });
  process.env.FARMSLOT_HOME = home;
  const port = 8801;
  // Run full setup once so a valid local profile personSession exists, then simulate an
  // interrupted setup that saved the CLI profile before publishing node.secret.
  await bootstrapLocalOwner(port, 'interrupted-owner', 'interrupted owner password');
  rmSync(join(home, 'node.secret'), { force: true });
  writeFileSync(
    join(home, 'auth-setup.json'),
    JSON.stringify({
      version: 1,
      principalId: 'interrupted-owner',
      port,
      issued: [{ id: 'staged-node-cred', kind: 'node' }],
    }),
    { mode: 0o600 },
  );

  await assert.rejects(
    ensureLocalCredential(port),
    /interrupted sign-in setup for 'interrupted-owner' is still pending/i,
  );
});

test('withLocalSetupLock creates populated locks atomically and serializes concurrent stale-lock reclamation', async (t) => {
  const previousHome = process.env.FARMSLOT_HOME;
  const home = mkdtempSync(join(tmpdir(), 'local-setup-lock-race-'));
  t.after(() => {
    if (previousHome === undefined) delete process.env.FARMSLOT_HOME;
    else process.env.FARMSLOT_HOME = previousHome;
    rmSync(home, { recursive: true, force: true });
  });
  process.env.FARMSLOT_HOME = home;
  const lockPath = join(home, 'auth-setup.lock');

  // Seed a stale lock from a dead PID and launch two concurrent callers racing to reclaim it.
  writeFileSync(lockPath, '99999999:stale-token\n', { mode: 0o600 });
  let releaseWinner!: () => void;
  const winnerEntered = new Promise<void>((resolve) => {
    releaseWinner = resolve;
  });
  let finishWinner!: () => void;
  const holdWinner = new Promise<void>((resolve) => {
    finishWinner = resolve;
  });

  const outcomes: string[] = [];
  const first = withLocalSetupLock(async () => {
    // Lock file must already contain the live PID & token on entry (never empty).
    const owner = JSON.parse(readFileSync(lockPath, 'utf8')) as { pid: number; token: string };
    assert.equal(owner.pid, process.pid);
    assert.ok(owner.token.length > 0);
    const winnerIno = statSync(lockPath).ino;
    outcomes.push('first-entered');
    releaseWinner();
    await holdWinner;
    // Even after a second caller contended while first held the lock, winner's inode is intact.
    assert.equal(statSync(lockPath).ino, winnerIno);
    return 'winner';
  });

  await winnerEntered;
  // A concurrent invocation sees the winner's live lock and must reject rather than unlink it.
  await assert.rejects(
    withLocalSetupLock(async () => {
      outcomes.push('second-entered');
      return 'loser';
    }),
    /already running/i,
  );
  finishWinner();
  assert.equal(await first, 'winner');
  assert.deepEqual(outcomes, ['first-entered']);
  assert.equal(existsSync(lockPath), false);

  // Crash recovery: even if an earlier dead process left behind both a dead-PID claim and the
  // kernel flock anchor file (`auth-setup.lock.lock`), the next invocation recovers cleanly
  // without deadlocking because the kernel releases flock automatically on process death.
  writeFileSync(lockPath, JSON.stringify({ pid: 99999999, token: 'abandoned-owner' }), {
    mode: 0o600,
  });
  writeFileSync(`${lockPath}.lock`, '', { mode: 0o600 });
  const recovered = await withLocalSetupLock(async () => {
    const owner = JSON.parse(readFileSync(lockPath, 'utf8')) as { pid: number; token: string };
    assert.equal(owner.pid, process.pid);
    assert.notEqual(owner.token, 'abandoned-owner');
    return 'recovered';
  });
  assert.equal(recovered, 'recovered');
  assert.equal(existsSync(lockPath), false);
});

test('ensureLocalCredential directs activated homes with a missing profile to offline credential recovery', async (t) => {
  const previousHome = process.env.FARMSLOT_HOME;
  const home = mkdtempSync(join(tmpdir(), 'local-owner-activated-missing-profile-'));
  t.after(() => {
    if (previousHome === undefined) delete process.env.FARMSLOT_HOME;
    else process.env.FARMSLOT_HOME = previousHome;
    rmSync(home, { recursive: true, force: true });
  });
  process.env.FARMSLOT_HOME = home;
  await bootstrapLocalOwner(8801, 'activated-owner', 'activated owner password');
  // Remove the local profile (gateways.json) on an already-activated home with no setup marker.
  rmSync(profilesPath(), { force: true });
  assert.equal(readSetupMarker(), undefined);

  await assert.rejects(ensureLocalCredential(8801), (error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    assert.match(message, /credential issue --offline/i);
    assert.doesNotMatch(message, /farmslot auth password/i);
    return true;
  });
});

test('bootstrapLocalOwner validates FARMSLOT_NODE_TOKEN before skipping node provisioning or clearing auth-setup.json', async (t) => {
  const previousHome = process.env.FARMSLOT_HOME;
  const previousNodeToken = process.env.FARMSLOT_NODE_TOKEN;
  const home = mkdtempSync(join(tmpdir(), 'local-owner-invalid-node-token-'));
  t.after(() => {
    if (previousHome === undefined) delete process.env.FARMSLOT_HOME;
    else process.env.FARMSLOT_HOME = previousHome;
    if (previousNodeToken === undefined) delete process.env.FARMSLOT_NODE_TOKEN;
    else process.env.FARMSLOT_NODE_TOKEN = previousNodeToken;
    rmSync(home, { recursive: true, force: true });
  });
  process.env.FARMSLOT_HOME = home;
  process.env.FARMSLOT_NODE_TOKEN = 'fs_invalid_stale_node_token';

  await assert.rejects(
    bootstrapLocalOwner(8801, 'node-token-owner', 'valid owner password'),
    /FARMSLOT_NODE_TOKEN/i,
  );
  assert.ok(
    readSetupMarker(),
    'auth-setup.json must remain pending when FARMSLOT_NODE_TOKEN fails validation',
  );
  assert.equal(existsSync(join(home, 'node.secret')), false);

  // Clearing the invalid env var lets setup resume and provision a valid local node credential.
  delete process.env.FARMSLOT_NODE_TOKEN;
  const completed = await bootstrapLocalOwner(8801, 'node-token-owner', 'valid owner password');
  assert.ok(completed.nodeSecretPath && existsSync(completed.nodeSecretPath));
  assert.equal(readSetupMarker(), undefined);
});

test('resuming an interrupted --no-node setup preserves gateway-only mode without provisioning a node', async (t) => {
  const previousHome = process.env.FARMSLOT_HOME;
  const previousSkip = process.env.FARMSLOT_SKIP_LOCAL_NODE;
  const home = mkdtempSync(join(tmpdir(), 'local-owner-resume-no-node-'));
  t.after(() => {
    if (previousHome === undefined) delete process.env.FARMSLOT_HOME;
    else process.env.FARMSLOT_HOME = previousHome;
    if (previousSkip === undefined) delete process.env.FARMSLOT_SKIP_LOCAL_NODE;
    else process.env.FARMSLOT_SKIP_LOCAL_NODE = previousSkip;
    rmSync(home, { recursive: true, force: true });
  });
  process.env.FARMSLOT_HOME = home;
  delete process.env.FARMSLOT_SKIP_LOCAL_NODE;

  // Simulate an interrupted `farmslot up --no-node` that persisted auth-setup.json with skipLocalNode: true.
  writeFileSync(
    join(home, 'auth-setup.json'),
    JSON.stringify({
      version: 1,
      principalId: 'gateway-only-owner',
      port: 8801,
      issued: [],
      skipLocalNode: true,
    }),
    { mode: 0o600 },
  );
  assert.equal(readSetupMarker()?.skipLocalNode, true);

  // Resuming via `farmslot auth password` (no skipLocalNode flag, no env var) must keep gateway-only mode.
  const resumed = await bootstrapLocalOwner(8801, 'gateway-only-owner', 'gateway only password');
  assert.equal(resumed.nodeSecretPath, undefined);
  assert.equal(existsSync(join(home, 'node.secret')), false);
  const store = loadCredentialStore(join(home, 'credentials.json'));
  assert.equal(
    store.principals.some((principal) => principal.subject.type === 'node'),
    false,
  );
  assert.equal(readSetupMarker(), undefined);
});

test('resumed setup only reuses a local profile belonging to the owner principal and generation', async (t) => {
  const previousHome = process.env.FARMSLOT_HOME;
  const home = mkdtempSync(join(tmpdir(), 'local-owner-mismatch-profile-'));
  t.after(() => {
    if (previousHome === undefined) delete process.env.FARMSLOT_HOME;
    else process.env.FARMSLOT_HOME = previousHome;
    rmSync(home, { recursive: true, force: true });
  });
  process.env.FARMSLOT_HOME = home;

  const runtime = new CredentialStoreRuntime();
  const writer = new CredentialStoreWriter(runtime, true);
  writer.createPrincipal(
    { type: 'person', displayName: 'other' },
    [{ role: 'admin', scope: { kind: 'global' } }],
    'other',
  );
  const otherIssued = writer.issueCredential('other', 'other-cli');
  const otherSession = await writer.exchangePersonCredential(otherIssued.secret, {
    deviceName: 'other-cli',
    deviceKind: 'cli',
  });
  saveProfiles({
    gateways: {
      local: {
        url: 'ws://localhost:8801',
        authMode: 'token',
        personSession: {
          refreshToken: otherSession.refreshToken,
          session: otherSession.session,
        },
      },
    },
  });

  // Valid for 'other' at generation 0, rejected for 'owner' or a newer generation.
  assert.ok(verifiedLocalProfile(runtime, 8801, { principalId: 'other', principalGeneration: 0 }));
  assert.equal(
    verifiedLocalProfile(runtime, 8801, { principalId: 'owner', principalGeneration: 0 }),
    undefined,
  );
  assert.equal(
    verifiedLocalProfile(runtime, 8801, { principalId: 'other', principalGeneration: 1 }),
    undefined,
  );

  // An interrupted setup for 'owner' must NOT reuse 'other's local profile; it issues a fresh session for 'owner'.
  writeFileSync(
    join(home, 'auth-setup.json'),
    JSON.stringify({
      version: 1,
      principalId: 'owner',
      port: 8801,
      issued: [],
      skipLocalNode: true,
    }),
    { mode: 0o600 },
  );
  const resumed = await bootstrapLocalOwner(8801, 'owner', 'fresh owner password');
  assert.equal(resumed.credential.personSession?.session.principalId, 'owner');
  assert.notEqual(resumed.credential.personSession?.session.id, otherSession.session.id);
  assert.equal(loadProfiles().gateways.local.personSession?.session.principalId, 'owner');
});

test('first local setup writes prompt intro to stderr so piped --json stdout stays clean', async (t) => {
  const previousHome = process.env.FARMSLOT_HOME;
  const stdinTty = Object.getOwnPropertyDescriptor(process.stdin, 'isTTY');
  const stdoutTty = Object.getOwnPropertyDescriptor(process.stdout, 'isTTY');
  const stderrTty = Object.getOwnPropertyDescriptor(process.stderr, 'isTTY');
  const home = mkdtempSync(join(tmpdir(), 'local-owner-stderr-prompt-'));
  const origStdoutWrite = process.stdout.write.bind(process.stdout);
  const origStderrWrite = process.stderr.write.bind(process.stderr);
  let stdoutText = '';
  let stderrText = '';
  t.after(() => {
    process.stdout.write = origStdoutWrite;
    process.stderr.write = origStderrWrite;
    if (previousHome === undefined) delete process.env.FARMSLOT_HOME;
    else process.env.FARMSLOT_HOME = previousHome;
    if (stdinTty) Object.defineProperty(process.stdin, 'isTTY', stdinTty);
    else Reflect.deleteProperty(process.stdin, 'isTTY');
    if (stdoutTty) Object.defineProperty(process.stdout, 'isTTY', stdoutTty);
    else Reflect.deleteProperty(process.stdout, 'isTTY');
    if (stderrTty) Object.defineProperty(process.stderr, 'isTTY', stderrTty);
    else Reflect.deleteProperty(process.stderr, 'isTTY');
    rmSync(home, { recursive: true, force: true });
  });
  process.env.FARMSLOT_HOME = home;
  // Simulate `farmslot up --json | jq`: stdin & stderr are TTYs, stdout is piped.
  Object.defineProperty(process.stdin, 'isTTY', { configurable: true, value: true });
  Object.defineProperty(process.stdout, 'isTTY', { configurable: true, value: false });
  Object.defineProperty(process.stderr, 'isTTY', { configurable: true, value: true });
  process.stdout.write = ((chunk: string | Uint8Array) => {
    stdoutText += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
    return true;
  }) as typeof process.stdout.write;
  process.stderr.write = ((chunk: string | Uint8Array) => {
    stderrText += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
    return true;
  }) as typeof process.stderr.write;

  const result = await ensureLocalCredential(8801, async () => 'stderr prompt password');
  assert.ok(result.personSession);
  assert.doesNotMatch(stdoutText, /Set the password you will use to sign in/);
  assert.match(stderrText, /Set the password you will use to sign in/);
});

test('interrupted setup stays bound to the original owner generation and refuses replacement principals', async (t) => {
  const previousHome = process.env.FARMSLOT_HOME;
  const home = mkdtempSync(join(tmpdir(), 'local-owner-generation-bind-'));
  t.after(() => {
    if (previousHome === undefined) delete process.env.FARMSLOT_HOME;
    else process.env.FARMSLOT_HOME = previousHome;
    rmSync(home, { recursive: true, force: true });
  });
  process.env.FARMSLOT_HOME = home;

  const runtime = new CredentialStoreRuntime();
  const writer = new CredentialStoreWriter(runtime, true);
  // Seed a surviving admin so 'alice' can be retired and legitimately reused at generation 1.
  writer.createPrincipal(
    { type: 'person', displayName: 'backup-admin' },
    [{ role: 'admin', scope: { kind: 'global' } }],
    'backup-admin',
  );
  writer.issueCredential('backup-admin', 'backup-admin-key');
  const original = writer.createPrincipal(
    { type: 'person', displayName: 'alice' },
    [{ role: 'admin', scope: { kind: 'global' } }],
    'alice',
  );
  assert.equal(original.generation ?? 0, 0);
  writer.retirePrincipals(['alice']);
  const replacement = writer.createPrincipal(
    { type: 'person', displayName: 'alice-replacement' },
    [{ role: 'admin', scope: { kind: 'global' } }],
    'alice',
    { reuseRetiredId: true },
  );
  assert.equal(replacement.generation, 1);

  // Pending setup marker bound to original ownerGeneration 0 must refuse generation 1 replacement.
  writeFileSync(
    join(home, 'auth-setup.json'),
    JSON.stringify({
      version: 1,
      principalId: 'alice',
      ownerGeneration: 0,
      port: 8801,
      issued: [],
      skipLocalNode: true,
    }),
    { mode: 0o600 },
  );
  assert.equal(readSetupMarker()?.ownerGeneration, 0);

  await assert.rejects(
    bootstrapLocalOwner(8801, 'alice', 'new owner password'),
    /changed generation \(0 -> 1\)/i,
  );
  const after = loadCredentialStore(join(home, 'credentials.json'));
  assert.equal(after.personPasswords?.length ?? 0, 0);
  assert.equal(loadProfiles().gateways.local, undefined);

  // Also confirm bootstrapLocalOwner writes ownerGeneration BEFORE createPrincipal and
  // signInLocalCli binds CLI credential issuance to marker.ownerGeneration under lock.
  const upSource = readFileSync(new URL('./up.ts', import.meta.url), 'utf8');
  const writeMarkerIdx = upSource.indexOf('writeSetupMarker(marker);');
  const createPrincipalIdx = upSource.indexOf('writer.createPrincipal(', writeMarkerIdx);
  assert.ok(writeMarkerIdx > 0 && createPrincipalIdx > writeMarkerIdx);
  assert.match(
    upSource.slice(writeMarkerIdx - 450, writeMarkerIdx),
    /ownerGeneration\s*[,:]/u,
    'ownerGeneration must be written to auth-setup.json BEFORE createPrincipal runs',
  );
  assert.match(
    upSource,
    /writer\.issueCredential\(\s*marker\.principalId,\s*'local-cli',\s*'issued',\s*marker\.ownerGeneration/u,
  );

  // Crash BEFORE createPrincipal (marker recorded ownerGeneration: 0, no principal created yet)
  // must still resume cleanly and create generation 0.
  const preCreateHome = mkdtempSync(join(tmpdir(), 'local-owner-pre-create-resume-'));
  t.after(() => rmSync(preCreateHome, { recursive: true, force: true }));
  process.env.FARMSLOT_HOME = preCreateHome;
  writeFileSync(
    join(preCreateHome, 'auth-setup.json'),
    JSON.stringify({
      version: 1,
      principalId: 'fresh-owner',
      ownerGeneration: 0,
      port: 8801,
      issued: [],
      skipLocalNode: true,
    }),
    { mode: 0o600 },
  );
  const createdOnResume = await bootstrapLocalOwner(8801, 'fresh-owner', 'fresh owner password');
  assert.equal(createdOnResume.credential.personSession?.session.principalId, 'fresh-owner');
  assert.equal(createdOnResume.credential.personSession?.session.principalGeneration, 0);
});

test('ensureLocalCredential in --json mode refuses with stderr-TTY message when stderr is non-TTY', async (t) => {
  const previousHome = process.env.FARMSLOT_HOME;
  const stdinTty = Object.getOwnPropertyDescriptor(process.stdin, 'isTTY');
  const stdoutTty = Object.getOwnPropertyDescriptor(process.stdout, 'isTTY');
  const stderrTty = Object.getOwnPropertyDescriptor(process.stderr, 'isTTY');
  const home = mkdtempSync(join(tmpdir(), 'local-owner-json-refusal-'));
  t.after(() => {
    if (previousHome === undefined) delete process.env.FARMSLOT_HOME;
    else process.env.FARMSLOT_HOME = previousHome;
    if (stdinTty) Object.defineProperty(process.stdin, 'isTTY', stdinTty);
    else Reflect.deleteProperty(process.stdin, 'isTTY');
    if (stdoutTty) Object.defineProperty(process.stdout, 'isTTY', stdoutTty);
    else Reflect.deleteProperty(process.stdout, 'isTTY');
    if (stderrTty) Object.defineProperty(process.stderr, 'isTTY', stderrTty);
    else Reflect.deleteProperty(process.stderr, 'isTTY');
    rmSync(home, { recursive: true, force: true });
  });
  process.env.FARMSLOT_HOME = home;
  Object.defineProperty(process.stdin, 'isTTY', { configurable: true, value: false });
  Object.defineProperty(process.stdout, 'isTTY', { configurable: true, value: false });
  Object.defineProperty(process.stderr, 'isTTY', { configurable: true, value: false });

  await assert.rejects(
    ensureLocalCredential(8801, async () => 'should not be called', { json: true }),
    /Sign-in setup with --json requires a TTY on stderr.*farmslot auth password --port 8801 --password-stdin/,
  );
  await assert.rejects(
    ensureLocalCredential(8801, async () => 'should not be called', {
      json: false,
      skipLocalNode: true,
    }),
    /Sign-in setup requires a terminal.*farmslot auth password --port 8801 --no-node --password-stdin/,
  );
  await assert.rejects(
    ensureLocalCredential(7777, async () => 'should not be called', { json: false }),
    /Sign-in setup requires a terminal.*farmslot auth password --password-stdin/,
  );
});

test('resuming gateway-only setup revokes unpublished staged node credentials and preserves published ones', async (t) => {
  const previousHome = process.env.FARMSLOT_HOME;
  const home = mkdtempSync(join(tmpdir(), 'local-owner-no-node-cleanup-'));
  t.after(() => {
    if (previousHome === undefined) delete process.env.FARMSLOT_HOME;
    else process.env.FARMSLOT_HOME = previousHome;
    rmSync(home, { recursive: true, force: true });
  });
  process.env.FARMSLOT_HOME = home;
  const machine = hostname().replace(/\.local$/, '');

  // Case 1: Crash after issuing an exclusive local node credential before writing node.secret,
  // then resume with --no-node (skipLocalNode: true). The unpublished node credential must be
  // revoked before auth-setup.json is removed.
  const runtime = new CredentialStoreRuntime();
  const writer = new CredentialStoreWriter(runtime, true);
  const owner = writer.createPrincipal(
    { type: 'person', displayName: 'owner' },
    [{ role: 'admin', scope: { kind: 'global' } }],
    'owner',
  );
  const staged = writer.issueExclusiveLocalNodeCredential(machine, { displayName: machine });
  writeFileSync(
    join(home, 'auth-setup.json'),
    JSON.stringify({
      version: 1,
      principalId: owner.id,
      ownerGeneration: owner.generation ?? 0,
      port: 8801,
      issued: [{ id: staged.record.id, kind: 'node' }],
      skipLocalNode: false,
    }),
    { mode: 0o600 },
  );

  await bootstrapLocalOwner(8801, 'owner', 'gateway only password', { skipLocalNode: true });
  assert.equal(existsSync(join(home, 'auth-setup.json')), false);
  const afterUnpublished = loadCredentialStore(join(home, 'credentials.json'));
  const revokedNodeCred = afterUnpublished.credentials.find((c) => c.id === staged.record.id);
  assert.ok(revokedNodeCred?.revokedAt, 'unpublished staged node credential must be revoked');

  // Case 2: If node.secret WAS already published and valid, resuming with --no-node must preserve
  // the published credential while still revoking any extra unpublished staged node credential.
  const publishedHome = mkdtempSync(join(tmpdir(), 'local-owner-no-node-preserve-'));
  t.after(() => rmSync(publishedHome, { recursive: true, force: true }));
  process.env.FARMSLOT_HOME = publishedHome;

  const runtime2 = new CredentialStoreRuntime();
  const writer2 = new CredentialStoreWriter(runtime2, true);
  const owner2 = writer2.createPrincipal(
    { type: 'person', displayName: 'owner' },
    [{ role: 'admin', scope: { kind: 'global' } }],
    'owner',
  );
  const publishedNode = writer2.issueExclusiveLocalNodeCredential(machine, {
    displayName: machine,
  });
  const orphanNode = writer2.issueCredential(publishedNode.record.principalId, 'local-node');
  writeFileSync(join(publishedHome, 'node.secret'), `${publishedNode.secret}\n`, { mode: 0o600 });
  writeFileSync(
    join(publishedHome, 'auth-setup.json'),
    JSON.stringify({
      version: 1,
      principalId: owner2.id,
      ownerGeneration: owner2.generation ?? 0,
      port: 8801,
      issued: [
        { id: orphanNode.record.id, kind: 'node' },
        { id: publishedNode.record.id, kind: 'node' },
      ],
      skipLocalNode: false,
    }),
    { mode: 0o600 },
  );

  await bootstrapLocalOwner(8801, 'owner', 'gateway only password', { skipLocalNode: true });
  assert.equal(existsSync(join(publishedHome, 'auth-setup.json')), false);
  const afterPublished = loadCredentialStore(join(publishedHome, 'credentials.json'));
  assert.ok(
    afterPublished.credentials.find((c) => c.id === orphanNode.record.id)?.revokedAt,
    'unpublished staged node credential must be revoked',
  );
  assert.equal(
    afterPublished.credentials.find((c) => c.id === publishedNode.record.id)?.revokedAt,
    null,
    'already-published valid node.secret credential must be preserved',
  );
});

test('bootstrapLocalOwner rechecks global admin eligibility under lock before activating the store', async (t) => {
  const previousHome = process.env.FARMSLOT_HOME;
  const home = mkdtempSync(join(tmpdir(), 'local-owner-admin-recheck-'));
  t.after(() => {
    if (previousHome === undefined) delete process.env.FARMSLOT_HOME;
    else process.env.FARMSLOT_HOME = previousHome;
    rmSync(home, { recursive: true, force: true });
  });
  process.env.FARMSLOT_HOME = home;

  const runtime = new CredentialStoreRuntime();
  const writer = new CredentialStoreWriter(runtime, true);
  writer.createPrincipal(
    { type: 'person', displayName: 'owner' },
    [{ role: 'admin', scope: { kind: 'global' } }],
    'owner',
  );

  // Simulate `principal revokeRole --offline` stripping global admin right after setPersonPassword
  // succeeds and right before signInLocalCli calls issueCredential to activate the store.
  const origSetPassword = CredentialStoreWriter.prototype.setPersonPassword;
  CredentialStoreWriter.prototype.setPersonPassword = function (...args) {
    const result = origSetPassword.apply(this, args);
    this.revokeRole('owner', 'admin', { kind: 'global' });
    return result;
  };
  t.after(() => {
    CredentialStoreWriter.prototype.setPersonPassword = origSetPassword;
  });

  await assert.rejects(
    bootstrapLocalOwner(8801, 'owner', 'valid owner password', { skipLocalNode: true }),
    /must hold the global admin role/i,
  );
  const storeAfter = loadCredentialStore(join(home, 'credentials.json'));
  assert.equal(storeAfter.activatedAt, null, 'store must remain unactivated on non-admin refusal');
  assert.equal(storeAfter.credentials.length, 0);
  assert.equal(loadProfiles().gateways.local, undefined);
});

test('resuming interrupted setup with a replacement node credential revokes the unpublished staged credential', async (t) => {
  const previousHome = process.env.FARMSLOT_HOME;
  const previousNodeToken = process.env.FARMSLOT_NODE_TOKEN;
  const machine = hostname().replace(/\.local$/, '');

  // Case 1: Operator installs a replacement credential via FARMSLOT_NODE_TOKEN before retrying.
  const envHome = mkdtempSync(join(tmpdir(), 'local-owner-replacement-env-'));
  t.after(() => {
    if (previousHome === undefined) delete process.env.FARMSLOT_HOME;
    else process.env.FARMSLOT_HOME = previousHome;
    if (previousNodeToken === undefined) delete process.env.FARMSLOT_NODE_TOKEN;
    else process.env.FARMSLOT_NODE_TOKEN = previousNodeToken;
    rmSync(envHome, { recursive: true, force: true });
  });
  process.env.FARMSLOT_HOME = envHome;
  delete process.env.FARMSLOT_NODE_TOKEN;

  const runtime1 = new CredentialStoreRuntime();
  const writer1 = new CredentialStoreWriter(runtime1, true);
  const owner1 = writer1.createPrincipal(
    { type: 'person', displayName: 'owner' },
    [{ role: 'admin', scope: { kind: 'global' } }],
    'owner',
  );
  const staged1 = writer1.issueExclusiveLocalNodeCredential(machine, { displayName: machine });
  const replacement1 = writer1.issueCredential(staged1.record.principalId, 'replacement-env');
  writeFileSync(
    join(envHome, 'auth-setup.json'),
    JSON.stringify({
      version: 1,
      principalId: owner1.id,
      ownerGeneration: owner1.generation ?? 0,
      port: 8801,
      issued: [{ id: staged1.record.id, kind: 'node' }],
      skipLocalNode: false,
    }),
    { mode: 0o600 },
  );
  process.env.FARMSLOT_NODE_TOKEN = replacement1.secret;

  await bootstrapLocalOwner(8801, 'owner', 'replacement env password');
  assert.equal(existsSync(join(envHome, 'auth-setup.json')), false);
  const afterEnv = loadCredentialStore(join(envHome, 'credentials.json'));
  assert.ok(
    afterEnv.credentials.find((c) => c.id === staged1.record.id)?.revokedAt,
    'unpublished staged node credential must be revoked when resuming with FARMSLOT_NODE_TOKEN',
  );
  assert.equal(
    afterEnv.credentials.find((c) => c.id === replacement1.record.id)?.revokedAt,
    null,
    'verified FARMSLOT_NODE_TOKEN replacement credential must be preserved',
  );

  // Case 2: Operator installs a replacement credential in node.secret before retrying.
  delete process.env.FARMSLOT_NODE_TOKEN;
  const fileHome = mkdtempSync(join(tmpdir(), 'local-owner-replacement-file-'));
  t.after(() => rmSync(fileHome, { recursive: true, force: true }));
  process.env.FARMSLOT_HOME = fileHome;

  const runtime2 = new CredentialStoreRuntime();
  const writer2 = new CredentialStoreWriter(runtime2, true);
  const owner2 = writer2.createPrincipal(
    { type: 'person', displayName: 'owner' },
    [{ role: 'admin', scope: { kind: 'global' } }],
    'owner',
  );
  const staged2 = writer2.issueExclusiveLocalNodeCredential(machine, { displayName: machine });
  const replacement2 = writer2.issueCredential(staged2.record.principalId, 'replacement-file');
  writeFileSync(join(fileHome, 'node.secret'), `${replacement2.secret}\n`, { mode: 0o600 });
  writeFileSync(
    join(fileHome, 'auth-setup.json'),
    JSON.stringify({
      version: 1,
      principalId: owner2.id,
      ownerGeneration: owner2.generation ?? 0,
      port: 8801,
      issued: [{ id: staged2.record.id, kind: 'node' }],
      skipLocalNode: false,
    }),
    { mode: 0o600 },
  );

  await bootstrapLocalOwner(8801, 'owner', 'replacement file password');
  assert.equal(existsSync(join(fileHome, 'auth-setup.json')), false);
  const afterFile = loadCredentialStore(join(fileHome, 'credentials.json'));
  assert.ok(
    afterFile.credentials.find((c) => c.id === staged2.record.id)?.revokedAt,
    'unpublished staged node credential must be revoked when resuming with replacement node.secret',
  );
  assert.equal(
    afterFile.credentials.find((c) => c.id === replacement2.record.id)?.revokedAt,
    null,
    'verified replacement node.secret credential must be preserved',
  );
});

test('withLocalSetupLock reclaims a stale claim whose PID was reused by a different process', async (t) => {
  const previousHome = process.env.FARMSLOT_HOME;
  const home = mkdtempSync(join(tmpdir(), 'local-owner-pid-reuse-'));
  t.after(() => {
    if (previousHome === undefined) delete process.env.FARMSLOT_HOME;
    else process.env.FARMSLOT_HOME = previousHome;
    rmSync(home, { recursive: true, force: true });
  });
  process.env.FARMSLOT_HOME = home;

  // Seed a stale claim holding OUR live PID (process.pid) with a mismatched historical start time,
  // simulating an unrelated process reusing the dead setup process's PID.
  const lockPath = join(home, 'auth-setup.lock');
  writeFileSync(
    lockPath,
    JSON.stringify({
      pid: process.pid,
      token: 'stale-reused-pid-token',
      processStart: 'Thu Jan  1 00:00:00 1970',
    }),
    { mode: 0o600 },
  );

  let entered = false;
  let recordedStart: string | undefined;
  await withLocalSetupLock(async () => {
    entered = true;
    const activeClaim = JSON.parse(readFileSync(lockPath, 'utf8')) as {
      pid: number;
      token: string;
      processStart?: string;
    };
    assert.equal(activeClaim.pid, process.pid);
    assert.notEqual(activeClaim.token, 'stale-reused-pid-token');
    recordedStart = activeClaim.processStart;
    // While our live lock with matching processStart is held, a concurrent caller must be refused.
    await assert.rejects(
      withLocalSetupLock(async () => undefined),
      /Another sign-in setup is already running/i,
    );
  });
  assert.equal(entered, true);
  assert.ok(recordedStart && recordedStart !== 'Thu Jan  1 00:00:00 1970');
  assert.equal(existsSync(lockPath), false);
});
