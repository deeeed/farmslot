import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { redactProfile } from './commands/gateway.js';
import { loadCheckoutEnv } from './onboarding/env-file.js';
import {
  assertGatewayUrl,
  assertProfileName,
  DEFAULT_GATEWAY_URL,
  type GatewayProfilesFile,
  loadProfiles,
  otherHostProfilesNote,
  profileCredential,
  profileForUrl,
  profilesPath,
  resolveEnvGatewayUrl,
  resolveGatewayTarget,
  saveProfiles,
} from './gateway-profiles.js';

function tmpStore(): string {
  return join(mkdtempSync(join(tmpdir(), 'fs-gw-')), 'gateways.json');
}

test('profilesPath honors FARMSLOT_HOME', () => {
  assert.equal(profilesPath({ FARMSLOT_HOME: '/x' }), '/x/gateways.json');
});

test('save/load round-trips and enforces 0600', () => {
  const path = tmpStore();
  const profiles: GatewayProfilesFile = {
    active: 'lab',
    gateways: { lab: { url: 'wss://lab:7777', authMode: 'token', secret: 's3cret' } },
  };
  saveProfiles(profiles, path);
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.deepEqual(loadProfiles(path), profiles);
  // Empty store when the file does not exist yet.
  assert.deepEqual(loadProfiles(join(tmpdir(), 'nope', 'gateways.json')), { gateways: {} });
});

