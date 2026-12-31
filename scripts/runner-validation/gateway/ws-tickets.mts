// Starts real compiled gateways on spare ports and temporary homes and proves key-bound person
// sessions (ADR-087) over real HTTP and WebSocket: discovery, binding, single-use tickets, what a
// stolen token, ticket or proof is worth, the CLI's own sign-in, a restart, and `required` mode.
//
//   node scripts/build-dist-atomic.mjs . @farmslot/gateway
//   TSX_TSCONFIG_PATH=services/gateway/tsconfig.json node --import tsx \
//     scripts/runner-validation/gateway/ws-tickets.mts <new evidence directory>
//
// Takes about 10 s. `gateway-ws-tickets.recipe.json` runs both steps.
import assert from 'node:assert/strict';
import type { ChildProcess } from 'node:child_process';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { networkInterfaces, tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import type { WebSocket } from 'ws';

import { credentialStorePath } from '@farmslot/credential-store';
import {
  type PersonDeviceSession,
  PersonSessionClient,
  type PersonSessionAuth,
  type PersonSessionGrant,
} from '@farmslot/protocol';
import { type DpopSigner, dpopSigner, webCryptoDpopKey } from '@farmslot/protocol/dpop';
import type { PerformanceSnapshot } from '@farmslot/protocol/performance';
import { GatewayPersonKeys } from '@farmslot/protocol/person-session-keys';

import {
  exchangePerson,
  probeGatewayAuth,
  verifyAndSavePersonExchange,
} from '../../../packages/cli/src/gateway-auth.js';
import { GatewayClient } from '../../../packages/cli/src/gateway-client.js';
import {
  type GatewayProfile,
  loadProfiles,
  saveProfiles,
  storedProfileCredential,
} from '../../../packages/cli/src/gateway-profiles.js';
import { serviceBuildState } from '../../../packages/cli/src/prod-runtime.js';
import { cleanupOnExit, startReaper, stopProcess } from '../lib/isolated-stack.mjs';
import { TicketFarm } from '../lib/ticket-farm.mjs';

const root = path.resolve(fileURLToPath(new URL('../../../', import.meta.url)));
assert(process.argv[2], 'Pass a new evidence directory');
const evidence = path.resolve(process.argv[2]);
await mkdir(path.dirname(evidence), { recursive: true });
await mkdir(evidence, { mode: 0o700 });
assert.equal(
  serviceBuildState(root, 'gateway'),
  'current',
  'Build first: node scripts/build-dist-atomic.mjs . @farmslot/gateway',
);

const fixture = await mkdtemp(path.join(tmpdir(), 'ws-tickets-'));
const reaper = startReaper();
reaper.path(fixture);
const children: ChildProcess[] = [];
const sockets: WebSocket[] = [];
const cleanup = cleanupOnExit(async () => {
  for (const socket of sockets) socket.terminate();
  const stopped = await Promise.allSettled(children.map(stopProcess));
  await rm(fixture, { recursive: true, force: true });
  reaper.done();
  for (const result of stopped) if (result.status === 'rejected') throw result.reason;
});

/** Every credential, proof and nonce this proof made or saw; none may reach a log. */
const secrets = new Set<string>();
const host = { root, evidence, fixture, reaper, children, sockets, secrets };

async function newSigner(): Promise<DpopSigner> {
  const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, [
    'sign',
  ]);
  return dpopSigner(await webCryptoDpopKey(pair));
}

const refusedWith = (code: string) => ({ code });
const results: Record<string, string> = {};
async function prove(name: string, run: () => Promise<void>): Promise<void> {
  const startedAt = performance.now();
  await run();
  results[name] = `${Math.round(performance.now() - startedAt)} ms`;
  console.log(`ok  ${name} (${results[name]})`);
}

