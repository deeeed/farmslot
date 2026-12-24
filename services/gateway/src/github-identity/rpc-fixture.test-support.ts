// A real gateway socket and HTTP routes on a private farm root, with a local GitHub. Importing this
// file sets FARMSLOT_ROOT for the whole process, so its users run serially.
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';

import WebSocket from 'ws';

import {
  isGitHubSignInStartResult,
  isRecord,
  Methods,
  parseGitHubReturn,
  parsePersonSessionGrant,
  type PersonSessionGrant,
} from '@farmslot/protocol';

import '../runtime/mock-pty.test-support.js';

import { FakeGitHub } from './fake-github.test-support.js';

export const farm = mkdtempSync(join(tmpdir(), 'github-identity-farm-'));
const previousEnvironment = ['FARMSLOT_ROOT', 'FARMSLOT_HOME'].map(
  (key): [string, string | undefined] => [key, process.env[key]],
);
process.env.FARMSLOT_ROOT = farm;
process.env.FARMSLOT_HOME = join(farm, 'home');
for (const dir of ['scripts', 'pool', 'projects', 'home', 'services/gateway'])
  mkdirSync(join(farm, dir), { recursive: true });
writeFileSync(join(farm, 'CLAUDE.md'), '');
writeFileSync(join(farm, 'scripts/dev.sh'), '');
writeFileSync(join(farm, 'services/gateway/package.json'), '{}');
writeFileSync(join(farm, '.farm-status.json'), '{"slots":[]}');
test.after(() => {
  for (const [key, value] of previousEnvironment)
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  rmSync(farm, { recursive: true, force: true });
});

const { createGatewayAuthRuntime, initializeGatewayIdentity } = await import('../security/auth.js');
const { createWebSocketServer } = await import('../server.js');
const { inboundRoute } = await import('../server/inbound-routes.js');

export const HOUR = 60 * 60_000;
export const PASSWORD = 'correct horse battery';
export const DEVICE = { deviceName: 'Test device', deviceKind: 'cli' as const };
export const ADMIN = [{ role: 'admin' as const, scope: { kind: 'global' as const } }];
export const ALICE = 101;
export const BOB = 102;
export const CAROL = 103;

export async function startOn(
  t: TestContext,
  home: string,
  github: FakeGitHub,
  clock: { now: number },
) {
  const runtime = createGatewayAuthRuntime(
    { FARMSLOT_HOME: home, GATEWAY_HOST: '127.0.0.1', FARMSLOT_GITHUB_API_URL: github.url },
    () => clock.now,
  );
  initializeGatewayIdentity(runtime, { host: '127.0.0.1' });
  const server = createServer((req, res) => {
    const route = inboundRoute(req, res, runtime);
    if (route) void route.serve();
    else res.writeHead(404).end();
  });
  const wss = createWebSocketServer(server, runtime);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  let stopped = false;
  const stop = async () => {
    if (stopped) return;
    stopped = true;
    for (const client of wss.clients) client.terminate();
    server.closeAllConnections();
    await new Promise<void>((resolve) => wss.close(() => resolve()));
    await new Promise<void>((resolve) => server.close(() => resolve()));
  };
  t.after(stop);
  return { runtime, stop, http: `http://127.0.0.1:${address.port}` };
}

