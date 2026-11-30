import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  CredentialStoreRuntime,
  CredentialStoreWriter,
  loadCredentialStore,
  parseCredentialWire,
} from '@farmslot/credential-store';

import { loadProfiles, profilesPath, saveProfiles } from '../gateway-profiles.js';
import { OutputContext } from '../output.js';

import {
  bootstrapLocalOwner,
  buildHostedGatewayCandidates,
  ensureLocalCredential,
  verifiedLocalProfile,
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
}): CaptureOutput {
  const output = new CaptureOutput(opts.json ?? false);
  writeUpResult({
    output,
    status: opts.status ?? 'gateway up',
    pid: 4242,
    port: 7777,
    token: TOKEN,
    localActive: true,
    dashboardBuilt: false,
    openBrowser: opts.open !== undefined,
    printConnectUrl: opts.printConnectUrl ?? false,
    tlsPort: opts.tlsPort ?? null,
    open: opts.open,
  });
  return output;
}

function connectPayloads(text: string): Array<Record<string, unknown>> {
  return [...text.matchAll(/connect=([A-Za-z0-9_-]+)/g)].map(
    (m) => JSON.parse(Buffer.from(m[1], 'base64url').toString('utf8')) as Record<string, unknown>,
  );
}

test('hosted candidates are ws:// only when TLS is inactive', () => {
  const candidates = buildHostedGatewayCandidates(7777, null, 'mac', ['192.168.1.5']);
  assert.deepEqual(
    candidates.map((c) => c.url),
    ['ws://localhost:7777/ws', 'ws://192.168.1.5:7777/ws'],
  );
});

test('hosted candidates lead with wss:// when TLS is active, keeping ws:// as fallback', () => {
  const candidates = buildHostedGatewayCandidates(7777, 7778, 'mac', ['192.168.1.5']);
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
  const candidates = buildHostedGatewayCandidates(7777, 7778, 'mac', ['10.0.0.2', '10.0.0.3']);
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
  assert.match(text, /\n {2}browser {8}opened the auto-connect link \(.*farmslot certs setup\)\n/);

  const tls = runUpResult({ open: () => true, tlsPort: 7778 }).text;
  assert.match(tls, /\n {2}browser {8}opened the auto-connect link\n/);

  assert.doesNotMatch(runUpResult({ open: () => false }).text, /\n {2}browser /);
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
    tlsPort: null,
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
