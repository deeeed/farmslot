// @farmslot:serial — starts gateways on its own farm root, which it sets for the whole process.
// ADR-084 slice 2 against a real gateway socket and HTTP routes, with a local GitHub that checks
// what GitHub checks. The clock is the gateway's own `now`, so 24 hours pass without waiting.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import WebSocket from 'ws';

import {
  type GatewayAuthConnectResult,
  GITHUB_CLI_RETURN_PATH,
  Methods,
  parseGatewaySignInMethods,
  parsePersonSessionGrant,
} from '@farmslot/protocol';

// The runner turns on module mocks only for a test file that names this import itself.
import '../runtime/mock-pty.test-support.js';

import {
  ALICE,
  BOB,
  CAROL,
  connect,
  DEVICE,
  fixture,
  gitHubCode,
  gitHubSignIn,
  HOUR,
  link,
  PASSWORD,
  secret,
  signIn,
  startOn,
} from './rpc-fixture.test-support.js';

const { ownerAdminAuthority } = await import('../security/authorization.js');
const { queuedCreatorPause, setQueuedCreatorAuthorizer } =
  await import('../backlog/queued-creator.js');

test('a linked person signs in with GitHub and the gateway names their login', async (t) => {
  const f = await fixture(t);
  const { linked } = await link(f, f.people.alice, ALICE);
  assert.deepEqual(linked.payload, { github: { login: 'alice-gh' } });
  const { grant } = await gitHubSignIn(f, ALICE);
  assert.equal(grant?.session.principalId, f.people.alice.id);
  const { auth } = await connect(f.gateway.http, grant?.accessToken);
  const connected = auth.payload as GatewayAuthConnectResult;
  assert.deepEqual(connected.principal?.github, { login: 'alice-gh' });
  assert.deepEqual(connected.capabilities.githubSignIn, { organization: 'acme' });
  assert.equal(f.github.liveUserTokens.size, 0, 'every GitHub user token was revoked');
});

test('a replayed code, a wrong verifier and an unlisted return target all fail', async (t) => {
  const f = await fixture(t);
  await link(f, f.people.alice, ALICE);
  const client = await connect(f.gateway.http);
  const returnTarget = `${f.gateway.http}/`;
  const start = async () => {
    const own = secret();
    const { reply } = await gitHubCode(client, Methods.AUTH_GITHUB_START, {
      challenge: own.challenge,
      returnTarget,
    });
    assert.ok('code' in reply);
    return { code: reply.code, verifier: own.verifier };
  };
  const redeem = (github: { code: string; verifier: string }) =>
    client.call(Methods.AUTH_SESSION_EXCHANGE, { github, ...DEVICE });

  const good = await start();
  assert.ok(parsePersonSessionGrant((await redeem(good)).payload));
  assert.equal((await redeem(good)).code, 'GITHUB_CODE_INVALID', 'replay');

  const stolen = await start();
  const wrong = await redeem({ ...stolen, verifier: secret().verifier });
  assert.equal(wrong.code, 'GITHUB_CODE_INVALID');
  assert.equal((await redeem(stolen)).code, 'GITHUB_CODE_INVALID', 'a wrong try spends the code');

  const late = await start();
  f.clock.now += 61_000;
  assert.equal((await redeem(late)).code, 'GITHUB_CODE_INVALID', 'codes last a minute');

  for (const target of [
    'https://evil.example/',
    `${f.gateway.http}/other`,
    `${f.gateway.http}/?x=1`,
    f.gateway.http,
    'http://localhost:5173/',
    `http://127.0.0.1:4000/elsewhere`,
    `http://127.0.0.1:4000@evil.example${GITHUB_CLI_RETURN_PATH}`,
    `https://127.0.0.1:4000${GITHUB_CLI_RETURN_PATH}`,
  ]) {
    const refused = await client.call(Methods.AUTH_GITHUB_START, {
      challenge: secret().challenge,
      returnTarget: target,
    });
    assert.equal(refused.code, 'RETURN_TARGET_REFUSED', target);
  }
  const cli = await gitHubCode(client, Methods.AUTH_GITHUB_START, {
    challenge: secret().challenge,
    returnTarget: `http://127.0.0.1:4000${GITHUB_CLI_RETURN_PATH}`,
  });
  assert.equal(cli.location.hash, '');
  assert.ok('code' in cli.reply, 'the CLI page reads a query');

  const callback = `${f.gateway.http}/auth/github/callback?code=x&state=${randomBytes(32).toString('base64url')}`;
  assert.equal((await fetch(callback, { redirect: 'manual' })).status, 400, 'unknown state');
  f.github.signedInAs = undefined;
  const cancelled = await gitHubCode(client, Methods.AUTH_GITHUB_START, {
    challenge: secret().challenge,
    returnTarget,
  });
  assert.deepEqual(cancelled.reply, { error: 'denied' });
});