test('name and url validation reject malformed input', () => {
  assert.doesNotThrow(() => assertProfileName('lab-2'));
  assert.throws(() => assertProfileName('Lab'), /kebab-case/);
  assert.doesNotThrow(() => assertGatewayUrl('wss://h:7777'));
  assert.throws(() => assertGatewayUrl('http://h'), /ws:\/\/ or wss:\/\//);
});

test('profileCredential maps authMode onto the auth.connect shape', () => {
  assert.deepEqual(profileCredential({ url: 'ws://x', authMode: 'token', secret: 't' }), {
    token: 't',
  });
  assert.deepEqual(profileCredential({ url: 'ws://x', authMode: 'password', secret: 'p' }), {
    password: 'p',
  });
  assert.equal(profileCredential({ url: 'ws://x' }), undefined);
});

test('resolveGatewayTarget precedence: url > gateway > env > active > default', () => {
  const profiles: GatewayProfilesFile = {
    active: 'home',
    gateways: {
      home: { url: 'ws://home:7777', authMode: 'token', secret: 'h' },
      lab: { url: 'wss://lab:7777', authMode: 'password', secret: 'l' },
    },
  };

  assert.deepEqual(resolveGatewayTarget({ url: 'ws://x' }, { GW_URL: 'ws://env' }, profiles), {
    url: 'ws://x',
    source: 'url-flag',
  });
  assert.deepEqual(resolveGatewayTarget({ gateway: 'lab' }, { GW_URL: 'ws://env' }, profiles), {
    url: 'wss://lab:7777',
    credential: { password: 'l' },
    profileName: 'lab',
    source: 'gateway-flag',
  });
  // Worker URLs require their own profile, including loopback URLs.
  for (const GW_URL of [
    'ws://env',
    'ws://localhost:7801',
    'ws://127.0.0.1:7801',
    'ws://[::1]:7801',
  ]) {
    assert.throws(
      () => resolveGatewayTarget({}, { GW_URL, FARMSLOT_GATEWAY_TOKEN: 'other-secret' }, profiles),
      /No stored gateway profile matches GW_URL/,
    );
  }
  // A worker's GW_URL naming a stored profile's gateway reuses that profile's
  // credential; scheme/host case, default port and trailing slash are normalized.
  assert.deepEqual(resolveGatewayTarget({}, { GW_URL: 'WSS://LAB:7777/' }, profiles), {
    url: 'WSS://LAB:7777/',
    credential: { password: 'l' },
    profileName: 'lab',
    source: 'env',
  });
  assert.deepEqual(
    resolveGatewayTarget(
      {},
      { GW_URL: 'ws://gw.local' },
      { gateways: { node: { url: 'ws://gw.local:80/', authMode: 'token', secret: 'n' } } },
    ),
    { url: 'ws://gw.local', credential: { token: 'n' }, profileName: 'node', source: 'env' },
  );
  // Another scheme or port is another gateway and cannot borrow the active credential.
  for (const GW_URL of ['ws://lab:7778', 'ws://lab:7777']) {
    assert.throws(
      () => resolveGatewayTarget({}, { GW_URL }, profiles),
      /No stored gateway profile/,
    );
  }
  // The matching profile has no secret: no credential, and no discovery either.
  assert.deepEqual(
    resolveGatewayTarget(
      {},
      { GW_URL: 'ws://localhost:7777' },
      { gateways: { bare: { url: 'ws://localhost:7777' } } },
    ),
    { url: 'ws://localhost:7777', credential: null, profileName: 'bare', source: 'env' },
  );
  assert.deepEqual(
    resolveGatewayTarget(
      { url: 'ws://localhost:7777' },
      { FARMSLOT_GATEWAY_TOKEN: 'unrelated-credential' },
      { gateways: { bare: { url: 'ws://localhost:7777' } } },
    ),
    { url: 'ws://localhost:7777', credential: null, profileName: 'bare', source: 'url-flag' },
  );
  assert.deepEqual(resolveGatewayTarget({}, {}, profiles), {
    url: 'ws://home:7777',
    credential: { token: 'h' },
    profileName: 'home',
    source: 'active-profile',
  });
  assert.deepEqual(resolveGatewayTarget({}, {}, { gateways: {} }), {
    url: DEFAULT_GATEWAY_URL,
    source: 'default',
  });
  // Profile WITHOUT a stored secret: credential must be null (not undefined),
  // so the client never borrows env secrets for a remote profile target.
  assert.deepEqual(
    resolveGatewayTarget({ gateway: 'bare' }, {}, { gateways: { bare: { url: 'ws://b' } } }),
    { url: 'ws://b', credential: null, profileName: 'bare', source: 'gateway-flag' },
  );
});

test('explicit URL flags tolerate a corrupt store while worker routing reports it', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'fs-corrupt-gateway-'));
  const previous = process.env.FARMSLOT_HOME;
  process.env.FARMSLOT_HOME = root;
  t.after(() => {
    if (previous === undefined) delete process.env.FARMSLOT_HOME;
    else process.env.FARMSLOT_HOME = previous;
    rmSync(root, { recursive: true, force: true });
  });
  writeFileSync(join(root, 'gateways.json'), '{invalid');
  assert.deepEqual(resolveGatewayTarget({ url: 'ws://x' }, {}), {
    url: 'ws://x',
    source: 'url-flag',
  });
  assert.throws(() => resolveGatewayTarget({}, { GW_URL: 'ws://env' }), /not valid JSON/);
  const throwingProfiles: GatewayProfilesFile = {
    get gateways(): Record<string, never> {
      throw new Error('mapping failed');
    },
  };
  assert.throws(
    () => resolveGatewayTarget({ url: 'ws://x' }, {}, throwingProfiles),
    /mapping failed/,
  );
});