const began = performance.now();
try {
  const [farm, strict] = await Promise.all([
    TicketFarm.create(host, 'optional'),
    TicketFarm.create(host, 'required'),
  ]);
  // #3457 opens 127.0.0.1 beside a remote bind, so this gateway has two listeners.
  const remote = Object.values(networkInterfaces())
    .flatMap((addresses) => addresses ?? [])
    .find(({ family, internal }) => family === 'IPv4' && !internal)?.address;
  assert(remote, 'this proof needs one network address beside 127.0.0.1');
  await Promise.all([farm.start(), strict.start('required', remote)]);
  const signer = await newSigner();
  const thief = await newSigner();
  let grant: PersonSessionGrant;

  await prove('discovery answers, and the routes refuse what they do not know', async () => {
    const response = await fetch(`${farm.http}/api/auth/dpop`);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    const body = (await response.json()) as Record<string, unknown>;
    assert.deepEqual(
      [body.version, body.mode, body.algs, body.nonceExpiresInMs],
      [1, 'optional', ['ES256'], 120_000],
    );
    const refresh = '/api/auth/session/refresh';
    assert.equal((await fetch(`${farm.http}${refresh}`)).status, 405);
    const valid = { version: 1, clientKind: 'ui', refreshToken: 'x' };
    for (const bad of ['{', { ...valid, extra: 1 }, { ...valid, refreshToken: 'x'.repeat(9000) }]) {
      const reply = await farm.post(refresh, bad, {});
      assert.deepEqual([reply.status, reply.code], [400, 'INVALID_PARAMS']);
    }
    const preflight = await fetch(`${farm.http}${refresh}`, {
      method: 'OPTIONS',
      headers: { Origin: `http://127.0.0.1:${farm.port}` },
    });
    assert.match(preflight.headers.get('access-control-allow-headers') ?? '', /\bDPoP\b/);
    assert.equal(preflight.headers.get('access-control-max-age'), '600');
    assert.equal(preflight.headers.get('access-control-expose-headers'), 'Retry-After');
  });

  await prove('an unbound session works as before, and its first refresh binds it', async () => {
    const unbound = await farm.exchange();
    assert.equal(unbound.session.keyBound, false);
    const { capabilities } = await farm.connect({ token: unbound.accessToken });
    assert.equal(capabilities.wsTickets, 1);
    const early = await farm.ticket(signer, unbound.accessToken);
    assert.equal(early.code, 'AUTH_DPOP_INVALID', 'an access token does not choose the key');
    const reply = await farm.refresh(signer, unbound.refreshToken);
    assert.equal(reply.status, 200);
    grant = reply.grant;
    assert.equal(grant.session.id, unbound.session.id);
    assert.equal(grant.session.keyBound, true);
    const socket = await farm.open();
    await farm.connect(
      { ticket: reply.ticket, dpop: await farm.socketProof(signer, reply.ticket) },
      socket,
    );
    const { sessions } = await farm.rpc<{ sessions: PersonDeviceSession[] }>(
      'auth.session.list',
      {},
      socket,
    );
    assert.equal(sessions.find(({ id }) => id === grant.session.id)?.keyBound, true);
  });

  await prove('the tokens of a bound session are worth nothing without its key', async () => {
    for (const { accessToken } of [grant])
      await assert.rejects(farm.connect({ token: accessToken }), refusedWith('AUTH_DPOP_REQUIRED'));
    const { refreshToken } = grant;
    await assert.rejects(
      farm.rpc('auth.session.refresh', { refreshToken }),
      refusedWith('AUTH_DPOP_REQUIRED'),
    );
    const stolen = await farm.refresh(thief, refreshToken);
    assert.deepEqual([stolen.status, stolen.code], [401, 'AUTH_DPOP_KEY_MISMATCH']);
    assert.equal((await farm.ticket(thief, grant.accessToken)).code, 'AUTH_DPOP_KEY_MISMATCH');
    assert.equal((await farm.ticket(signer, grant.accessToken)).status, 201, 'and it lives on');
  });

  await prove('a ticket opens one socket, once', async () => {
    const { ticket } = await farm.ticket(signer, grant.accessToken);
    const both = await Promise.allSettled(
      [await farm.socketProof(signer, ticket), await farm.socketProof(signer, ticket)].map((dpop) =>
        farm.connect({ ticket, dpop }),
      ),
    );
    assert.deepEqual(both.map(({ status }) => status).sort(), ['fulfilled', 'rejected']);
    const lost = both.find((result) => result.status === 'rejected');
    assert.equal(lost?.reason.code, 'AUTH_TICKET_INVALID');
    await assert.rejects(
      farm.connect({ ticket, dpop: await farm.socketProof(signer, ticket) }),
      refusedWith('AUTH_TICKET_INVALID'),
    );
  });

  await prove('a wrong proof is refused and does not use up the ticket', async () => {
    const { ticket } = await farm.ticket(signer, grant.accessToken);
    const attempts: Array<[string, Promise<string>]> = [
      ['AUTH_DPOP_KEY_MISMATCH', farm.socketProof(thief, ticket)],
      ['AUTH_DPOP_INVALID', farm.socketProof(signer, ticket, { rpc: 'auth.session.exchange' })],
      ['AUTH_DPOP_INVALID', farm.socketProof(signer, ticket, { htu: `${strict.http}/ws` })],
      ['AUTH_DPOP_INVALID', farm.socketProof(signer, 'fst_another')],
      ['AUTH_DPOP_NONCE', farm.socketProof(signer, ticket, { nonce: await strict.nonce() })],
    ];
    for (const [code, dpop] of attempts)
      await assert.rejects(farm.connect({ ticket, dpop: await dpop }), refusedWith(code));
    await assert.rejects(farm.connect({ ticket }), refusedWith('AUTH_DPOP_INVALID'));
    const dpop = await farm.socketProof(signer, ticket);
    await assert.rejects(
      farm.connect({ ticket, dpop, token: grant.accessToken }),
      refusedWith('INVALID_PARAMS'),
    );
    await assert.rejects(
      farm.connect({ clientKind: 'companion', ticket, dpop }),
      refusedWith('AUTH_DPOP_INVALID'),
    );
    await farm.connect({ ticket, dpop });
  });

  await prove('a proof is accepted once', async () => {
    const htu = `${farm.http}/api/auth/ws-ticket`;
    const credential = grant.accessToken;
    const dpop = await farm.proof(signer, { htm: 'POST', htu, credential });
    assert.equal((await farm.ticket(signer, credential, dpop)).status, 201);
    const again = await farm.ticket(signer, credential, dpop);
    assert.deepEqual([again.status, again.code], [401, 'AUTH_DPOP_INVALID']);
  });

  await prove('revoking a session ends the tickets it still holds', async () => {
    const other = await farm.exchange();
    const { ticket, grant: held } = await farm.refresh(signer, other.refreshToken);
    const socket = await farm.open();
    const own = await farm.ticket(signer, grant.accessToken);
    await farm.connect(
      { ticket: own.ticket, dpop: await farm.socketProof(signer, own.ticket) },
      socket,
    );
    await farm.rpc('auth.session.revoke', { sessionId: held.session.id }, socket);
    await assert.rejects(
      farm.connect({ ticket, dpop: await farm.socketProof(signer, ticket) }),
      refusedWith('AUTH_SESSION_ENDED'),
    );
  });

  await prove('the shared client signs in bound and reconnects after a restart', async () => {
    let saved: PersonSessionAuth | null = null;
    const keys = new GatewayPersonKeys({ url: farm.ws, clientKind: 'ui', signer });
    const client = new PersonSessionClient({
      keys: async () => keys,
      storage: {
        load: async () => saved,
        save: async (value) => {
          saved = value;
        },
      },
      request: (method, params) => farm.rpc(method, params),
    });
    const token = await client.exchange({
      deviceName: 'Shared client',
      deviceKind: 'command-center',
      credential: farm.issued.person,
    });
    secrets.add(token);
    assert.equal(client.session?.keyBound, true);
    const { principal } = await client.connect(token, (params) => farm.connect(params));
    assert.equal(principal?.subjectKind, 'person');
    // The refresh leaves the client a ticket that the restarted gateway does not know.
    const renewed = await client.accessToken(true);
    secrets.add(renewed);
    await farm.restart();
    let sent = 0;
    await client.connect(renewed, (params) => {
      sent += 1;
      assert(!('token' in params));
      return farm.connect(params);
    });
    assert.equal(sent, 2, 'the old ticket was refused and replaced');
  });

  await prove('farmslot login binds to a key file of its own, which calls then use', async () => {
    const home = path.join(fixture, 'cli-home');
    await mkdir(home);
    process.env.FARMSLOT_HOME = home;
    const profile: GatewayProfile = { url: farm.ws };
    const profiles = loadProfiles();
    profiles.gateways.proof = profile;
    profiles.active = 'proof';
    const staged = await exchangePerson(
      profile,
      { credential: farm.issued.person },
      { bind: true },
    );
    secrets.add(staged.accessToken).add(staged.personSession.refreshToken);
    await verifyAndSavePersonExchange(profile, profiles, staged);
    const file = path.join(home, 'gateway-keys.json');
    assert.equal(statSync(file).mode & 0o777, 0o600);
    const { keys } = JSON.parse(readFileSync(file, 'utf8')) as {
      keys: Record<string, { d: string }>;
    };
    const { id } = staged.personSession.session;
    assert.deepEqual(Object.keys(keys), [id]);
    secrets.add(keys[id]!.d);
    assert(!readFileSync(path.join(home, 'gateways.json'), 'utf8').includes(keys[id]!.d));
    const stored = loadProfiles().gateways.proof!;
    const credential = storedProfileCredential('proof', stored);
    assert(credential);
    assert.equal((await probeGatewayAuth(farm.ws, credential)).state, 'authenticated');
    const client = new GatewayClient({ url: farm.ws, timeout: 10_000, credential });
    await client.call('gateway.ping', {});
    // More commands at once than one session may hold tickets.
    await Promise.all(
      Array.from({ length: 20 }, () => {
        const command = loadProfiles().gateways.proof!;
        return new GatewayClient({
          url: farm.ws,
          timeout: 10_000,
          credential: storedProfileCredential('proof', command),
        }).call('gateway.ping', {});
      }),
    );
    const connection = await client.connect();
    // The TUI's renewal: a new grant, then a new ticket on the socket that is open.
    const before = farm.tickets();
    await client.currentCredentials(true);
    assert.equal(farm.tickets(), before + 1);
    await connection.call('auth.session.list', {});
    connection.close();
    await rm(file);
    const lost = loadProfiles().gateways.proof!;
    const probe = await probeGatewayAuth(farm.ws, storedProfileCredential('proof', lost));
    assert.deepEqual([probe.state, probe.errorCode], ['inactive', 'AUTH_DPOP_UNAVAILABLE']);
  });

  await prove('logins of two CLI processes keep the key of every saved session', async () => {
    const home = path.join(fixture, 'cli-race');
    await mkdir(home);
    process.env.FARMSLOT_HOME = home;
    const profiles = loadProfiles();
    for (const name of ['one', 'two']) profiles.gateways[name] = { url: farm.ws };
    saveProfiles(profiles);
    const codes = await Promise.all(['one', 'two'].map((name) => farm.login(home, name)));
    assert(codes.includes(0), 'at least one login is saved');
    const { gateways } = loadProfiles();
    const { keys } = JSON.parse(readFileSync(path.join(home, 'gateway-keys.json'), 'utf8')) as {
      keys: Record<string, { d: string }>;
    };
    const held = Object.values(gateways).flatMap(({ personSession }) => personSession ?? []);
    assert.equal(held.length, codes.filter((code) => code === 0).length);
    assert.deepEqual(Object.keys(keys).sort(), held.map(({ session }) => session.id).sort());
    for (const { d } of Object.values(keys)) secrets.add(d);
    for (const { refreshToken } of held) secrets.add(refreshToken);
    // An older CLI drops keyBound when it rewrites gateways.json; the key still marks the session.
    const [name, profile] = Object.entries(gateways).find(([, value]) => value.personSession)!;
    delete profile.personSession!.session.keyBound;
    const probe = await probeGatewayAuth(farm.ws, storedProfileCredential(name, profile));
    assert.equal(probe.state, 'authenticated');
  });

  await prove('required mode refuses people without a key and nobody else', async () => {
    await strict.connect({ token: strict.issued.service });
    await strict.connect({ clientKind: 'node', token: strict.issued.node });
    await assert.rejects(strict.exchange(), refusedWith('AUTH_DPOP_REQUIRED'));
    const dpop = await strict.proof(signer, { rpc: 'auth.session.exchange' });
    const bound = await strict.exchange({ dpop });
    assert.equal(bound.session.keyBound, true);
    await assert.rejects(
      strict.connect({ token: bound.accessToken }),
      refusedWith('AUTH_DPOP_REQUIRED'),
    );
    const { ticket } = await strict.ticket(signer, bound.accessToken);
    await strict.connect({ ticket, dpop: await strict.socketProof(signer, ticket) });
    const { counters } = await (async () => {
      const socket = await strict.open();
      await strict.connect({ token: strict.issued.service }, socket);
      return strict.rpc<PerformanceSnapshot>('gateway.performance.get', {}, socket);
    })();
    const connects = counters
      .filter(({ name }) => name === 'farmslot_auth_connects_total')
      .map(({ labels, value }) => `${labels.client_kind} ${labels.auth_method} ${value}`)
      .sort();
    assert.deepEqual(connects, ['node node 1', 'ui service 2', 'ui ticket 1']);
  });

  await prove('a ticket from one listener opens a socket on another', async () => {
    strict.address = remote;
    const dpop = await strict.proof(signer, { rpc: 'auth.session.exchange' });
    const bound = await strict.exchange({ dpop });
    const { ticket } = await strict.ticket(signer, bound.accessToken);
    strict.address = '127.0.0.1';
    await strict.connect({ ticket, dpop: await strict.socketProof(signer, ticket) });
  });

  await prove(
    'the frames of released apps work, and required mode refuses them without ending the session',
    async () => {
      // The frames of companion-v0.20.0 and desktop-v0.2.5, which send no other sign-in fields.
      const connect = (clientKind: string, token: string) =>
        farm.rpc('auth.connect', { clientKind, token });
      const held = await farm.exchange();
      const refresh = () =>
        farm.rpc<PersonSessionGrant>('auth.session.refresh', { refreshToken: held.refreshToken });
      let access = held.accessToken;
      for (const clientKind of ['companion', 'ui']) {
        await connect(clientKind, access);
        access = (await refresh()).accessToken;
        secrets.add(access);
        await connect(clientKind, access);
      }
      await farm.restart('required');
      // Not AUTH_SESSION_ENDED, on which those apps delete the session.
      await assert.rejects(refresh(), refusedWith('AUTH_DPOP_REQUIRED'));
      for (const clientKind of ['companion', 'ui'])
        await assert.rejects(connect(clientKind, access), refusedWith('AUTH_DPOP_REQUIRED'));
      await farm.restart();
      await connect('companion', (await refresh()).accessToken);
    },
  );

  await prove('turning it off brings back the old routes but not bearer use of a key', async () => {
    const unbound = await farm.exchange();
    await farm.restart('off');
    assert.equal((await fetch(`${farm.http}/api/auth/dpop`)).status, 404);
    const { capabilities } = await farm.connect({ token: unbound.accessToken });
    assert.equal(capabilities.wsTickets, undefined);
    const { refreshToken } = grant;
    await assert.rejects(
      farm.rpc('auth.session.refresh', { refreshToken }),
      refusedWith('AUTH_DPOP_REQUIRED'),
    );
  });

  await prove('no credential, proof or nonce is in a gateway log', async () => {
    assert(secrets.size > 40);
    for (const name of readdirSync(evidence)) {
      const log = readFileSync(path.join(evidence, name), 'utf8');
      assert(log.length > 0, name);
      assert.doesNotMatch(log, /fs[art]_/, name);
      for (const secret of secrets) assert(!log.includes(secret), `${name} holds a secret`);
    }
    const store = readFileSync(
      credentialStorePath({ FARMSLOT_HOME: path.join(farm.dir, 'home') }),
      'utf8',
    );
    assert.match(store, /"dpopJkt": ?"[A-Za-z0-9_-]{43}"/);
  });

  const seconds = Number(((performance.now() - began) / 1000).toFixed(1));
  await writeFile(
    path.join(evidence, 'result.json'),
    `${JSON.stringify({ passed: true, seconds, cases: results }, null, 2)}\n`,
  );
  console.log(`passed in ${seconds} s`);
} finally {
  await cleanup();
}
