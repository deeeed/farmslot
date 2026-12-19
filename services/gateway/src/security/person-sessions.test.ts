import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { Command } from 'commander';

import {
  activePersonAccess,
  CredentialStoreRefusalError,
  CredentialStoreRuntime,
  CredentialStoreWriter,
  loadCredentialStore,
  parsePersonSessionToken,
  type PersonSessionAuthority,
  registerGatewayPresence,
} from '@farmslot/credential-store';
import {
  type GatewayAuthConnectResult,
  hasAuthErrorCode,
  Methods,
  type PairingCreateResult,
  PersonSessionEndedError,
  type PersonSessionGrant,
  type PersonSessionListResult,
  type PersonSessionRevokeResult,
} from '@farmslot/protocol';

import { registerAuthCommands } from '../../../../packages/cli/src/commands/auth.js';
import { GatewayClient, GatewayRpcError } from '../../../../packages/cli/src/gateway-client.js';
import {
  loadProfiles,
  profilesPath,
  resolveGatewayTarget,
  saveProfiles,
} from '../../../../packages/cli/src/gateway-profiles.js';
import { OutputContext } from '../../../../packages/cli/src/output.js';

// No pool, user identity home or native host is consulted by the protocol fixture.
const privateFarm = realpathSync(mkdtempSync(join(tmpdir(), 'person-session-rpc-')));
const previousEnvironment = new Map<string, string | undefined>();
for (const [key, value] of Object.entries({
  FARMSLOT_ROOT: privateFarm,
  FARMSLOT_HOME: join(privateFarm, 'home'),
  FARMSLOT_POOL_DIR: join(privateFarm, 'pool'),
  FARMSLOT_PROJECTS_DIR: join(privateFarm, 'projects'),
  FARMSLOT_NATIVE_STATE_DIR: join(privateFarm, 'native'),
  FARMSLOT_WORKSPACE: undefined,
  // A worker shell's live node credential outranks the one local setup issues here.
  FARMSLOT_NODE_TOKEN: undefined,
})) {
  previousEnvironment.set(key, process.env[key]);
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
}
for (const dir of ['scripts', 'pool', 'projects', 'home']) mkdirSync(join(privateFarm, dir));
writeFileSync(join(privateFarm, 'CLAUDE.md'), '');
writeFileSync(join(privateFarm, 'scripts/dev.sh'), '');
mkdirSync(join(privateFarm, 'services/gateway'), { recursive: true });
writeFileSync(join(privateFarm, 'services/gateway/package.json'), '{}');
writeFileSync(join(privateFarm, '.farm-status.json'), '{"slots":[]}');
test.after(() => {
  for (const [key, value] of previousEnvironment)
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  rmSync(privateFarm, { recursive: true, force: true });
});
const { createWebSocketServer } = await import('../server.js');
const {
  authorizeHttpRequest,
  createGatewayAuthRuntime,
  initializeGatewayIdentity,
  startCredentialFreshnessPolling,
} = await import('./auth.js');

function stateFixture() {
  const root = mkdtempSync(join(tmpdir(), 'person-session-'));

  const runtime = new CredentialStoreRuntime({ FARMSLOT_HOME: root });
  const clock = { now: Date.now() };
  const writer = new CredentialStoreWriter(runtime, false, () => clock.now);
  const person = writer.createPrincipal({ type: 'person', displayName: 'Person' }, []);
  const credential = writer.issueCredential(person.id, 'Sign-in credential');
  const device = { deviceName: 'Test device', deviceKind: 'cli' as const };
  const grant = () => writer.exchangePersonCredential(credential.secret, device);
  return {
    runtime,
    clock,
    writer,
    person,
    credential,
    device,
    grant,
    dispose: () => rmSync(root, { recursive: true, force: true }),
  };
}

function fixture(t: test.TestContext) {
  const value = stateFixture();
  t.after(value.dispose);
  return value;
}

export function authority(grant: PersonSessionGrant): PersonSessionAuthority {
  const access = parsePersonSessionToken(grant.accessToken, 'fsa');
  assert.ok(access);
  return {
    principalId: grant.session.principalId,
    principalGeneration: grant.session.principalGeneration,
    sessionId: grant.session.id,
    accessId: access.id,
  };
}

function ended(error: unknown): boolean {
  return error instanceof CredentialStoreRefusalError && error.diagnostic === 'AUTH_SESSION_ENDED';
}

test('schema1 migration preserves credentials and bytes on a second read', (t) => {
  const f = fixture(t);
  const admin = f.writer.createPrincipal({ type: 'service', displayName: 'Retained admin' }, [
    { role: 'admin', scope: { kind: 'global' } },
  ]);
  f.writer.issueCredential(admin.id, 'Retained automation credential');
  const historical = f.writer.createPrincipal({ type: 'person', displayName: 'Historical' }, []);
  f.writer.retirePrincipals([historical.id]);
  f.writer.createPrincipal({ type: 'person', displayName: 'Replacement' }, [], historical.id, {
    reuseRetiredId: true,
  });
  const before = f.runtime.snapshot();
  const legacy = Object.fromEntries(
    Object.entries(before).filter(
      ([key]) => key !== 'personSessions' && key !== 'personAccessTokens',
    ),
  );
  writeFileSync(f.runtime.path, JSON.stringify({ ...legacy, schemaVersion: 1 }));
  const after = loadCredentialStore(f.runtime.path);
  assert.equal(after.schemaVersion, 2);
  assert.deepEqual(after.principals, before.principals);
  assert.deepEqual(after.credentials, before.credentials);
  assert.deepEqual(after.principalIdReuses, before.principalIdReuses);
  assert.deepEqual(after.retiredPrincipalIds, before.retiredPrincipalIds);
  assert.deepEqual(after.personSessions, []);
  assert.deepEqual(after.personAccessTokens, []);
  const saved = readFileSync(f.runtime.path, 'utf8');
  loadCredentialStore(f.runtime.path);
  assert.equal(readFileSync(f.runtime.path, 'utf8'), saved);
});

test('schema1 migration refuses a live gateway without changing store bytes', (t) => {
  const f = fixture(t);
  const before = f.runtime.snapshot();
  const bytes = JSON.stringify({
    schemaVersion: 1,
    activatedAt: before.activatedAt,
    principals: before.principals,
    credentials: before.credentials,
  });
  writeFileSync(f.runtime.path, bytes);
  const release = registerGatewayPresence(
    { pid: process.pid, farmslotRoot: '/old-gateway', port: 7890 },
    f.runtime.env,
  );
  try {
    assert.throws(() => loadCredentialStore(f.runtime.path), /gateway is running/);
    assert.equal(readFileSync(f.runtime.path, 'utf8'), bytes);
  } finally {
    release();
  }
  const migrated = loadCredentialStore(f.runtime.path);
  assert.equal(migrated.schemaVersion, 2);
  assert.deepEqual(migrated.credentials, before.credentials);
});

test('issued tokens are hash-only on disk and survive a runtime restart', async (t) => {
  const f = fixture(t);
  const grant = await f.grant();
  assert.equal(Date.parse(grant.accessExpiresAt) - f.clock.now, 3_600_000);
  assert.equal(Date.parse(grant.session.refreshExpiresAt) - f.clock.now, 2_592_000_000);
  const bytes = readFileSync(f.runtime.path, 'utf8');
  for (const secret of [f.credential.secret, grant.accessToken, grant.refreshToken])
    assert.ok(!bytes.includes(secret));
  assert.ok(!('refreshSecret' in grant.session));
  const restarted = new CredentialStoreRuntime(f.runtime.env);
  assert.equal(
    activePersonAccess(restarted.snapshot(), authority(grant).accessId, f.clock.now)?.session.id,
    grant.session.id,
  );
});

test('access expires exactly at one hour without any store write', async (t) => {
  const f = fixture(t);
  const grant = await f.grant();
  const id = authority(grant).accessId;
  const bytes = readFileSync(f.runtime.path, 'utf8');
  f.clock.now += 3_600_000 - 1;
  assert.ok(activePersonAccess(f.runtime.snapshot(), id, f.clock.now));
  f.clock.now++;
  assert.equal(activePersonAccess(f.runtime.snapshot(), id, f.clock.now), undefined);
  assert.equal(readFileSync(f.runtime.path, 'utf8'), bytes);
});