test('profileForUrl is the one URL lookup: normalized, active profile first', () => {
  const profiles: GatewayProfilesFile = {
    active: 'b',
    gateways: { a: { url: 'ws://gw:7801' }, b: { url: 'WS://GW:7801/' } },
  };
  assert.equal(profileForUrl('ws://gw:7801', profiles)?.name, 'b');
  assert.equal(profileForUrl('ws://gw:7801', { gateways: profiles.gateways })?.name, 'a');
  assert.equal(profileForUrl('ws://gw:7802', profiles), undefined);
  assert.equal(profileForUrl('not a url', profiles), undefined);

  // Query-routed gateway profiles must keep their full routing query bound to the profile.
  const routedProfiles: GatewayProfilesFile = {
    gateways: {
      alpha: {
        url: 'wss://proxy.example/farm/ws?route=alpha',
        authMode: 'token',
        secret: 'tok-alpha',
      },
    },
  };
  assert.equal(
    profileForUrl('wss://proxy.example/farm/ws?route=alpha', routedProfiles)?.name,
    'alpha',
  );
  assert.equal(
    profileForUrl('WSS://PROXY.EXAMPLE:443/farm/ws/?route=alpha', routedProfiles)?.name,
    'alpha',
  );
  assert.equal(profileForUrl('wss://proxy.example/farm/ws?route=beta', routedProfiles), undefined);
  assert.equal(profileForUrl('wss://proxy.example/farm/ws', routedProfiles), undefined);
  assert.throws(
    () =>
      resolveGatewayTarget(
        {},
        { GW_URL: 'wss://proxy.example/farm/ws?route=beta' },
        routedProfiles,
      ),
    /No stored gateway profile/,
  );

  // When two profiles differ only by a trailing slash, both `profileForUrl` and
  // `resolveGatewayTarget` must select the exact path match even when the other profile is active.
  const slashSiblingProfiles: GatewayProfilesFile = {
    active: 'slash',
    gateways: {
      slash: { url: 'wss://proxy.example/farm/', authMode: 'token', secret: 'tok-slash' },
      plain: { url: 'wss://proxy.example/farm', authMode: 'token', secret: 'tok-plain' },
    },
  };
  assert.equal(
    resolveGatewayTarget({}, { GW_URL: 'wss://proxy.example/farm' }, slashSiblingProfiles)
      .profileName,
    'plain',
  );
  assert.equal(
    resolveGatewayTarget({}, { GW_URL: 'wss://proxy.example/farm/' }, slashSiblingProfiles)
      .profileName,
    'slash',
  );
  // And when only `/farm` exists, `resolveGatewayTarget` refuses `/farm/` rather than sending
  // `/farm`'s credential to a different proxy route.
  assert.throws(
    () =>
      resolveGatewayTarget(
        {},
        { GW_URL: 'wss://proxy.example/farm/' },
        { gateways: { plain: slashSiblingProfiles.gateways.plain } },
      ),
    /No stored gateway profile/,
  );
});

test('resolveGatewayTarget rejects unknown --gateway with an actionable hint', () => {
  assert.throws(
    () => resolveGatewayTarget({ gateway: 'nope' }, {}, { gateways: {} }),
    /farmslot gateway add nope/,
  );
});

test('secrets never serialize into anything but the store file', () => {
  const path = tmpStore();
  saveProfiles(
    { gateways: { lab: { url: 'ws://l', authMode: 'token', secret: 'topsecret' } } },
    path,
  );
  // The store contains it; redaction tests for command output live with the commands.
  assert.match(readFileSync(path, 'utf-8'), /topsecret/);
});

test('loadProfiles rejects null/array gateways shapes', () => {
  const path = tmpStore();
  writeFileSync(path, JSON.stringify({ gateways: null }));
  assert.throws(() => loadProfiles(path), /Invalid gateway profiles file/);
  writeFileSync(path, JSON.stringify({ gateways: [] }));
  assert.throws(() => loadProfiles(path), /Invalid gateway profiles file/);
  writeFileSync(path, 'garbage{');
  assert.throws(() => loadProfiles(path), /Invalid gateway profiles file: .*gateways\.json/);
});

test('loadProfiles errors name the file and profile, never the stored secret', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'fs-gw-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'gateways.json');
  const secret = 'fs_fake_secret_7f3a9c';
  // Node's SyntaxError quotes ~10 chars around the error, so check a fragment.
  const leaks = (err: Error): boolean => err.message.includes(secret.slice(0, 7));
  writeFileSync(
    path,
    `{"gateways":{"lab":{"url":"ws://l","authMode":"token","secret":${secret}}}}`,
  );
  assert.throws(
    () => loadProfiles(path),
    (err: Error) => err.message.includes(path) && /not valid JSON/.test(err.message) && !leaks(err),
  );
  for (const lab of [
    { url: 42, secret },
    { url: 'ws://l', secret: { value: secret } },
  ]) {
    writeFileSync(path, JSON.stringify({ gateways: { lab } }));
    assert.throws(
      () => loadProfiles(path),
      (err: Error) =>
        err.message.includes(path) && err.message.includes("profile 'lab'") && !leaks(err),
    );
  }
});