test('linking needs a fresh proof and one account belongs to one person', async (t) => {
  const f = await fixture(t);
  const { client } = await link(f, f.people.alice, ALICE);
  const start = (params: Record<string, unknown>) =>
    client.call(Methods.AUTH_GITHUB_LINK_START, {
      challenge: secret().challenge,
      returnTarget: `${f.gateway.http}/`,
      ...params,
    });
  assert.equal((await start({})).code, 'INVALID_PARAMS');
  assert.equal((await start({ password: 'wrong password' })).code, 'AUTH_FAILED');
  assert.equal((await start({ credential: f.people.bob.credential })).code, 'AUTH_FAILED');
  assert.equal((await start({ password: PASSWORD })).code, undefined);
  const anonymous = await connect(f.gateway.http);
  const refused = await anonymous.call(Methods.AUTH_GITHUB_LINK_START, {
    challenge: secret().challenge,
    returnTarget: `${f.gateway.http}/`,
    password: PASSWORD,
  });
  assert.notEqual(refused.code, undefined, 'an open socket is not a person');

  assert.equal((await link(f, f.people.bob, ALICE)).linked.code, 'GITHUB_ACCOUNT_IN_USE');
  assert.equal((await link(f, f.people.alice, BOB)).linked.code, 'GITHUB_ALREADY_LINKED');
  assert.equal((await link(f, f.people.bob, BOB)).linked.code, undefined);
  assert.equal(
    (await link(f, f.people.breakGlass, CAROL)).linked.code,
    'BREAK_GLASS_ADMIN_REQUIRED',
    'one admin always keeps a way in without GitHub',
  );
});

test('leaving the organization ends every session, pauses rules and holds queued work', async (t) => {
  const f = await fixture(t);
  await link(f, f.people.alice, ALICE);
  await link(f, f.people.bob, BOB);
  const authorized = ownerAdminAuthority(f.gateway.runtime);
  setQueuedCreatorAuthorizer(f.gateway.runtime);
  t.after(() => setQueuedCreatorAuthorizer(undefined));
  const queued = { kind: 'principal' as const, principalId: f.people.alice.id };
  const password = await signIn(f.gateway.http, {
    password: PASSWORD,
    principalId: f.people.alice.id,
  });
  const alice = await connect(f.gateway.http, password.accessToken);
  const bobGrant = await signIn(f.gateway.http, { credential: f.people.bob.credential });
  const bob = await connect(f.gateway.http, bobGrant.accessToken);
  assert.equal(authorized(f.people.alice.id), true);
  assert.equal(queuedCreatorPause(queued), undefined);

  const removed = { action: 'member_removed', membership: { user: { id: ALICE } } };
  const forged = await f.github.deliver(f.gateway.http, 'organization', removed, 'wrong secret');
  assert.equal(forged.status, 401);
  f.clock.now += 1000;
  // The event only asks for a check: while GitHub still names them a member, nothing happens.
  assert.equal((await f.github.deliver(f.gateway.http, 'organization', removed)).status, 202);
  await f.gateway.runtime.github.checkUser(ALICE);
  assert.equal(authorized(f.people.alice.id), true);

  f.clock.now += 1000;
  f.github.setMembership(ALICE, 'none');
  assert.equal((await f.github.deliver(f.gateway.http, 'organization', removed)).status, 202);
  await alice.closed;
  assert.equal(authorized(f.people.alice.id), false);
  assert.match(queuedCreatorPause(queued) ?? '', /not an active member/u);
  for (const proof of [
    { password: PASSWORD, principalId: f.people.alice.id },
    { credential: f.people.alice.credential },
  ]) {
    const client = await connect(f.gateway.http);
    const refused = await client.call(Methods.AUTH_SESSION_EXCHANGE, { ...proof, ...DEVICE });
    assert.equal(refused.code, 'AUTH_MEMBERSHIP_SUSPENDED');
  }
  const refresh = await (
    await connect(f.gateway.http)
  ).call(Methods.AUTH_SESSION_REFRESH, { refreshToken: password.refreshToken });
  assert.equal(refresh.code, 'AUTH_SESSION_ENDED');
  assert.equal(parseGatewaySignInMethods(refresh.details)?.githubOrganization, 'acme');
  assert.equal((await gitHubSignIn(f, ALICE)).code, 'not_member');
  assert.equal(authorized(f.people.bob.id), true);
  assert.equal(bob.ws.readyState, WebSocket.OPEN, 'nobody else is affected');

  f.clock.now += 1000;
  f.github.setMembership(ALICE, 'active');
  const back = await gitHubSignIn(f, ALICE);
  assert.equal(back.grant?.session.principalId, f.people.alice.id, 'suspended, never replaced');
  assert.equal(authorized(f.people.alice.id), true);
  assert.equal(queuedCreatorPause(queued), undefined);
});

