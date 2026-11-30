import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { loadProfiles, profilesPath, saveProfiles } from '../gateway-profiles.js';
import { OutputContext } from '../output.js';

import { buildHostedGatewayCandidates, ensureLocalCredential, writeUpResult } from './up.js';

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
  const first = await ensureLocalCredential(8801);
  assert.ok(first.personSession);
  assert.equal(first.token, undefined);
  const again = await ensureLocalCredential(8801);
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