test('worker URL flags and env select the matching profile while the active profile points elsewhere', () => {
  const profiles: GatewayProfilesFile = {
    active: 'local',
    gateways: {
      local: { url: 'ws://localhost:7777', authMode: 'token', secret: 'local-secret' },
      worker: { url: 'ws://control.example:7801', authMode: 'token', secret: 'worker-secret' },
    },
  };
  for (const [opts, env, source] of [
    [{ url: 'WS://CONTROL.EXAMPLE:7801/' }, {}, 'url-flag'],
    [{}, { GW_URL: 'WS://CONTROL.EXAMPLE:7801/' }, 'env'],
  ] as const) {
    assert.deepEqual(resolveGatewayTarget(opts, env, profiles), {
      url: 'WS://CONTROL.EXAMPLE:7801/',
      credential: { token: 'worker-secret' },
      profileName: 'worker',
      source,
    });
    assert.equal(profiles.active, 'local');
  }
  assert.throws(
    () => resolveGatewayTarget({}, { GW_URL: 'ws://unknown:7801' }, profiles),
    /add.*log in.*gateway URL in GW_URL/,
  );
});

test('a stale profile writer cannot restore credentials over a newer sign-in', (t) => {
  const path = tmpStore();
  t.after(() => rmSync(join(path, '..'), { recursive: true, force: true }));
  saveProfiles(
    { gateways: { test: { url: 'ws://test', authMode: 'token', secret: 'old' } } },
    path,
  );
  const stale = loadProfiles(path);
  const current = loadProfiles(path);
  delete current.gateways.test.secret;
  delete current.gateways.test.authMode;
  saveProfiles(current, path);
  const bytes = readFileSync(path, 'utf8');
  assert.throws(() => saveProfiles(stale, path), /profiles changed/);
  assert.equal(readFileSync(path, 'utf8'), bytes);
});

test('profile listing recognizes a person session without exposing its refresh credential', () => {
  const entry = redactProfile(
    'person',
    {
      url: 'wss://person.example',
      authMode: 'token',
      personSession: {
        refreshToken: 'fsr_' + 'a'.repeat(32) + '_' + 'r'.repeat(43),
        session: {
          id: 'a'.repeat(32),
          principalId: 'person',
          principalGeneration: 0,
          deviceName: 'Fixture',
          deviceKind: 'cli',
          createdAt: '2026-10-16T00:00:00.000Z',
          lastRefreshedAt: '2026-10-16T00:00:00.000Z',
          refreshExpiresAt: '2026-11-15T00:00:00.000Z',
          revokedAt: null,
        },
      },
    },
    'person',
  );
  assert.equal(entry.loggedIn, true);
  assert.ok(!JSON.stringify(entry).includes('fsr_'));
});