test('refresh slides thirty days, keeps concurrent access and refuses exact expiry', async (t) => {
  const f = fixture(t);
  const first = await f.grant();
  f.clock.now += 60_000;
  const refreshed = await f.writer.refreshPersonSession(first.refreshToken);
  assert.equal(refreshed.refreshToken, first.refreshToken);
  assert.equal(Date.parse(refreshed.session.refreshExpiresAt), f.clock.now + 2_592_000_000);
  assert.ok(activePersonAccess(f.runtime.snapshot(), authority(first).accessId, f.clock.now));
  assert.ok(activePersonAccess(f.runtime.snapshot(), authority(refreshed).accessId, f.clock.now));
  f.clock.now = Date.parse(refreshed.session.refreshExpiresAt);
  const bytes = readFileSync(f.runtime.path, 'utf8');
  await assert.rejects(f.writer.refreshPersonSession(first.refreshToken), ended);
  assert.equal(readFileSync(f.runtime.path, 'utf8'), bytes);
});

test('device revocation is independent, idempotent and cannot cross a person boundary', async (t) => {
  const f = fixture(t);
  const first = await f.grant();
  const second = await f.grant();
  const otherPerson = f.writer.createPrincipal({ type: 'person', displayName: 'Other' }, []);
  const other = await f.writer.issuePersonSession(otherPerson.id, 0, f.device);
  const actor = authority(first);
  const revoked = f.writer.revokePersonSession(actor, second.session.id);
  assert.ok(revoked.revokedAt);
  assert.deepEqual(f.writer.revokePersonSession(actor, second.session.id), revoked);
  assert.equal(
    activePersonAccess(f.runtime.snapshot(), authority(second).accessId, f.clock.now),
    undefined,
  );
  assert.ok(activePersonAccess(f.runtime.snapshot(), actor.accessId, f.clock.now));
  assert.ok(activePersonAccess(f.runtime.snapshot(), authority(other).accessId, f.clock.now));
  const bytes = readFileSync(f.runtime.path, 'utf8');
  assert.throws(
    () => f.writer.revokePersonSession(actor, other.session.id),
    (error: unknown) =>
      error instanceof CredentialStoreRefusalError && error.diagnostic === 'AUTH_FORBIDDEN',
  );
  assert.equal(readFileSync(f.runtime.path, 'utf8'), bytes);
  assert.equal(f.writer.listPersonSessions(actor).length, 2);
});

test('source credential revocation closes device tokens and refresh authority', async (t) => {
  const f = fixture(t);
  const grant = await f.grant();
  let invalidated: string[] = [];
  f.runtime.onChange((change) => {
    invalidated = change.revokedSessionIds ?? [];
  });
  f.writer.revokeCredential(f.credential.record.id);
  assert.deepEqual(invalidated, [grant.session.id]);
  assert.equal(
    activePersonAccess(f.runtime.snapshot(), authority(grant).accessId, f.clock.now),
    undefined,
  );
  await assert.rejects(f.writer.refreshPersonSession(grant.refreshToken), ended);
});

test('a revoked acting device cannot mutate another device while its person still exists', async (t) => {
  const f = fixture(t);
  const first = await f.grant();
  const second = await f.grant();
  const actor = authority(first);
  f.writer.revokePersonSession(authority(second), first.session.id);
  const bytes = readFileSync(f.runtime.path, 'utf8');
  assert.throws(() => f.writer.revokePersonSession(actor, second.session.id), ended);
  assert.equal(readFileSync(f.runtime.path, 'utf8'), bytes);
});

interface SessionProofResource {
  contentType: string;
  body: string | Buffer;
}
export async function rpcFixture(
  t: test.TestContext,
  operator = false,
  resources: Record<string, SessionProofResource> = {},
  port = 0,
) {
  const f = stateFixture();
  if (operator) f.writer.grantRole(f.person.id, 'operator', { kind: 'global' });
  const admin = f.writer.createPrincipal({ type: 'service', displayName: 'Automation' }, [
    { role: 'admin', scope: { kind: 'global' } },
  ]);
  const adminCredential = f.writer.issueCredential(admin.id, 'Automation');
  const runtime = createGatewayAuthRuntime(f.runtime.env, () => f.clock.now);
  const { url, http } = await startSessionRpcServer(t, runtime, f.dispose, resources, port);
  const client = (token?: string) =>
    new GatewayClient({ url, timeout: 2500, credential: token ? { token } : null });
  return {
    ...f,
    adminCredential,
    authRuntime: runtime,
    url,
    http,
    client,
  };
}