/** Two admins with GitHub accounts and passwords, and a break-glass admin who never links one. */
export async function fixture(t: TestContext) {
  const github = new FakeGitHub();
  github.addUser(ALICE, 'alice-gh');
  github.addUser(BOB, 'bob-gh');
  github.addUser(CAROL, 'carol-gh');
  await github.listen();
  t.after(() => github.close());
  const home = mkdtempSync(join(tmpdir(), 'github-identity-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const clock = { now: Date.now() };
  const gateway = await startOn(t, home, github, clock);
  const { writer } = gateway.runtime;
  const person = (name: string) => {
    const { id } = writer.createPrincipal({ type: 'person', displayName: name }, ADMIN);
    return { id, credential: writer.issueCredential(id, name).secret };
  };
  const people = { alice: person('alice'), bob: person('bob'), breakGlass: person('break-glass') };
  writer.setPersonPassword(people.alice.id, PASSWORD);
  gateway.runtime.github.writer.bindOrganizationOffline(
    {
      host: 'github.com',
      ...github.organization,
      app: github.app,
      publicOrigin: gateway.http,
      returnTargets: [`${gateway.http}/`],
    },
    {
      privateKey: github.privateKey,
      clientSecret: github.clientSecret,
      webhookSecret: github.webhookSecret,
    },
  );
  return { github, home, clock, gateway, people };
}

export type Fixture = Awaited<ReturnType<typeof fixture>>;

export async function connect(http: string, token?: string) {
  const ws = new WebSocket(http.replace('http:', 'ws:'));
  await new Promise((resolve, reject) => ws.once('open', resolve).once('error', reject));
  const pending = new Map<string, (frame: Record<string, unknown>) => void>();
  /** Every frame the gateway pushed, as text: what this client could have read. */
  const pushed: string[] = [];
  ws.on('message', (data) => {
    const frame: unknown = JSON.parse(data.toString());
    if (isRecord(frame) && frame.type === 'event') pushed.push(data.toString());
    if (isRecord(frame) && typeof frame.id === 'string') pending.get(frame.id)?.(frame);
  });
  let sequence = 0;
  const call = async (method: string, params: unknown) => {
    const id = String(++sequence);
    const frame = await new Promise<Record<string, unknown>>((resolve) => {
      pending.set(id, resolve);
      ws.send(JSON.stringify({ type: 'req', id, method, params }));
    });
    return {
      code: isRecord(frame.error) ? frame.error.code : undefined,
      message: isRecord(frame.error) ? String(frame.error.message) : undefined,
      details: isRecord(frame.error) ? frame.error.details : undefined,
      payload: frame.payload,
    };
  };
  const auth = token
    ? await call(Methods.AUTH_CONNECT, { clientKind: 'ui', token })
    : { code: undefined, payload: undefined };
  return {
    ws,
    pushed,
    call,
    auth,
    closed: new Promise<void>((resolve) => ws.once('close', () => resolve())),
  };
}

export type Client = Awaited<ReturnType<typeof connect>>;

export function secret() {
  const verifier = randomBytes(32).toString('base64url');
  return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') };
}

/** What a browser does with the authorize URL: GitHub, then the callback, then the return page. */
export async function browse(authorizeUrl: string): Promise<string> {
  const github = await fetch(authorizeUrl, { redirect: 'manual' });
  const callback = github.headers.get('location');
  assert.ok(callback);
  const back = await fetch(callback, { redirect: 'manual' });
  assert.equal(back.status, 302, await back.text());
  assert.equal(back.headers.get('referrer-policy'), 'no-referrer');
  assert.equal(back.headers.get('cache-control'), 'no-store');
  return back.headers.get('location') ?? '';
}

export async function gitHubCode(client: Client, method: string, params: Record<string, unknown>) {
  const started = await client.call(method, params);
  assert.ok(isGitHubSignInStartResult(started.payload), String(started.code));
  const location = new URL(await browse(started.payload.authorizeUrl));
  const reply = parseGitHubReturn(location.hash || location.search);
  assert.ok(reply);
  return { location, reply };
}

export async function gitHubSignIn(f: Fixture, userId: number) {
  f.github.signedInAs = userId;
  const client = await connect(f.gateway.http);
  const { verifier, challenge } = secret();
  const returnTarget = `${f.gateway.http}/`;
  const { reply } = await gitHubCode(client, Methods.AUTH_GITHUB_START, {
    challenge,
    returnTarget,
  });
  if ('error' in reply) return { client, code: reply.error, grant: null };
  const exchanged = await client.call(Methods.AUTH_SESSION_EXCHANGE, {
    github: { code: reply.code, verifier },
    ...DEVICE,
  });
  return { client, code: exchanged.code, grant: parsePersonSessionGrant(exchanged.payload) };
}

export async function signIn(
  http: string,
  proof: Record<string, unknown>,
): Promise<PersonSessionGrant> {
  const client = await connect(http);
  const { code, payload } = await client.call(Methods.AUTH_SESSION_EXCHANGE, {
    ...proof,
    ...DEVICE,
  });
  const grant = parsePersonSessionGrant(payload);
  assert.ok(grant, String(code));
  client.ws.close();
  return grant;
}

/** Links through the real flow: an open person session plus that person's own credential. */
export async function link(f: Fixture, person: { credential: string }, userId: number) {
  const grant = await signIn(f.gateway.http, { credential: person.credential });
  const client = await connect(f.gateway.http, grant.accessToken);
  f.github.signedInAs = userId;
  const { verifier, challenge } = secret();
  const { reply } = await gitHubCode(client, Methods.AUTH_GITHUB_LINK_START, {
    challenge,
    returnTarget: `${f.gateway.http}/`,
    credential: person.credential,
  });
  assert.ok('code' in reply);
  const linked = await client.call(Methods.AUTH_GITHUB_LINK_COMPLETE, {
    code: reply.code,
    verifier,
  });
  return { client, grant, linked };
}