test('resolveGatewayTarget honors FARMSLOT_URL ahead of GW_URL, reuses matching credentials, and allows loopback fallback only', () => {
  const profiles: GatewayProfilesFile = {
    active: 'remote',
    gateways: {
      remote: { url: 'wss://remote.example:7777', authMode: 'token', secret: 'remote-secret' },
      local: { url: 'ws://localhost:7777', authMode: 'token', secret: 'local-secret' },
    },
  };
  // FARMSLOT_URL wins over a conflicting GW_URL and authenticates via matching stored profile.
  assert.deepEqual(
    resolveGatewayTarget(
      {},
      { FARMSLOT_URL: 'ws://localhost:7777', GW_URL: 'wss://remote.example:7777' },
      profiles,
    ),
    {
      url: 'ws://localhost:7777',
      credential: { token: 'local-secret' },
      profileName: 'local',
      source: 'env',
    },
  );
  // Explicit --url still overrides FARMSLOT_URL.
  assert.deepEqual(
    resolveGatewayTarget(
      { url: 'wss://remote.example:7777' },
      { FARMSLOT_URL: 'ws://localhost:7777' },
      profiles,
    ),
    {
      url: 'wss://remote.example:7777',
      credential: { token: 'remote-secret' },
      profileName: 'remote',
      source: 'url-flag',
    },
  );
  // Unmatched loopback FARMSLOT_URL connects without leaking another profile's credential.
  assert.deepEqual(resolveGatewayTarget({}, { FARMSLOT_URL: 'ws://localhost:8844' }, profiles), {
    url: 'ws://localhost:8844',
    source: 'env',
  });
  // Unmatched non-loopback FARMSLOT_URL fails closed.
  assert.throws(
    () => resolveGatewayTarget({}, { FARMSLOT_URL: 'wss://unknown.example:7777' }, profiles),
    /No stored gateway profile matches FARMSLOT_URL/,
  );
  // Shared env precedence helper matches resolveGatewayTarget and login.
  assert.deepEqual(
    resolveEnvGatewayUrl({
      FARMSLOT_URL: 'ws://localhost:7777',
      GW_URL: 'wss://remote.example:7777',
    }),
    { name: 'FARMSLOT_URL', url: 'ws://localhost:7777' },
  );
  assert.deepEqual(resolveEnvGatewayUrl({ GW_URL: 'wss://remote.example:7777' }), {
    name: 'GW_URL',
    url: 'wss://remote.example:7777',
  });
  // Unrelated commands ignore GATEWAY_URL by default (keep active profile).
  assert.equal(resolveEnvGatewayUrl({ GATEWAY_URL: 'wss://remote.example:7777' }), undefined);
  assert.equal(
    resolveGatewayTarget({}, { GATEWAY_URL: 'ws://localhost:7777' }, profiles).profileName,
    'remote',
  );
  // Opt-in allowGatewayUrl honors GATEWAY_URL (including matching profile and loopback fallback).
  assert.deepEqual(
    resolveEnvGatewayUrl({ GATEWAY_URL: 'wss://remote.example:7777' }, { allowGatewayUrl: true }),
    { name: 'GATEWAY_URL', url: 'wss://remote.example:7777' },
  );
  assert.deepEqual(
    resolveGatewayTarget(
      { allowGatewayUrl: true },
      { GATEWAY_URL: 'ws://localhost:8844' },
      profiles,
    ),
    { url: 'ws://localhost:8844', source: 'env' },
  );
  assert.deepEqual(
    resolveGatewayTarget(
      { allowGatewayUrl: true },
      { GATEWAY_URL: 'wss://remote.example:7777' },
      profiles,
    ),
    {
      url: 'wss://remote.example:7777',
      credential: { token: 'remote-secret' },
      profileName: 'remote',
      source: 'env',
    },
  );
  assert.throws(
    () =>
      resolveGatewayTarget(
        { allowGatewayUrl: true },
        { GATEWAY_URL: 'wss://unknown.example:7777' },
        profiles,
      ),
    /No stored gateway profile matches GATEWAY_URL/,
  );
  // Shell GATEWAY_URL beats a checkout-derived GW_URL synthesized from .env.ports GATEWAY_PORT.
  const checkout = mkdtempSync(join(tmpdir(), 'fs-gw-checkout-'));
  try {
    writeFileSync(join(checkout, '.env.ports'), 'GATEWAY_PORT=7801\n');
    const envWithCheckout: NodeJS.ProcessEnv = { GATEWAY_URL: 'wss://remote.example:7777' };
    loadCheckoutEnv(checkout, envWithCheckout);
    assert.equal(envWithCheckout.GW_URL, 'ws://localhost:7801');
    assert.equal(
      resolveGatewayTarget({ allowGatewayUrl: true }, envWithCheckout, profiles).profileName,
      'remote',
    );
  } finally {
    rmSync(checkout, { recursive: true, force: true });
  }
  assert.equal(resolveEnvGatewayUrl({}), undefined);
});

test('a worker GW_URL naming another host on the same port names that profile, never its secret', () => {
  const profiles: GatewayProfilesFile = {
    active: 'dev',
    gateways: {
      dev: { url: 'ws://gw.tailnet.example:7801', authMode: 'token', secret: 'dev-secret' },
      other: { url: 'ws://gw.tailnet.example:7777', authMode: 'token', secret: 'other-secret' },
    },
  };
  assert.throws(
    () => resolveGatewayTarget({}, { GW_URL: 'ws://gw.local:7801' }, profiles),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(
        error.message,
        /^No stored gateway profile matches GW_URL ws:\/\/gw\.local:7801;/,
      );
      assert.match(
        error.message,
        /Profile dev \(active\) at ws:\/\/gw\.tailnet\.example:7801 uses the same port on another host/,
      );
      assert.doesNotMatch(error.message, /secret|other at/);
      return true;
    },
  );
  assert.equal(otherHostProfilesNote('ws://gw.local:9999', profiles), '');
});