async function startSessionRpcServer(
  t: test.TestContext,
  runtime: ReturnType<typeof createGatewayAuthRuntime>,
  cleanup: () => void,
  resources: Record<string, SessionProofResource> = {},
  port = 0,
) {
  const server = createServer(async (req, res) => {
    if (!(await authorizeHttpRequest({ runtime, req, res, resource: 'run-artifact' }))) return;
    const resource = resources[new URL(req.url ?? '/', 'http://localhost').pathname];
    if (resource) res.setHeader('Content-Type', resource.contentType);
    res.end(resource?.body ?? 'authorized');
  });
  const wss = createWebSocketServer(server, runtime);
  t.after(async () => {
    for (const client of wss.clients) client.terminate();
    await new Promise<void>((resolve) => wss.close(() => resolve()));
    if (server.listening) {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    }
    cleanup();
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const url = 'ws://127.0.0.1:' + address.port + '/ws';
  return { url, http: 'http://127.0.0.1:' + address.port };
}

async function httpStatus(url: string, token: string): Promise<number> {
  const response = await fetch(url, { headers: { authorization: 'Bearer ' + token } });
  await response.arrayBuffer();
  return response.status;
}

function rpcCode(code: string) {
  return (error: unknown) => error instanceof GatewayRpcError && error.code === code;
}

test('public gateway exchanges person credentials, denies raw/refresh access and limits self-service to this person', async (t) => {
  const f = await rpcFixture(t);
  const grant = await f.client().call<PersonSessionGrant>(Methods.AUTH_SESSION_EXCHANGE, {
    credential: f.credential.secret,
    ...f.device,
  });
  await assert.rejects(
    () => f.client(f.credential.secret).connect(),
    rpcCode('AUTH_PERSON_SESSION_REQUIRED'),
  );
  await assert.rejects(() => f.client(grant.refreshToken).connect(), rpcCode('AUTH_FAILED'));
  const connection = await f.client(grant.accessToken).connect();
  t.after(() => connection.close());
  const devices = await connection.call<PersonSessionListResult>(Methods.AUTH_SESSION_LIST);
  assert.equal(devices.sessions[0]?.id, grant.session.id);
  await assert.rejects(() => connection.call(Methods.FLEET_STATUS), rpcCode('AUTH_FORBIDDEN'));
  await assert.rejects(
    () => connection.call(Methods.AUTH_SESSION_LIST, { principalId: 'other' }),
    rpcCode('INVALID_PARAMS'),
  );
});

test('public revoke acknowledges before closing its socket and withdraws HTTP access', async (t) => {
  const f = await rpcFixture(t, true);
  const grant = await f.client().call<PersonSessionGrant>(Methods.AUTH_SESSION_EXCHANGE, {
    credential: f.credential.secret,
    ...f.device,
  });
  assert.equal(await httpStatus(f.http, grant.accessToken), 200);
  assert.equal(await httpStatus(f.http, grant.refreshToken), 401);
  const connection = await f.client(grant.accessToken).connect();
  t.after(() => connection.close());
  const result = await connection.call<PersonSessionRevokeResult>(Methods.AUTH_SESSION_REVOKE, {
    sessionId: grant.session.id,
  });
  assert.ok(result.session.revokedAt);
  assert.equal(await httpStatus(f.http, grant.accessToken), 401);
});

test('production authentication poll expires an idle socket without requests or store writes', async (t) => {
  const f = await rpcFixture(t);
  const grant = await f.client().call<PersonSessionGrant>(Methods.AUTH_SESSION_EXCHANGE, {
    credential: f.credential.secret,
    ...f.device,
  });
  const connection = await f.client(grant.accessToken).connect();
  t.after(() => connection.close());
  const before = readFileSync(f.runtime.path, 'utf8');
  const stop = startCredentialFreshnessPolling(f.authRuntime);
  t.after(stop);
  f.clock.now += 3_600_000;
  let deadline: ReturnType<typeof setTimeout> | undefined;
  try {
    await new Promise<void>((resolve, reject) => {
      connection.onClose(resolve);
      deadline = setTimeout(
        () => reject(new Error('Idle access remained open after its expiry poll')),
        3000,
      );
    });
  } finally {
    clearTimeout(deadline);
  }
  assert.equal(readFileSync(f.runtime.path, 'utf8'), before);
});

test('person pairing never issues a long-lived device credential and its code is one-use', async (t) => {
  const f = await rpcFixture(t);
  const adminCredential = f.adminCredential;
  const code = await f
    .client(adminCredential.secret)
    .call<PairingCreateResult>(Methods.PAIRING_CREATE, {
      gatewayUrl: f.url,
      authority: { kind: 'existing-principal', principalId: f.person.id },
    });
  const count = f.runtime.snapshot().credentials.length;
  await assert.rejects(
    () => f.client().call(Methods.PAIRING_EXCHANGE, { code: code.code }),
    rpcCode('AUTH_PERSON_SESSION_REQUIRED'),
  );
  const grant = await f
    .client()
    .call<PersonSessionGrant>(Methods.AUTH_SESSION_EXCHANGE, { code: code.code, ...f.device });
  assert.equal(grant.session.principalId, f.person.id);
  assert.equal(f.runtime.snapshot().credentials.length, count);
  await assert.rejects(
    () => f.client().call(Methods.AUTH_SESSION_EXCHANGE, { code: code.code, ...f.device }),
    rpcCode('PAIRING_FAILED'),
  );
  assert.equal(
    (
      await f.client(adminCredential.secret).call<GatewayAuthConnectResult>(Methods.AUTH_CONNECT, {
        clientKind: 'ui',
        token: adminCredential.secret,
      })
    ).principal?.subjectKind,
    'service',
  );
});

test('the CLI refreshes its selected profile, authenticates its TUI, and clears only confirmed ended authority', async (t) => {
  const f = await rpcFixture(t);
  const grant = await f.client().call<PersonSessionGrant>(Methods.AUTH_SESSION_EXCHANGE, {
    credential: f.credential.secret,
    ...f.device,
  });
  const path = profilesPath();
  t.after(() => rmSync(path, { force: true }));
  saveProfiles(
    {
      active: 'person',
      gateways: {
        person: {
          url: f.url,
          authMode: 'token',
          personSession: { session: grant.session, refreshToken: grant.refreshToken },
        },
        automation: {
          url: 'ws://unrelated.invalid',
          authMode: 'token',
          secret: 'retained-service-secret',
        },
      },
    },
    path,
  );
  const target = resolveGatewayTarget({ gateway: 'person' });
  const client = new GatewayClient({
    url: target.url,
    timeout: 2500,
    credential: target.credential,
  });
  const devices = await client.call<PersonSessionListResult>(Methods.AUTH_SESSION_LIST);
  assert.equal(devices.sessions[0]?.id, grant.session.id);
  const stored = readFileSync(path, 'utf8');
  assert.ok(!stored.includes('fsa_'));
  assert.ok(!stored.includes(f.credential.secret));
  assert.equal(loadProfiles(path).gateways.person.personSession?.refreshToken, grant.refreshToken);
  const connection = await client.connect();
  try {
    const devices = await connection.call<PersonSessionListResult>(Methods.AUTH_SESSION_LIST);
    assert.equal(devices.sessions[0]?.id, grant.session.id);
  } finally {
    connection.close();
  }
  f.writer.revokePersonSession(authority(grant), grant.session.id);
  await assert.rejects(client.call(Methods.AUTH_SESSION_LIST), PersonSessionEndedError);
  const after = loadProfiles(path);
  assert.equal(after.gateways.person.personSession, undefined);
  assert.equal(after.gateways.automation.secret, 'retained-service-secret');
});

function authCommand(t: test.TestContext) {
  const output: unknown[] = [];
  t.mock.method(OutputContext.prototype, 'writeJson', (value: unknown) => {
    output.push(value);
  });
  t.mock.method(process, 'exit', (code?: number | string | null): never => {
    throw new Error(`Unexpected CLI exit ${code}`);
  });
  return {
    output,
    run: async (...args: string[]) => {
      const program = new Command().option('--json');
      program.exitOverride();
      registerAuthCommands(program);
      await program.parseAsync(['node', 'farmslot', '--json', ...args]);
    },
  };
}

test('the public CLI login persists only a person refresh token and nonsecret metadata', async (t) => {
  const f = await rpcFixture(t);
  const path = profilesPath();
  t.after(() => rmSync(path, { force: true }));
  saveProfiles({ active: 'person', gateways: { person: { url: f.url } } }, path);
  const command = authCommand(t);
  await command.run('login', 'person', '--token', f.credential.secret);
  const profile = loadProfiles(path).gateways.person;
  assert.ok(profile.personSession);
  assert.equal(profile.secret, undefined);
  const persisted = readFileSync(path, 'utf8');
  assert.ok(!persisted.includes(f.credential.secret));
  assert.ok(!persisted.includes('fsa_'));
  const rendered = JSON.stringify(command.output);
  assert.ok(!rendered.includes(profile.personSession.refreshToken));
  assert.ok(!rendered.includes(f.credential.secret));
});

test('the public CLI logout confirms revocation before removing its person refresh token', async (t) => {
  const f = await rpcFixture(t);
  const grant = await f.grant();
  const path = profilesPath();
  t.after(() => rmSync(path, { force: true }));
  saveProfiles(
    {
      active: 'person',
      gateways: {
        person: {
          url: f.url,
          authMode: 'token',
          personSession: { session: grant.session, refreshToken: grant.refreshToken },
        },
      },
    },
    path,
  );
  const command = authCommand(t);
  await command.run('logout', 'person', '--yes');
  assert.equal(loadProfiles(path).gateways.person.personSession, undefined);
  await assert.rejects(
    f.client().call(Methods.AUTH_SESSION_REFRESH, { refreshToken: grant.refreshToken }),
    rpcCode('AUTH_SESSION_ENDED'),
  );
});

test('CLI access-token input cannot replace or overwrite a saved service credential', async (t) => {
  const f = await rpcFixture(t);
  const grant = await f.grant();
  const path = profilesPath();
  t.after(() => rmSync(path, { force: true }));
  saveProfiles(
    {
      active: 'selected',
      gateways: { selected: { url: f.url, authMode: 'token', secret: f.adminCredential.secret } },
    },
    path,
  );
  const before = readFileSync(path, 'utf8');
  const command = authCommand(t);
  await assert.rejects(
    command.run('login', 'selected', '--token', grant.accessToken),
    /Unexpected CLI exit/,
  );
  assert.equal(readFileSync(path, 'utf8'), before);

  // Likewise, when the profile already holds a refreshable person device session, a raw access
  // token must never replace it with a short-lived secret.
  saveProfiles(
    {
      active: 'selected',
      gateways: {
        selected: {
          url: f.url,
          authMode: 'token',
          personSession: { session: grant.session, refreshToken: grant.refreshToken },
        },
      },
    },
    path,
  );
  const beforeSession = readFileSync(path, 'utf8');
  await assert.rejects(
    command.run('login', 'selected', '--token', grant.accessToken),
    /Unexpected CLI exit/,
  );
  assert.equal(readFileSync(path, 'utf8'), beforeSession);
});

test('CLI refusal does not classify or delete an opaque legacy service profile', async (t) => {
  const f = await rpcFixture(t);
  const path = profilesPath();
  t.after(() => rmSync(path, { force: true }));
  saveProfiles(
    {
      active: 'selected',
      gateways: { selected: { url: f.url, authMode: 'token', secret: 'unverified-legacy-value' } },
    },
    path,
  );
  const before = readFileSync(path, 'utf8');
  const command = authCommand(t);
  await assert.rejects(command.run('login', 'selected'), /Unexpected CLI exit/);
  assert.equal(readFileSync(path, 'utf8'), before);
});

test('CLI classifies a stored person credential through the gateway and requires fresh sign-in', async (t) => {
  const f = await rpcFixture(t);
  const path = profilesPath();
  t.after(() => rmSync(path, { force: true }));
  saveProfiles(
    {
      active: 'selected',
      gateways: { selected: { url: f.url, authMode: 'token', secret: f.credential.secret } },
    },
    path,
  );
  const command = authCommand(t);
  await assert.rejects(command.run('login', 'selected'), /Unexpected CLI exit/);
  const after = loadProfiles(path).gateways.selected;
  assert.equal(after.secret, undefined);
  assert.equal(after.personSession, undefined);
  assert.equal(f.authRuntime.store.snapshot().personSessions.length, 0);
});

test('CLI person pairing consumes its invitation once and saves a refresh-only device session', async (t) => {
  const f = await rpcFixture(t);
  const path = profilesPath();
  t.after(() => rmSync(path, { force: true }));
  saveProfiles({ active: 'selected', gateways: { selected: { url: f.url } } }, path);
  const pairing = await f
    .client(f.adminCredential.secret)
    .call<PairingCreateResult>(Methods.PAIRING_CREATE, {
      gatewayUrl: f.url,
      authority: { kind: 'existing-principal', principalId: f.person.id },
    });
  const command = authCommand(t);
  await command.run('login', 'selected', '--code', pairing.code);
  const after = loadProfiles(path).gateways.selected;
  assert.ok(after.personSession);
  assert.equal(after.secret, undefined);
  await assert.rejects(
    f.client().call(Methods.AUTH_SESSION_EXCHANGE, { code: pairing.code, ...f.device }),
    rpcCode('PAIRING_FAILED'),
  );
});

test('first local startup persists one device and renews it through the production gateway', async (t) => {
  const { ensureLocalCredential } = await import('../../../../packages/cli/src/commands/up.js');
  const { probeGatewayAuth } = await import('../../../../packages/cli/src/gateway-auth.js');
  const home = mkdtempSync(join(tmpdir(), 'local-start-session-'));
  const previousHome = process.env.FARMSLOT_HOME;
  const input = Object.getOwnPropertyDescriptor(process.stdin, 'isTTY');
  const output = Object.getOwnPropertyDescriptor(process.stdout, 'isTTY');
  t.after(() => {
    if (previousHome === undefined) delete process.env.FARMSLOT_HOME;
    else process.env.FARMSLOT_HOME = previousHome;
    if (input) Object.defineProperty(process.stdin, 'isTTY', input);
    else Reflect.deleteProperty(process.stdin, 'isTTY');
    if (output) Object.defineProperty(process.stdout, 'isTTY', output);
    else Reflect.deleteProperty(process.stdout, 'isTTY');
  });
  process.env.FARMSLOT_HOME = home;
  Object.defineProperty(process.stdin, 'isTTY', { configurable: true, value: true });
  Object.defineProperty(process.stdout, 'isTTY', { configurable: true, value: true });
  const initial = await ensureLocalCredential(8801, async () => 'local owner password');
  assert.ok(initial.personSession);
  const runtime = createGatewayAuthRuntime({ FARMSLOT_HOME: home });
  initializeGatewayIdentity(runtime, { host: '127.0.0.1' });
  const server = await startSessionRpcServer(t, runtime, () =>
    rmSync(home, { recursive: true, force: true }),
  );
  const profile = loadProfiles();
  const port = Number(new URL(server.url).port);
  profile.gateways.local.url = 'ws://localhost:' + port;
  saveProfiles(profile);
  const restored = await ensureLocalCredential(port, async () => {
    throw new Error('a configured home must not ask for the password again');
  });
  assert.equal(restored.personSession?.session.id, initial.personSession.session.id);
  assert.equal(
    (await probeGatewayAuth(profile.gateways.local.url, restored)).state,
    'authenticated',
  );
  const persisted = loadProfiles().gateways.local;
  assert.equal(persisted.secret, undefined);
  assert.equal(persisted.personSession?.session.id, initial.personSession.session.id);
  assert.equal(runtime.store.snapshot().personSessions.length, 1);
  assert.ok(!readFileSync(profilesPath(), 'utf8').includes('fsa_'));
});

test('revoked local sign-in preserves the owned gateway and pid for pairing again', async (t) => {
  const { cleanupFailedGatewayStartup, verifyTokenAuth } =
    await import('../../../../packages/cli/src/commands/up.js');
  const f = await rpcFixture(t, true);
  f.writer.grantRole(f.person.id, 'admin', { kind: 'global' });
  const local = await f.grant();
  const browser = await f.grant();
  saveProfiles({
    gateways: {
      local: {
        url: f.url,
        authMode: 'token',
        personSession: { session: local.session, refreshToken: local.refreshToken },
      },
    },
  });
  const target = resolveGatewayTarget({ gateway: 'local' });
  assert.ok(target.credential);
  const pidPath = join(privateFarm, 'home', 'gateway.pid');
  writeFileSync(pidPath, '47123\n');
  t.after(() => {
    rmSync(pidPath, { force: true });
    rmSync(profilesPath(), { force: true });
  });
  await f.client(browser.accessToken).call(Methods.AUTH_SESSION_REVOKE, {
    sessionId: local.session.id,
  });
  const kill = t.mock.method(process, 'kill', () => {
    throw new Error('Ended sign-in must not signal the healthy gateway');
  });
  let failure: unknown;
  try {
    await verifyTokenAuth(Number(new URL(f.url).port), target.credential, new OutputContext(true));
  } catch (error) {
    failure = error;
    await cleanupFailedGatewayStartup(47123, error);
  }
  assert.ok(hasAuthErrorCode(failure, 'AUTH_SESSION_ENDED'));
  assert.ok(failure instanceof Error);
  assert.match(failure.message, /farmslot login local --code <code from a signed-in/);
  assert.equal(kill.mock.callCount(), 0);
  assert.equal(readFileSync(pidPath, 'utf8'), '47123\n');
  assert.equal(loadProfiles().gateways.local.personSession, undefined);
  const invitation = await f
    .client(browser.accessToken)
    .call<PairingCreateResult>(Methods.PAIRING_CREATE, {
      gatewayUrl: f.url,
      authority: { kind: 'existing-principal', principalId: f.person.id },
    });
  await authCommand(t).run('login', 'local', '--code', invitation.code);
  assert.ok(loadProfiles().gateways.local.personSession);
});

test('online activation exchanges its one-time owner credential before saving a CLI profile', async (t) => {
  const { persistOwnerCredential } =
    await import('../../../../packages/cli/src/commands/credential.js');
  const { ensureLocalCredential } = await import('../../../../packages/cli/src/commands/up.js');
  const { probeGatewayAuth } = await import('../../../../packages/cli/src/gateway-auth.js');
  const home = mkdtempSync(join(tmpdir(), 'activation-device-session-'));
  const previousHome = process.env.FARMSLOT_HOME;
  t.after(() => {
    if (previousHome === undefined) delete process.env.FARMSLOT_HOME;
    else process.env.FARMSLOT_HOME = previousHome;
  });
  process.env.FARMSLOT_HOME = home;
  const runtime = createGatewayAuthRuntime({
    FARMSLOT_HOME: home,
    FARMSLOT_GATEWAY_AUTH_MODE: 'none',
  });
  initializeGatewayIdentity(runtime, { host: '127.0.0.1' });
  const server = await startSessionRpcServer(t, runtime, () =>
    rmSync(home, { recursive: true, force: true }),
  );
  const client = new GatewayClient({ url: server.url, timeout: 2500, credential: null });
  const created = await client.call<import('@farmslot/protocol').PrincipalCreateResult>(
    Methods.PRINCIPAL_CREATE,
    { subject: { type: 'service', displayName: 'Bootstrap target' }, roles: [] },
  );
  const issue = await client.call<import('@farmslot/protocol').CredentialIssueResult>(
    Methods.CREDENTIAL_ISSUE,
    { principalId: created.principal.id, displayName: 'Bootstrap service' },
  );
  assert.equal(issue.activationLatched, true);
  assert.ok(issue.adminGrant);
  const port = Number(new URL(server.url).port);
  const url = 'ws://localhost:' + port;
  saveProfiles({
    active: 'remote',
    gateways: {
      remote: { url: 'wss://remote.invalid/ws', authMode: 'token', secret: 'retained-service' },
    },
  });
  await persistOwnerCredential(url, 'local', issue.adminGrant.secret);
  const profiles = loadProfiles();
  assert.equal(profiles.active, 'remote');
  assert.equal(profiles.gateways.remote.secret, 'retained-service');
  assert.ok(profiles.gateways.local.personSession);
  const raw = readFileSync(profilesPath(), 'utf8');
  assert.ok(!raw.includes(issue.adminGrant.secret) && !raw.includes('fsa_'));
  assert.equal(
    (await probeGatewayAuth(url, await ensureLocalCredential(port))).state,
    'authenticated',
  );
  assert.equal(runtime.store.snapshot().personSessions.length, 1);
});

test('sign-in, refresh and token checks derive scrypt outside the caller turn', async (t) => {
  const f = fixture(t);
  const { PrincipalResolver } = await import('./principal-resolver.js');
  const resolver = new PrincipalResolver(f.runtime, {
    bindIsLoopbackOnly: false,
    trustProxyHeaders: false,
    machine: 'test',
  });
  // A derivation in the caller's turn is scryptSync; one on the libuv pool is the callback form.
  // Both still derive (calls pass through); the spies only count them. Named imports of the
  // built-in see the spies once its ESM exports are synced.
  const inTurn = t.mock.method(crypto, 'scryptSync');
  const pooled = t.mock.method(crypto, 'scrypt');
  syncBuiltinESMExports();
  t.after(() => {
    inTurn.mock.restore();
    pooled.mock.restore();
    syncBuiltinESMExports();
  });
  const grant = await f.grant();
  const refreshed = await f.writer.refreshPersonSession(grant.refreshToken);
  const checked = await resolver.resolveSecret(refreshed.accessToken, 'token');
  assert.equal(checked.ok, true);
  assert.equal(inTurn.mock.callCount(), 0, 'no scrypt ran in a caller turn');
  // Sign-in verifies one secret and issues two, refresh verifies one and issues one, and the
  // token check verifies one.
  assert.equal(pooled.mock.callCount(), 6);
});

test('concurrent sign-ins and refreshes count against the limit while they verify', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'person-session-limit-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const { GatewayAuthRateLimiter } = await import('./auth.js');
  const { GatewayMethodError } = await import('../core/method-error.js');
  const { routePersonSessionMethod } = await import('./person-sessions.js');
  const runtime = {
    ...createGatewayAuthRuntime({ FARMSLOT_HOME: home }),
    limiter: new GatewayAuthRateLimiter(1, 60_000),
  };
  const attempt = (method: string, params: Record<string, string>) =>
    routePersonSessionMethod(method, params, runtime, { authenticated: false }, '9.9.9.9', true);
  const device = { deviceName: 'Test device', deviceKind: 'cli' };
  const outcomes = await Promise.allSettled([
    attempt(Methods.AUTH_SESSION_EXCHANGE, { credential: 'invalid', ...device }),
    attempt(Methods.AUTH_SESSION_EXCHANGE, { credential: 'invalid', ...device }),
    attempt(Methods.AUTH_SESSION_REFRESH, { refreshToken: 'invalid' }),
  ]);
  assert.deepEqual(
    outcomes.map((outcome) =>
      outcome.status === 'rejected' && outcome.reason instanceof GatewayMethodError
        ? outcome.reason.code
        : outcome.status,
    ),
    ['AUTH_FAILED', 'AUTH_RATE_LIMITED', 'AUTH_RATE_LIMITED'],
  );
});

test('password sign-in issues the sole owner a device session, refuses a wrong password and hints without names', async (t) => {
  const f = await rpcFixture(t);
  f.writer.setPersonPassword(f.person.id, 'correct horse battery');
  await assert.rejects(
    () => f.client().call(Methods.AUTH_CONNECT, { clientKind: 'ui' }),
    (error: unknown) =>
      error instanceof GatewayRpcError &&
      JSON.stringify(error.details) ===
        JSON.stringify({
          signIn: { passwordEnabled: true, passwordRequiresUsername: false, pairingEnabled: true },
        }),
  );
  await assert.rejects(
    () =>
      f.client().call(Methods.AUTH_SESSION_EXCHANGE, { password: 'wrong password!', ...f.device }),
    rpcCode('AUTH_FAILED'),
  );
  await assert.rejects(
    () =>
      f.client().call(Methods.AUTH_SESSION_EXCHANGE, {
        password: ' correct horse battery',
        ...f.device,
      }),
    rpcCode('AUTH_FAILED'),
  );
  const grant = await f.client().call<PersonSessionGrant>(Methods.AUTH_SESSION_EXCHANGE, {
    password: 'correct horse battery',
    ...f.device,
  });
  assert.equal(grant.session.principalId, f.person.id);
  const connection = await f.client(grant.accessToken).connect();
  t.after(() => connection.close());
  const devices = await connection.call<PersonSessionListResult>(Methods.AUTH_SESSION_LIST);
  assert.deepEqual(
    devices.sessions.map((session) => session.id),
    [grant.session.id],
  );
  const refreshed = await f
    .client()
    .call<PersonSessionGrant>(Methods.AUTH_SESSION_REFRESH, { refreshToken: grant.refreshToken });
  assert.notEqual(refreshed.accessToken, grant.accessToken);
  assert.ok(!readFileSync(f.runtime.path, 'utf8').includes('correct horse battery'));
});

test('password sign-in needs a username when several people have one and keeps each identity', async (t) => {
  const f = await rpcFixture(t);
  const second = f.writer.createPrincipal({ type: 'person', displayName: 'Second' }, [
    { role: 'operator', scope: { kind: 'global' } },
  ]);
  f.writer.setPersonPassword(f.person.id, 'first person password');
  f.writer.setPersonPassword(second.id, 'second person password');
  await assert.rejects(
    () => f.client().call(Methods.AUTH_CONNECT, { clientKind: 'ui' }),
    (error: unknown) =>
      error instanceof GatewayRpcError &&
      (error.details as { signIn?: { passwordRequiresUsername?: boolean } }).signIn
        ?.passwordRequiresUsername === true,
  );
  await assert.rejects(
    () =>
      f
        .client()
        .call(Methods.AUTH_SESSION_EXCHANGE, { password: 'second person password', ...f.device }),
    rpcCode('PRINCIPAL_REQUIRED'),
  );
  await assert.rejects(
    () =>
      f.client().call(Methods.AUTH_SESSION_EXCHANGE, {
        principalId: f.person.id,
        password: 'second person password',
        ...f.device,
      }),
    rpcCode('AUTH_FAILED'),
  );
  await assert.rejects(
    () =>
      f.client().call(Methods.AUTH_SESSION_EXCHANGE, {
        principalId: 'nobody',
        password: 'second person password',
        ...f.device,
      }),
    rpcCode('AUTH_FAILED'),
  );
  const grant = await f.client().call<PersonSessionGrant>(Methods.AUTH_SESSION_EXCHANGE, {
    principalId: second.id,
    password: 'second person password',
    ...f.device,
  });
  const verified = await f.client().call<GatewayAuthConnectResult>(Methods.AUTH_CONNECT, {
    clientKind: 'ui',
    token: grant.accessToken,
  });
  assert.equal(verified.principal?.id, second.id);
  assert.deepEqual(verified.principal?.roles, second.roles);
});

test('clearing a password stops password sign-in and leaves credential and pairing sign-in', async (t) => {
  const f = await rpcFixture(t);
  f.writer.setPersonPassword(f.person.id, 'soon cleared password');
  assert.equal(f.writer.clearPersonPassword(f.person.id), true);
  assert.equal(f.writer.clearPersonPassword(f.person.id), false);
  await assert.rejects(
    () =>
      f
        .client()
        .call(Methods.AUTH_SESSION_EXCHANGE, { password: 'soon cleared password', ...f.device }),
    rpcCode('AUTH_FAILED'),
  );
  const viaCredential = await f.client().call<PersonSessionGrant>(Methods.AUTH_SESSION_EXCHANGE, {
    credential: f.credential.secret,
    ...f.device,
  });
  assert.equal(viaCredential.session.principalId, f.person.id);
  const admin = await f.client(f.adminCredential.secret).connect();
  t.after(() => admin.close());
  const pairing = await admin.call<PairingCreateResult>(Methods.PAIRING_CREATE, {
    gatewayUrl: f.url,
    authority: { kind: 'existing-principal', principalId: f.person.id },
  });
  const viaPairing = await f
    .client()
    .call<PersonSessionGrant>(Methods.AUTH_SESSION_EXCHANGE, { code: pairing.code, ...f.device });
  assert.equal(viaPairing.session.principalId, f.person.id);
});

test('password sign-in shares the sign-in limit and rejects mixed or malformed proofs', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'person-password-limit-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const { GatewayAuthRateLimiter } = await import('./auth.js');
  const { GatewayMethodError } = await import('../core/method-error.js');
  const { routePersonSessionMethod } = await import('./person-sessions.js');
  const runtime = {
    ...createGatewayAuthRuntime({ FARMSLOT_HOME: home }),
    limiter: new GatewayAuthRateLimiter(3, 60_000),
  };
  const owner = runtime.writer.createPrincipal({ type: 'person', displayName: 'Owner' }, []);
  runtime.writer.setPersonPassword(owner.id, 'owner password here');
  const device = { deviceName: 'Test device', deviceKind: 'cli' };
  const attempt = (params: Record<string, string>, protectedTransport = true) =>
    routePersonSessionMethod(
      Methods.AUTH_SESSION_EXCHANGE,
      { ...device, ...params },
      runtime,
      { authenticated: false },
      '9.9.9.9',
      protectedTransport,
    ).then(
      () => 'ok',
      (error: unknown) => (error instanceof GatewayMethodError ? error.code : String(error)),
    );
  assert.equal(
    await attempt({ password: 'owner password here', credential: 'fs_x' }),
    'INVALID_PARAMS',
  );
  assert.equal(await attempt({ code: 'x', principalId: owner.id }), 'INVALID_PARAMS');
  assert.equal(
    await attempt({ password: 'owner password here' }, false),
    'AUTH_TRANSPORT_INSECURE',
  );
  assert.equal(await attempt({ password: 'owner password here' }), 'AUTH_RATE_LIMITED');
});