test('the hourly pass and a session refresh each find a removed member', async (t) => {
  const f = await fixture(t);
  await link(f, f.people.alice, ALICE);
  const { grant } = await link(f, f.people.bob, BOB);
  f.github.setMembership(ALICE, 'pending');
  f.github.setMembership(BOB, 'none');
  await f.gateway.runtime.github.checkDue();
  const authorized = ownerAdminAuthority(f.gateway.runtime);
  assert.equal(authorized(f.people.alice.id), true, 'nobody is asked about twice in an hour');

  f.clock.now += 10 * 60_000;
  const client = await connect(f.gateway.http);
  const refreshed = await client.call(Methods.AUTH_SESSION_REFRESH, {
    refreshToken: grant.refreshToken,
  });
  assert.equal(refreshed.code, 'AUTH_SESSION_ENDED');
  assert.equal(authorized(f.people.bob.id), false);
  assert.equal(authorized(f.people.alice.id), true);

  f.clock.now += HOUR;
  await f.gateway.runtime.github.checkDue();
  assert.equal(authorized(f.people.alice.id), false, 'a pending invitation is not membership');
});

test('an uninstalled App suspends nobody', async (t) => {
  const f = await fixture(t);
  await link(f, f.people.alice, ALICE);
  const grant = await signIn(f.gateway.http, {
    password: PASSWORD,
    principalId: f.people.alice.id,
  });
  const alice = await connect(f.gateway.http, grant.accessToken);
  f.github.installed = false;
  f.clock.now += 2 * HOUR;
  const event = await f.github.deliver(f.gateway.http, 'installation', { action: 'deleted' });
  assert.equal(event.status, 202);
  await f.gateway.runtime.github.checkDue();
  assert.equal(ownerAdminAuthority(f.gateway.runtime)(f.people.alice.id), true);
  const refreshed = await alice.call(Methods.AUTH_SESSION_REFRESH, {
    refreshToken: grant.refreshToken,
  });
  assert.ok(parsePersonSessionGrant(refreshed.payload), String(refreshed.code));
  assert.equal(f.gateway.runtime.store.snapshot().externalIdentities?.[0]?.status, 'active');
});

test('an outage pauses a person 24 hours after the last answer, across a restart', async (t) => {
  const f = await fixture(t);
  await link(f, f.people.alice, ALICE);
  const grant = await signIn(f.gateway.http, {
    password: PASSWORD,
    principalId: f.people.alice.id,
  });
  const confirmed = f.gateway.runtime.store.snapshot().externalIdentities?.[0]?.lastCheckedAt;
  f.github.outage = true;
  const refresh = async (http: string) =>
    (await connect(http)).call(Methods.AUTH_SESSION_REFRESH, { refreshToken: grant.refreshToken });

  f.clock.now += 23 * HOUR;
  await f.gateway.runtime.github.checkDue();
  assert.equal((await refresh(f.gateway.http)).code, undefined, 'an outage alone changes nothing');
  await f.gateway.stop();

  const restarted = await startOn(t, f.home, f.github, f.clock);
  const authorized = ownerAdminAuthority(restarted.runtime);
  await restarted.runtime.github.checkDue();
  assert.equal(authorized(f.people.alice.id), true);
  const [identity] = restarted.runtime.store.snapshot().externalIdentities ?? [];
  assert.equal(identity?.lastCheckedAt, confirmed, 'neither a refresh nor a restart moves it');

  f.clock.now = Date.parse(confirmed ?? '') + 24 * HOUR;
  assert.equal(authorized(f.people.alice.id), false);
  assert.equal(authorized(f.people.breakGlass.id), true, 'a person without a link is unaffected');
  assert.equal((await refresh(restarted.http)).code, 'AUTH_MEMBERSHIP_UNVERIFIED');

  f.github.outage = false;
  assert.equal((await refresh(restarted.http)).code, undefined, 'the kept session comes back');
  assert.equal(authorized(f.people.alice.id), true);
});

test('an unreadable store fails the membership pass and does not throw into the timer', async (t) => {
  const { gateway } = await fixture(t);
  writeFileSync(gateway.runtime.store.path, '{broken');
  // The store looks at its file again 100 ms after the last read.
  await delay(120);
  let pass: Promise<void> | undefined;
  assert.doesNotThrow(() => (pass = gateway.runtime.github.checkDue()));
  await assert.rejects(async () => pass);
});