test('a password counts as protected only over TLS, loopback or a trusted https proxy', async () => {
  const { IncomingMessage } = await import('node:http');
  const { Socket } = await import('node:net');
  const { TLSSocket } = await import('node:tls');
  const { requestProtectsPassword } = await import('./auth.js');
  const peer = (address: string) => {
    const socket = new Socket();
    Object.defineProperty(socket, 'remoteAddress', { value: address });
    return new IncomingMessage(socket);
  };
  assert.equal(requestProtectsPassword(peer('127.0.0.1'), {}), true);
  assert.equal(requestProtectsPassword(peer('::ffff:127.0.0.1'), {}), true);
  // A Tailscale-shaped peer address does not prove the tunnel.
  assert.equal(requestProtectsPassword(peer('100.113.11.11'), {}), false);
  assert.equal(requestProtectsPassword(peer('fd7a:115c:a1e0::1'), {}), false);
  assert.equal(requestProtectsPassword(peer('192.168.128.61'), {}), false);
  assert.equal(requestProtectsPassword(peer('100.128.0.1'), {}), false);
  assert.equal(requestProtectsPassword(new IncomingMessage(new TLSSocket(new Socket())), {}), true);
  const proxied = peer('127.0.0.1');
  const trust = { FARMSLOT_GATEWAY_TRUST_PROXY_HEADERS: '1' };
  assert.equal(requestProtectsPassword(proxied, trust), false);
  proxied.headers['x-forwarded-proto'] = 'https';
  assert.equal(requestProtectsPassword(proxied, trust), true);
  proxied.headers['x-forwarded-proto'] = 'https, http';
  assert.equal(requestProtectsPassword(proxied, trust), false);
  const ipv6LoopbackProxied = peer('::ffff:127.0.0.1');
  ipv6LoopbackProxied.headers['x-forwarded-proto'] = 'wss';
  assert.equal(requestProtectsPassword(ipv6LoopbackProxied, trust), true);
  // Direct loopback without forwarding metadata is protected, but loopback carrying proxy
  // forwarding headers while trustProxyHeaders is disabled must fail closed because the
  // client-to-proxy hop may be plaintext HTTP.
  for (const [header, value] of [
    ['x-forwarded-for', '203.0.113.10'],
    ['x-forwarded-proto', 'http'],
    ['x-forwarded-proto', 'https'],
    ['forwarded', 'for=203.0.113.10;proto=http'],
    ['x-real-ip', '203.0.113.10'],
    ['via', '1.1 reverse-proxy'],
  ] as const) {
    const untrustedForwarded = peer('127.0.0.1');
    untrustedForwarded.headers[header] = value;
    assert.equal(
      requestProtectsPassword(untrustedForwarded, {}),
      false,
      `untrusted loopback request carrying ${header}: ${value} must not bypass password TLS check`,
    );
  }
  // Direct non-loopback connections must fail closed even when spoofing X-Forwarded-Proto: https.
  for (const remote of ['192.168.128.61', '10.0.0.5', '100.113.11.11', '203.0.113.9']) {
    const spoofed = peer(remote);
    spoofed.headers['x-forwarded-proto'] = 'https';
    assert.equal(
      requestProtectsPassword(spoofed, trust),
      false,
      `direct remote peer ${remote} must not bypass password TLS check via X-Forwarded-Proto`,
    );
  }
});

test('proxy-header trust refuses direct ws://localhost password exchange with wss:// proxy guidance', async (t) => {
  const { IncomingMessage } = await import('node:http');
  const { Socket } = await import('node:net');
  const { requestProtectsPassword } = await import('./auth.js');
  const { GatewayMethodError } = await import('../core/method-error.js');
  const { routePersonSessionMethod } = await import('./person-sessions.js');
  const home = mkdtempSync(join(tmpdir(), 'person-password-proxy-guidance-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const env = { FARMSLOT_HOME: home, FARMSLOT_GATEWAY_TRUST_PROXY_HEADERS: '1' };
  const runtime = createGatewayAuthRuntime(env);
  runtime.writer.createPrincipal(
    { type: 'person', displayName: 'Owner' },
    [{ role: 'admin', scope: { kind: 'global' } }],
    'owner',
  );
  runtime.writer.setPersonPassword('owner', 'owner password here');

  const socket = new Socket();
  Object.defineProperty(socket, 'remoteAddress', { value: '127.0.0.1' });
  const directLoopback = new IncomingMessage(socket);
  assert.equal(requestProtectsPassword(directLoopback, env), false);

  await assert.rejects(
    routePersonSessionMethod(
      Methods.AUTH_SESSION_EXCHANGE,
      {
        password: 'owner password here',
        deviceName: 'Local CLI',
        deviceKind: 'cli',
      },
      runtime,
      { authenticated: false },
      '127.0.0.1',
      requestProtectsPassword(directLoopback, env),
    ),
    (error: unknown) =>
      error instanceof GatewayMethodError &&
      error.code === 'AUTH_TRANSPORT_INSECURE' &&
      error.message.includes('FARMSLOT_GATEWAY_TRUST_PROXY_HEADERS=1') &&
      error.message.includes('wss://'),
  );
});

test('successful token or refresh auth never resets the password failure budget', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'person-password-budget-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const { authenticateGatewayClient, GatewayAuthRateLimiter } = await import('./auth.js');
  const { GatewayMethodError } = await import('../core/method-error.js');
  const { routePersonSessionMethod } = await import('./person-sessions.js');
  const runtime = {
    ...createGatewayAuthRuntime({ FARMSLOT_HOME: home }),
    limiter: new GatewayAuthRateLimiter(2, 60_000),
  };
  const target = runtime.writer.createPrincipal({ type: 'person', displayName: 'Admin' }, [
    { role: 'admin', scope: { kind: 'global' } },
  ]);
  const lowPriv = runtime.writer.createPrincipal({ type: 'person', displayName: 'Viewer' }, [
    { role: 'operator', scope: { kind: 'global' } },
  ]);
  const lowPrivCred = runtime.writer.issueCredential(lowPriv.id, 'viewer-cred');
  const service = runtime.writer.createPrincipal({ type: 'service', displayName: 'Svc' }, [
    { role: 'operator', scope: { kind: 'global' } },
  ]);
  const serviceCred = runtime.writer.issueCredential(service.id, 'svc-cred');
  runtime.writer.setPersonPassword(target.id, 'target admin password');
  runtime.writer.setPersonPassword(lowPriv.id, 'viewer valid password');
  const device = { deviceName: 'Team host', deviceKind: 'cli' };
  const clientIp = '198.51.100.7';
  const exchange = (params: Record<string, string>) =>
    routePersonSessionMethod(
      Methods.AUTH_SESSION_EXCHANGE,
      { ...device, ...params },
      runtime,
      { authenticated: false },
      clientIp,
      true,
    );
  // Seed a valid low-privilege person session for refresh traffic.
  const lowPrivGrant = (await exchange({ credential: lowPrivCred.secret })) as PersonSessionGrant;

  // Fail one password attempt against Admin (1 of 2 budget used).
  await assert.rejects(
    () => exchange({ principalId: target.id, password: 'wrong guess one!!' }),
    (error: unknown) => error instanceof GatewayMethodError && error.code === 'AUTH_FAILED',
  );

  // Successful auth.connect (service token), auth.session.refresh, and even a valid password login
  // for the low-privilege account must NOT clear the password failure budget.
  const connectResult = await authenticateGatewayClient({
    runtime,
    connectParams: { clientKind: 'ui', token: serviceCred.secret },
    clientIp,
  });
  assert.equal(connectResult.ok, true);
  const refreshed = (await routePersonSessionMethod(
    Methods.AUTH_SESSION_REFRESH,
    { refreshToken: lowPrivGrant.refreshToken },
    runtime,
    { authenticated: false },
    clientIp,
    true,
  )) as PersonSessionGrant;
  assert.ok(refreshed.accessToken);
  const lowPrivPasswordGrant = (await exchange({
    principalId: lowPriv.id,
    password: 'viewer valid password',
  })) as PersonSessionGrant;
  assert.equal(lowPrivPasswordGrant.session.principalId, lowPriv.id);

  // Second wrong password attempt fills the remaining budget (2 of 2).
  await assert.rejects(
    () => exchange({ principalId: target.id, password: 'wrong guess two!!' }),
    (error: unknown) => error instanceof GatewayMethodError && error.code === 'AUTH_FAILED',
  );
  // Third attempt is rate-limited even after another valid auth.connect and refresh.
  assert.equal(
    (
      await authenticateGatewayClient({
        runtime,
        connectParams: { clientKind: 'ui', token: serviceCred.secret },
        clientIp,
      })
    ).ok,
    true,
  );
  await routePersonSessionMethod(
    Methods.AUTH_SESSION_REFRESH,
    { refreshToken: refreshed.refreshToken },
    runtime,
    { authenticated: false },
    clientIp,
    true,
  );
  await assert.rejects(
    () => exchange({ principalId: target.id, password: 'target admin password' }),
    (error: unknown) => error instanceof GatewayMethodError && error.code === 'AUTH_RATE_LIMITED',
  );
});

test('direct TLS and non-loopback password attempts ignore X-Forwarded-For and key rate limits by socket peer', async (t) => {
  const { IncomingMessage } = await import('node:http');
  const { Socket } = await import('node:net');
  const { TLSSocket } = await import('node:tls');
  const { GatewayAuthRateLimiter, requestProtectsPassword, resolveRequestIp } =
    await import('./auth.js');
  const { GatewayMethodError } = await import('../core/method-error.js');
  const { routePersonSessionMethod } = await import('./person-sessions.js');
  const trust = { FARMSLOT_GATEWAY_TRUST_PROXY_HEADERS: '1' };

  const tlsRequest = (remoteAddress: string, forwardedFor: string) => {
    const tlsSocket = new TLSSocket(new Socket());
    Object.defineProperty(tlsSocket, 'remoteAddress', { value: remoteAddress });
    const req = new IncomingMessage(tlsSocket);
    req.headers['x-forwarded-for'] = forwardedFor;
    return req;
  };
  const plainRequest = (remoteAddress: string, forwardedFor: string) => {
    const socket = new Socket();
    Object.defineProperty(socket, 'remoteAddress', { value: remoteAddress });
    const req = new IncomingMessage(socket);
    req.headers['x-forwarded-for'] = forwardedFor;
    req.headers['x-forwarded-proto'] = 'https';
    return req;
  };

  // Direct TLS connections must never trust X-Forwarded-For even when trustProxy is enabled.
  assert.equal(
    resolveRequestIp(tlsRequest('198.51.100.42', '203.0.113.1'), trust),
    '198.51.100.42',
  );
  assert.equal(resolveRequestIp(tlsRequest('127.0.0.1', '203.0.113.2'), trust), '127.0.0.1');
  // Direct non-loopback plaintext peers must also ignore X-Forwarded-For.
  assert.equal(
    resolveRequestIp(plainRequest('192.168.128.61', '203.0.113.3'), trust),
    '192.168.128.61',
  );
  // Plaintext loopback reverse proxy peer IS trusted.
  assert.equal(resolveRequestIp(plainRequest('127.0.0.1', '203.0.113.4'), trust), '203.0.113.4');

  // Rotating X-Forwarded-For on direct TLS cannot evade the password attempt limit.
  const home = mkdtempSync(join(tmpdir(), 'person-password-direct-tls-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const runtime = {
    ...createGatewayAuthRuntime({ FARMSLOT_HOME: home, ...trust }),
    limiter: new GatewayAuthRateLimiter(2, 60_000),
  };
  const owner = runtime.writer.createPrincipal({ type: 'person', displayName: 'Owner' }, []);
  runtime.writer.setPersonPassword(owner.id, 'owner valid password');
  const device = { deviceName: 'Direct TLS', deviceKind: 'cli' };
  const attempt = (spoofedXff: string, password: string) => {
    const req = tlsRequest('198.51.100.42', spoofedXff);
    return routePersonSessionMethod(
      Methods.AUTH_SESSION_EXCHANGE,
      { ...device, password },
      runtime,
      { authenticated: false },
      resolveRequestIp(req, runtime.store.env),
      requestProtectsPassword(req, runtime.store.env),
    );
  };
  await assert.rejects(
    () => attempt('203.0.113.10', 'wrong password 1'),
    (error: unknown) => error instanceof GatewayMethodError && error.code === 'AUTH_FAILED',
  );
  await assert.rejects(
    () => attempt('203.0.113.11', 'wrong password 2'),
    (error: unknown) => error instanceof GatewayMethodError && error.code === 'AUTH_FAILED',
  );
  await assert.rejects(
    () => attempt('203.0.113.12', 'owner valid password'),
    (error: unknown) => error instanceof GatewayMethodError && error.code === 'AUTH_RATE_LIMITED',
  );
});

test('password rate limiting behind a trusted loopback proxy keys by the rightmost proxy-appended IP', async (t) => {
  const { IncomingMessage } = await import('node:http');
  const { Socket } = await import('node:net');
  const { GatewayAuthRateLimiter, requestProtectsPassword, resolveRequestIp } =
    await import('./auth.js');
  const { GatewayMethodError } = await import('../core/method-error.js');
  const { routePersonSessionMethod } = await import('./person-sessions.js');
  const trust = { FARMSLOT_GATEWAY_TRUST_PROXY_HEADERS: '1' };

  const proxiedRequest = (forwardedFor: string | string[]) => {
    const socket = new Socket();
    Object.defineProperty(socket, 'remoteAddress', { value: '127.0.0.1' });
    const req = new IncomingMessage(socket);
    req.headers['x-forwarded-for'] = forwardedFor;
    req.headers['x-forwarded-proto'] = 'https';
    return req;
  };

  assert.equal(
    resolveRequestIp(proxiedRequest('198.51.100.1, 203.0.113.55'), trust),
    '203.0.113.55',
  );
  assert.equal(
    resolveRequestIp(proxiedRequest(['198.51.100.1', '203.0.113.55']), trust),
    '203.0.113.55',
  );
  assert.equal(resolveRequestIp(proxiedRequest('198.51.100.1, bogus-hop'), trust), '127.0.0.1');

  const home = mkdtempSync(join(tmpdir(), 'person-password-proxy-xff-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const runtime = {
    ...createGatewayAuthRuntime({ FARMSLOT_HOME: home, ...trust }),
    limiter: new GatewayAuthRateLimiter(2, 60_000),
  };
  const owner = runtime.writer.createPrincipal({ type: 'person', displayName: 'Owner' }, []);
  runtime.writer.setPersonPassword(owner.id, 'owner valid password');
  const device = { deviceName: 'Proxied CLI', deviceKind: 'cli' };
  const attempt = (spoofedPrefix: string, password: string) => {
    const req = proxiedRequest(`${spoofedPrefix}, 203.0.113.55`);
    return routePersonSessionMethod(
      Methods.AUTH_SESSION_EXCHANGE,
      { ...device, password },
      runtime,
      { authenticated: false },
      resolveRequestIp(req, runtime.store.env),
      requestProtectsPassword(req, runtime.store.env),
    );
  };

  await assert.rejects(
    () => attempt('198.51.100.1', 'wrong password 1'),
    (error: unknown) => error instanceof GatewayMethodError && error.code === 'AUTH_FAILED',
  );
  await assert.rejects(
    () => attempt('198.51.100.2', 'wrong password 2'),
    (error: unknown) => error instanceof GatewayMethodError && error.code === 'AUTH_FAILED',
  );
  // Spoofing a fresh leftmost X-Forwarded-For entry cannot bypass the proxy-verified client bucket.
  await assert.rejects(
    () => attempt('198.51.100.3', 'owner valid password'),
    (error: unknown) => error instanceof GatewayMethodError && error.code === 'AUTH_RATE_LIMITED',
  );
});

test('password attempts are rate-limited on loopback while token traffic keeps the loopback exemption', async (t) => {
  const { GatewayAuthRateLimiter } = await import('./auth.js');
  const { GatewayMethodError } = await import('../core/method-error.js');
  const { routePersonSessionMethod } = await import('./person-sessions.js');

  const home = mkdtempSync(join(tmpdir(), 'person-password-loopback-limit-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const runtime = {
    ...createGatewayAuthRuntime({ FARMSLOT_HOME: home }),
    limiter: new GatewayAuthRateLimiter(2, 60_000),
  };
  const owner = runtime.writer.createPrincipal({ type: 'person', displayName: 'Owner' }, []);
  runtime.writer.setPersonPassword(owner.id, 'owner valid password');
  const device = { deviceName: 'Local CLI', deviceKind: 'cli' };

  // Wrong passwords on default 127.0.0.1 loopback (no proxy headers) consume the password budget.
  await assert.rejects(
    () =>
      routePersonSessionMethod(
        Methods.AUTH_SESSION_EXCHANGE,
        { ...device, password: 'wrong password 1' },
        runtime,
        { authenticated: false },
        '127.0.0.1',
        true,
      ),
    (error: unknown) => error instanceof GatewayMethodError && error.code === 'AUTH_FAILED',
  );
  await assert.rejects(
    () =>
      routePersonSessionMethod(
        Methods.AUTH_SESSION_EXCHANGE,
        { ...device, password: 'wrong password 2' },
        runtime,
        { authenticated: false },
        '127.0.0.1',
        true,
      ),
    (error: unknown) => error instanceof GatewayMethodError && error.code === 'AUTH_FAILED',
  );
  await assert.rejects(
    () =>
      routePersonSessionMethod(
        Methods.AUTH_SESSION_EXCHANGE,
        { ...device, password: 'owner valid password' },
        runtime,
        { authenticated: false },
        '127.0.0.1',
        true,
      ),
    (error: unknown) => error instanceof GatewayMethodError && error.code === 'AUTH_RATE_LIMITED',
  );

  // Non-password credential exchange on loopback still preserves the loopback exemption.
  const issued = runtime.writer.issueCredential(owner.id, 'loopback-cred');
  const grant = await routePersonSessionMethod(
    Methods.AUTH_SESSION_EXCHANGE,
    { ...device, credential: issued.secret },
    runtime,
    { authenticated: false },
    '127.0.0.1',
    true,
  );
  assert.ok(grant && typeof grant === 'object' && 'accessToken' in grant);
});

test('real client password sign-in over a protected connection persists only a device session and reconnects without the password', async (t) => {
  const { PersonSessionClient } = await import('@farmslot/protocol');
  const f = await rpcFixture(t);
  const password = 'live client password proof';
  f.writer.setPersonPassword(f.person.id, password);

  // 1) Initial sign-in exchanges the password over the protected loopback WebSocket and stores
  // ONLY the refreshable person session (never the raw password or access token).
  const storageState: { raw: string | null } = { raw: null };
  const makeStorage = () => ({
    load: async () => (storageState.raw ? JSON.parse(storageState.raw) : null),
    save: async (value: unknown) => {
      storageState.raw = value === null ? null : JSON.stringify(value);
    },
  });
  const firstClient = new PersonSessionClient({
    storage: makeStorage(),
    request: (method, params, accessToken) => f.client(accessToken).call(method, params),
  });
  t.after(() => firstClient.dispose());
  const firstAccess = await firstClient.exchange({
    password,
    deviceName: 'Live Companion Proof',
    deviceKind: 'companion',
  });
  assert.ok(firstAccess.startsWith('fsa_'));
  assert.ok(storageState.raw);
  assert.equal(storageState.raw.includes(password), false);
  assert.equal(storageState.raw.includes('fsa_'), false);
  const firstAuth = await f.client().call<{
    ok: boolean;
    principal?: { id: string; subjectKind: string };
  }>(Methods.AUTH_CONNECT, { clientKind: 'companion', token: firstAccess });
  assert.equal(firstAuth.ok, true);
  assert.equal(firstAuth.principal?.id, f.person.id);
  assert.equal(firstAuth.principal?.subjectKind, 'person');
  const sessionId = firstClient.session?.id;
  assert.ok(sessionId);

  // 2) Cold reconnect: a brand-new client instance with only the persisted device session
  // refreshes an access token and runs an authorized RPC without ever seeing the password again.
  const reconnectedClient = new PersonSessionClient({
    storage: makeStorage(),
    request: (method, params, accessToken) => f.client(accessToken).call(method, params),
  });
  t.after(() => reconnectedClient.dispose());
  await reconnectedClient.restore();
  assert.equal(reconnectedClient.session?.id, sessionId);
  const renewedAccess = await reconnectedClient.accessToken(true);
  assert.ok(renewedAccess.startsWith('fsa_'));
  const devices = await reconnectedClient.list();
  assert.equal(devices.length, 1);
  assert.equal(devices[0]!.id, sessionId);
  assert.equal(devices[0]!.deviceKind, 'companion');
});

test('PRINCIPAL_REQUIRED username prompts do not consume the password rate-limit budget while wrong passwords still do', async (t) => {
  const f = await rpcFixture(t);
  const second = f.writer.createPrincipal({ type: 'person', displayName: 'Second' }, [
    { role: 'operator', scope: { kind: 'global' } },
  ]);
  f.writer.setPersonPassword(f.person.id, 'first owner password');
  f.writer.setPersonPassword(second.id, 'second user password');

  // Exceed the default rate-limit window (8 attempts) with username-less prompts:
  // none of them check a password, so all must return PRINCIPAL_REQUIRED and never AUTH_RATE_LIMITED.
  for (let i = 0; i < 12; i += 1) {
    await assert.rejects(
      () =>
        f.client().call(Methods.AUTH_SESSION_EXCHANGE, {
          password: 'first owner password',
          ...f.device,
        }),
      rpcCode('PRINCIPAL_REQUIRED'),
    );
  }

  // Actual wrong password attempts with a principal still count and exhaust the IP rate limit.
  for (let i = 0; i < 8; i += 1) {
    await assert.rejects(
      () =>
        f.client().call(Methods.AUTH_SESSION_EXCHANGE, {
          principalId: f.person.id,
          password: `wrong password attempt ${i}`,
          ...f.device,
        }),
      rpcCode('AUTH_FAILED'),
    );
  }
  await assert.rejects(
    () =>
      f.client().call(Methods.AUTH_SESSION_EXCHANGE, {
        principalId: f.person.id,
        password: 'first owner password',
        ...f.device,
      }),
    rpcCode('AUTH_RATE_LIMITED'),
  );
});

test('gateway bounds concurrent password verifications across clients and skips scrypt when no password is configured', async (t) => {
  const { createGatewayAuthRuntime } = await import('./auth.js');
  const { routePersonSessionMethod } = await import('./person-sessions.js');
  const dir = mkdtempSync(join(tmpdir(), 'farmslot-pw-concurrency-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const runtime = createGatewayAuthRuntime({ FARMSLOT_HOME: dir });
  const owner = runtime.writer.createPrincipal({ type: 'person', displayName: 'Owner' }, [
    { role: 'admin', scope: { kind: 'global' } },
  ]);
  const device = { deviceName: 'Test Browser', deviceKind: 'command-center' as const };

  // 1) When NO password is configured on the gateway, exchangePersonPassword is never queued.
  let writerCalls = 0;
  const originalExchange = runtime.writer.exchangePersonPassword.bind(runtime.writer);
  runtime.writer.exchangePersonPassword = async (req) => {
    writerCalls += 1;
    return originalExchange(req);
  };
  await assert.rejects(
    () =>
      routePersonSessionMethod(
        Methods.AUTH_SESSION_EXCHANGE,
        { password: 'no password configured', ...device },
        runtime,
        { authenticated: false },
        '203.0.113.10',
        true,
      ),
    (error: unknown) =>
      typeof error === 'object' &&
      error !== null &&
      'code' in error &&
      error.code === 'AUTH_FAILED',
  );
  assert.equal(writerCalls, 0, 'no scrypt work may be queued when passwordEnabled is false');

  // 2) With a password configured, concurrent verifications across different IPs are globally capped.
  runtime.writer.setPersonPassword(owner.id, 'global concurrency password');
  runtime.maxConcurrentPasswordVerifications = 2;

  const resolvers: Array<() => void> = [];
  let inFlight = 0;
  let peakInFlight = 0;
  runtime.writer.exchangePersonPassword = async (req) => {
    inFlight += 1;
    peakInFlight = Math.max(peakInFlight, inFlight);
    await new Promise<void>((resolve) => resolvers.push(resolve));
    try {
      return await originalExchange(req);
    } finally {
      inFlight -= 1;
    }
  };

  // Launch 2 concurrent password attempts from distinct IPs: both occupy the 2 global slots.
  const first = routePersonSessionMethod(
    Methods.AUTH_SESSION_EXCHANGE,
    { password: 'global concurrency password', ...device },
    runtime,
    { authenticated: false },
    '203.0.113.11',
    true,
  );
  const second = routePersonSessionMethod(
    Methods.AUTH_SESSION_EXCHANGE,
    { password: 'global concurrency password', ...device },
    runtime,
    { authenticated: false },
    '203.0.113.12',
    true,
  );
  // 3rd concurrent attempt from a 3rd distinct IP is shed immediately with AUTH_RATE_LIMITED.
  await assert.rejects(
    () =>
      routePersonSessionMethod(
        Methods.AUTH_SESSION_EXCHANGE,
        { password: 'global concurrency password', ...device },
        runtime,
        { authenticated: false },
        '203.0.113.13',
        true,
      ),
    (error: unknown) =>
      typeof error === 'object' &&
      error !== null &&
      'code' in error &&
      error.code === 'AUTH_RATE_LIMITED',
  );
  assert.equal(peakInFlight, 2);
  // The shed client IP must not have had its failure bucket permanently poisoned.
  assert.equal(runtime.limiter.check('password:203.0.113.13'), null);

  // Release the 2 in-flight verifications and confirm the 3rd IP can now authenticate normally.
  while (resolvers.length > 0) resolvers.shift()!();
  await Promise.all([first, second]);

  runtime.writer.exchangePersonPassword = originalExchange;
  const grant = await routePersonSessionMethod(
    Methods.AUTH_SESSION_EXCHANGE,
    { password: 'global concurrency password', ...device },
    runtime,
    { authenticated: false },
    '203.0.113.13',
    true,
  );
  assert.ok(grant && typeof grant === 'object' && 'accessToken' in grant);
});
